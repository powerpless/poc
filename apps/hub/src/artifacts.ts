// Artifact registry: metadata of registered results and their immutable versions.
// File bytes live on the runner (project directory + .agent-hub/versions snapshots);
// a copy of each version is uploaded to the hub's blob store for viewing/downloading.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ARTIFACT_TYPES,
  type Artifact,
  type ArtifactIngestResult,
  type ArtifactRef,
  type ArtifactType,
  type ArtifactVersion,
  type HubEvent,
} from '@agent-hub/shared';
import { HubError } from './store.ts';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const newId = (p: string) => `${p}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;

const toVersion = (r: Row): ArtifactVersion => ({
  id: r.id,
  artifactId: r.artifact_id,
  projectId: r.project_id,
  version: r.version,
  taskId: r.task_id ?? null,
  stageId: r.stage_id ?? null,
  author: r.author,
  path: r.path,
  snapshotPath: r.snapshot_path,
  mime: r.mime,
  size: r.size,
  sha256: r.sha256,
  note: r.note,
  storedOnHub: !!r.stored_on_hub,
  createdAt: r.created_at,
});

const toArtifact = (r: Row): Artifact => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id ?? null,
  name: r.name,
  description: r.description,
  type: r.type,
  author: r.created_by,
  path: r.path,
  latestVersion: r.latest_version,
  createdAt: r.created_at,
});

export interface RegisterInput {
  name: string;
  description?: string;
  type: ArtifactType;
  author: string;
  taskId?: string | null;
  /** Architect-owned workflow stage this version is produced for. */
  stageId?: string | null;
  note?: string;
}

export class ArtifactRegistry {
  constructor(
    private db: DatabaseSync,
    private emit: (e: HubEvent) => void,
  ) {}

  list(projectId: string, filter: { taskId?: string; type?: string } = {}): Artifact[] {
    const rows = this.db.prepare('SELECT * FROM artifacts WHERE project_id = ? ORDER BY created_at DESC').all(projectId).map(toArtifact);
    const versions = this.db.prepare('SELECT * FROM artifact_versions WHERE project_id = ? ORDER BY version DESC').all(projectId).map(toVersion);
    const byArtifact = new Map<string, ArtifactVersion[]>();
    for (const v of versions) byArtifact.set(v.artifactId, [...(byArtifact.get(v.artifactId) ?? []), v]);
    return rows
      .map((a) => ({ ...a, versions: byArtifact.get(a.id) ?? [] }))
      .filter((a) => !filter.type || a.type === filter.type)
      .filter((a) => !filter.taskId || a.taskId === filter.taskId || a.versions.some((v) => v.taskId === filter.taskId));
  }

  get(id: string): Artifact {
    const r = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
    if (!r) throw new HubError(`artifact ${id} not found`, 404);
    const versions = this.db.prepare('SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC').all(id).map(toVersion);
    return { ...toArtifact(r), versions };
  }

  /** A specific version, or the latest when `version` is omitted. */
  getVersion(artifactId: string, version?: number): ArtifactVersion {
    const a = this.get(artifactId);
    const v = version === undefined ? a.versions![0] : a.versions!.find((x) => x.version === version);
    if (!v) throw new HubError(`artifact ${artifactId} has no version ${version ?? '(none)'}`, 404);
    return v;
  }

  /** Artifact whose current path is `path` in the project, if any. */
  findByPath(projectId: string, path: string): Artifact | null {
    const r = this.db.prepare('SELECT id FROM artifacts WHERE project_id = ? AND path = ?').get(projectId, path);
    return r ? this.get(String(r.id)) : null;
  }

  /** Is a blob with this hash already stored on the hub for the project? */
  hubHasBlob(projectId: string, sha256: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM artifact_versions WHERE project_id = ? AND sha256 = ? AND stored_on_hub = 1 LIMIT 1').get(projectId, sha256);
  }

  register(projectId: string, input: RegisterInput, file: ArtifactIngestResult): { artifact: Artifact; version: ArtifactVersion } {
    if (!(ARTIFACT_TYPES as readonly string[]).includes(input.type)) throw new HubError(`unknown artifact type ${input.type}`);
    const existing = this.findByPath(projectId, file.path);
    if (existing) {
      throw new HubError(`${file.path} is already registered as artifact ${existing.id} (v${existing.latestVersion}) — use create_artifact_version to add a new version`, 409);
    }
    const id = newId('art');
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO artifacts (id, project_id, task_id, name, description, type, created_by, path, latest_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(id, projectId, input.taskId ?? null, input.name, input.description ?? '', input.type, input.author, file.path, now());
      this.insertVersion(id, projectId, 1, input.author, input.taskId ?? null, input.note ?? '', file, input.stageId ?? null);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    const artifact = this.get(id);
    this.emit({ type: 'artifact.updated', projectId, artifact });
    return { artifact, version: artifact.versions![0] };
  }

  /** New immutable version from the current file. Unchanged content does not create a version. */
  addVersion(
    artifactId: string,
    meta: { author: string; taskId?: string | null; stageId?: string | null; note?: string; name?: string; description?: string },
    file: ArtifactIngestResult,
  ): { artifact: Artifact; version: ArtifactVersion; unchanged: boolean } {
    const a = this.get(artifactId);
    const latest = a.versions![0];
    if (latest && latest.sha256 === file.sha256) return { artifact: a, version: latest, unchanged: true };
    if (file.path !== a.path) {
      const clash = this.findByPath(a.projectId, file.path);
      if (clash && clash.id !== a.id) throw new HubError(`${file.path} belongs to another artifact (${clash.id})`, 409);
    }
    const next = a.latestVersion + 1;
    this.db.exec('BEGIN');
    try {
      this.insertVersion(a.id, a.projectId, next, meta.author, meta.taskId ?? null, meta.note ?? '', file, meta.stageId ?? null);
      if (meta.name) this.db.prepare('UPDATE artifacts SET name = ? WHERE id = ?').run(meta.name, a.id);
      if (meta.description !== undefined) this.db.prepare('UPDATE artifacts SET description = ? WHERE id = ?').run(meta.description, a.id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    const artifact = this.get(a.id);
    this.emit({ type: 'artifact.updated', projectId: a.projectId, artifact });
    return { artifact, version: artifact.versions![0], unchanged: false };
  }

  private insertVersion(artifactId: string, projectId: string, version: number, author: string, taskId: string | null, note: string, f: ArtifactIngestResult, stageId: string | null = null) {
    this.db
      .prepare(
        `INSERT INTO artifact_versions (id, artifact_id, project_id, version, task_id, stage_id, author, path, snapshot_path, mime, size, sha256, note, stored_on_hub, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(newId('av'), artifactId, projectId, version, taskId, stageId, author, f.path, f.snapshotPath, f.mime, f.size, f.sha256, note, f.storedOnHub ? 1 : 0, now());
    this.db.prepare('UPDATE artifacts SET latest_version = ?, path = ? WHERE id = ?').run(version, f.path, artifactId);
  }

  ref(a: Artifact, v: ArtifactVersion): ArtifactRef {
    return { artifactId: a.id, version: v.version, name: a.name, path: v.path, sha256: v.sha256 };
  }
}
