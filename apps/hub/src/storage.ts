// Storage: per-project sizes and SAFE cleanup of intermediate results.
// The hub decides what may be removed (it knows versions, approvals, stages); the runner measures and deletes.
// Never removed: the latest version of any artifact (file and snapshot), versions referenced by any approval or
// workflow stage, versions that exist only on the runner, any current artifact file, source materials.
// Candidates (always shown first, applied only from that preview):
//   references    .agent-hub/references/   — local copies of profile files, re-downloaded on demand
//   tool_leftovers outputs of FAILED / CANCELLED / INTERRUPTED / stale tool runs that never became artifacts
//   old_snapshots runner snapshots of superseded versions that have a copy on the hub (still viewable/downloadable)
//   hub_orphans   hub blobs no version refers to (e.g. of deleted projects)
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HubError, type Store } from './store.ts';
import type { RunnerRpc } from './runner-rpc.ts';

type Row = Record<string, any>;
export type CleanupCategory = 'references' | 'tool_leftovers' | 'old_snapshots' | 'hub_orphans';
export interface CleanupItem {
  projectId: string | null;
  path: string;
  bytes: number;
  category: CleanupCategory;
  reason: string;
}

const json = <T>(s: string | null | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};

export class StorageManager {
  private previews = new Map<string, { items: CleanupItem[]; until: number }>();

  constructor(
    private db: DatabaseSync,
    private store: Store,
    private rpc: RunnerRpc,
    private artifactDir: string,
  ) {}

  /** Sizes per project: directory on the runner (+ snapshots, references) and blobs on the hub. */
  projectSizes() {
    const runner = this.store.getRunnerStatus().metrics?.projects ?? [];
    return this.store.listProjects().map((p) => {
      const r = runner.find((x) => x.projectId === p.id);
      const hub = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM (SELECT DISTINCT sha256, size FROM artifact_versions WHERE project_id = ? AND stored_on_hub = 1)').get(p.id) as Row;
      const arts = this.db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE project_id = ?').get(p.id) as Row;
      return {
        projectId: p.id,
        name: p.name,
        workdirBytes: r?.bytes ?? null,
        versionsBytes: r?.versionsBytes ?? null,
        referencesBytes: r?.referencesBytes ?? null,
        hubBlobBytes: Number(hub.n),
        artifacts: Number(arts.n),
        scannedAt: r?.scannedAt ?? null,
      };
    });
  }

  /** Versions that must stay: latest of each artifact, referenced by approvals / stages, runner-only. */
  private protectedVersions(projectId: string): Set<string> {
    const keep = new Set<string>();
    for (const a of this.db.prepare('SELECT id, latest_version FROM artifacts WHERE project_id = ?').all(projectId) as Row[]) keep.add(`${a.id}@${a.latest_version}`);
    for (const r of this.db.prepare('SELECT artifact_versions FROM approvals WHERE project_id = ?').all(projectId) as Row[]) for (const v of json<any[]>(r.artifact_versions, [])) keep.add(`${v.artifactId}@${v.version}`);
    for (const r of this.db.prepare('SELECT output_versions, approved_versions FROM workflow_stages WHERE project_id = ?').all(projectId) as Row[])
      for (const v of [...json<any[]>(r.output_versions, []), ...json<any[]>(r.approved_versions, [])]) keep.add(`${v.artifactId}@${v.version}`);
    return keep;
  }

  async preview(projectId?: string): Promise<{ id: string; items: CleanupItem[]; totalBytes: number; byCategory: Record<string, number> }> {
    const projects = this.store.listProjects().filter((p) => !projectId || p.id === projectId);
    const items: CleanupItem[] = [];
    for (const p of projects) {
      if (p.kind !== 'production' || !p.repoPath) continue;
      const keep = this.protectedVersions(p.id);
      const versions = this.db.prepare('SELECT artifact_id, version, path, snapshot_path, stored_on_hub FROM artifact_versions WHERE project_id = ?').all(p.id) as Row[];
      const artifactPaths = new Set<string>([...versions.map((v) => String(v.path)), ...(this.db.prepare('SELECT path FROM artifacts WHERE project_id = ?').all(p.id) as Row[]).map((a) => String(a.path))]);
      // Snapshots of superseded versions with a hub copy.
      const snaps = versions.filter((v) => v.stored_on_hub && !keep.has(`${v.artifact_id}@${v.version}`)).map((v) => String(v.snapshot_path));
      // Snapshot files are content-addressed: never delete one that a protected version also uses.
      const protectedSnaps = new Set(versions.filter((v) => keep.has(`${v.artifact_id}@${v.version}`) || !v.stored_on_hub).map((v) => String(v.snapshot_path)));
      const snapCandidates = [...new Set(snaps)].filter((s) => s.startsWith('.agent-hub/versions/') && !protectedSnaps.has(s));
      // Outputs of failed / cancelled / interrupted / stale tool runs that never became artifacts.
      const leftovers = new Set<string>();
      const usedLater = new Set<string>();
      for (const e of this.db.prepare('SELECT status, stale, outputs, params FROM tool_executions WHERE project_id = ?').all(p.id) as Row[]) {
        const outs = json<{ path: string }[]>(e.outputs, []).map((o) => o.path);
        const good = e.status === 'COMPLETED' && !e.stale;
        for (const o of outs) (good ? usedLater : leftovers).add(o);
        // Paths used by successful or still active runs (their inputs / outputs) are never leftovers.
        if (good || e.status === 'QUEUED' || e.status === 'RUNNING') for (const v of Object.values(json<Record<string, unknown>>(e.params, {}))) if (typeof v === 'string') usedLater.add(v);
      }
      const leftoverCandidates = [...leftovers].filter((x) => !artifactPaths.has(x) && !usedLater.has(x) && !x.startsWith('.agent-hub/') && !x.startsWith('.git/'));
      let scan: Awaited<ReturnType<RunnerRpc['storageScan']>>;
      try {
        scan = await this.rpc.storageScan(p.id, [...snapCandidates, ...leftoverCandidates], ['.agent-hub/references']);
      } catch {
        continue; // runner offline: nothing on the runner can be measured or removed now
      }
      for (const f of scan.files) {
        const snap = f.path.startsWith('.agent-hub/versions/');
        items.push({
          projectId: p.id,
          path: f.path,
          bytes: f.bytes,
          category: snap ? 'old_snapshots' : 'tool_leftovers',
          reason: snap ? 'снимок устаревшей версии; копия хранится на хабе' : 'результат неудачного / отменённого / устаревшего запуска инструмента, не ставший артефактом',
        });
      }
      for (const d of scan.dirs) if (d.bytes > 0) items.push({ projectId: p.id, path: d.path, bytes: d.bytes, category: 'references', reason: 'локальные копии файлов профиля — загружаются заново по запросу' });
    }
    // Hub blobs no version refers to.
    if (!projectId && existsSync(this.artifactDir)) {
      const projectIds = new Set(this.store.listProjects().map((p) => p.id));
      for (const pid of await readdir(this.artifactDir).catch(() => [] as string[])) {
        const dir = join(this.artifactDir, pid);
        const referenced = new Set(projectIds.has(pid) ? (this.db.prepare('SELECT DISTINCT sha256 FROM artifact_versions WHERE project_id = ? AND stored_on_hub = 1').all(pid) as Row[]).map((r) => String(r.sha256)) : []);
        for (const f of await readdir(dir).catch(() => [] as string[])) {
          if (referenced.has(f) || f.endsWith('.part')) continue;
          const st = await stat(join(dir, f)).catch(() => null);
          if (st?.isFile()) items.push({ projectId: projectIds.has(pid) ? pid : null, path: `${pid}/${f}`, bytes: st.size, category: 'hub_orphans', reason: projectIds.has(pid) ? 'файл на хабе, на который не ссылается ни одна версия' : 'файл удалённого проекта' });
        }
      }
    }
    const id = randomUUID();
    this.previews.set(id, { items, until: Date.now() + 15 * 60_000 });
    const byCategory: Record<string, number> = {};
    for (const i of items) byCategory[i.category] = (byCategory[i.category] ?? 0) + i.bytes;
    return { id, items, totalBytes: items.reduce((n, i) => n + i.bytes, 0), byCategory };
  }

  /** Apply exactly a preview (optionally only some categories). */
  async apply(previewId: string, categories?: CleanupCategory[]) {
    const pv = this.previews.get(previewId);
    if (!pv || pv.until < Date.now()) throw new HubError('preview expired — run the analysis again', 410);
    this.previews.delete(previewId);
    const items = pv.items.filter((i) => !categories?.length || categories.includes(i.category));
    let bytes = 0;
    let deleted = 0;
    const skipped: string[] = [];
    // Hub orphans: re-check that nothing refers to them now.
    for (const i of items.filter((x) => x.category === 'hub_orphans')) {
      const [pid, sha] = i.path.split('/');
      if (!/^[a-f0-9]{64}$/.test(sha) && !/^[a-f0-9]{64}\.tmp$/.test(sha)) {
        skipped.push(i.path);
        continue;
      }
      if (this.db.prepare('SELECT 1 FROM artifact_versions WHERE project_id = ? AND sha256 = ? AND stored_on_hub = 1').get(pid, sha)) {
        skipped.push(i.path);
        continue;
      }
      await rm(join(this.artifactDir, pid, sha), { force: true });
      bytes += i.bytes;
      deleted++;
    }
    const byProject = new Map<string, CleanupItem[]>();
    for (const i of items.filter((x) => x.category !== 'hub_orphans' && x.projectId)) byProject.set(i.projectId!, [...(byProject.get(i.projectId!) ?? []), i]);
    for (const [pid, list] of byProject) {
      // Re-check protection right before deleting (versions / approvals may have changed since the preview).
      const keep = this.protectedVersions(pid);
      const protectedSnaps = new Set((this.db.prepare('SELECT artifact_id, version, snapshot_path, stored_on_hub, path FROM artifact_versions WHERE project_id = ?').all(pid) as Row[]).filter((v) => keep.has(`${v.artifact_id}@${v.version}`) || !v.stored_on_hub).map((v) => String(v.snapshot_path)));
      const artifactPaths = new Set((this.db.prepare('SELECT path FROM artifact_versions WHERE project_id = ? UNION SELECT path FROM artifacts WHERE project_id = ?').all(pid, pid) as Row[]).map((r) => String(r.path)));
      const paths = list.map((i) => i.path).filter((x) => !protectedSnaps.has(x) && !artifactPaths.has(x));
      skipped.push(...list.map((i) => i.path).filter((x) => !paths.includes(x)));
      if (!paths.length) continue;
      const r = await this.rpc.storageDelete(pid, paths);
      bytes += r.bytes;
      deleted += r.deleted;
      skipped.push(...r.skipped);
    }
    return { deleted, bytes, skipped };
  }
}
