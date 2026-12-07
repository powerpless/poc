// Hub → runner requests over the runner's (outbound) WebSocket, answered via POST /api/runner/requests/:id.
// Used for artifact ingestion: the hub never touches project files; the runner reads, verifies,
// hashes, snapshots and uploads them, then reports the result here.
import { randomUUID } from 'node:crypto';
import type { ArtifactIngestResult, HubEvent } from '@agent-hub/shared';
import { HubError } from './store.ts';

type Settled = { ok: true; result: ArtifactIngestResult } | { ok: false; error: string };

export class RunnerRpc {
  private pending = new Map<string, { resolve: (r: ArtifactIngestResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private sockets: Set<{ send: (s: string) => void }>,
    private timeoutMs = 15 * 60_000,
  ) {}

  /** Ask the runner to ingest `path` (relative to the project directory). */
  ingest(projectId: string, path: string): Promise<ArtifactIngestResult> {
    if (!this.sockets.size) return Promise.reject(new HubError('runner не подключён — файлы проекта сейчас недоступны', 409));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new HubError('runner не ответил вовремя', 504));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      const event: HubEvent = { type: 'artifact.ingest', projectId, request: { requestId, projectId, path } };
      const msg = JSON.stringify(event);
      for (const s of this.sockets) s.send(msg);
    });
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
