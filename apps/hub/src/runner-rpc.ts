// Hub → runner requests over the runner's (outbound) WebSocket, answered via POST /api/runner/requests/:id.
// The hub never touches project files; the runner does (artifact ingestion, reference downloads).
import { randomUUID } from 'node:crypto';
import type { ArtifactIngestResult, HubEvent, ReferenceFetchRequest } from '@agent-hub/shared';
import { HubError } from './store.ts';

type Settled = { ok: true; result: unknown } | { ok: false; error: string };

export class RunnerRpc {
  private pending = new Map<string, { resolve: (r: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private sockets: Set<{ send: (s: string) => void }>,
    private timeoutMs = 15 * 60_000,
  ) {}

  private send(requestId: string, event: HubEvent): Promise<unknown> {
    if (!this.sockets.size) return Promise.reject(new HubError('runner не подключён — файлы проекта сейчас недоступны', 409));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new HubError('runner не ответил вовремя', 504));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      const msg = JSON.stringify(event);
      for (const s of this.sockets) s.send(msg);
    });
  }

  /** Ask the runner to ingest `path` (relative to the project directory) as an artifact version. */
  ingest(projectId: string, path: string): Promise<ArtifactIngestResult> {
    const requestId = randomUUID();
    return this.send(requestId, { type: 'artifact.ingest', projectId, request: { requestId, projectId, path } }) as Promise<ArtifactIngestResult>;
  }

  /** Ask the runner to download a profile reference file into the agent's working directory. */
  fetchReference(req: Omit<ReferenceFetchRequest, 'requestId'>): Promise<{ path: string; size: number }> {
    const requestId = randomUUID();
    return this.send(requestId, { type: 'reference.fetch', projectId: req.projectId, request: { ...req, requestId } }) as Promise<{ path: string; size: number }>;
  }

  /** Storage: sizes of candidate files (only those that exist) in a project's directory. */
  storageScan(projectId: string, paths: string[], dirs: string[]): Promise<{ files: { path: string; bytes: number }[]; dirs: { path: string; bytes: number }[] }> {
    const requestId = randomUUID();
    return this.send(requestId, { type: 'storage.scan', projectId, request: { requestId, projectId, paths, dirs } }) as Promise<any>;
  }

  /** Storage: delete exactly these paths (re-validated on the runner). */
  storageDelete(projectId: string, paths: string[]): Promise<{ deleted: number; bytes: number; skipped: string[] }> {
    const requestId = randomUUID();
    return this.send(requestId, { type: 'storage.delete', projectId, request: { requestId, projectId, paths, dirs: [] } }) as Promise<any>;
  }

  settle(requestId: string, r: Settled) {
    const p = this.pending.get(requestId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(requestId);
    if (r.ok) p.resolve(r.result);
    else p.reject(new HubError(r.error, 422));
  }

  failAll(reason: string) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HubError(reason, 503));
      this.pending.delete(id);
    }
  }
}
