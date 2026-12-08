// Streaming of artifact versions kept only on the runner (bigger than the hub limit).
// The hub asks the runner over its socket for a byte range; the runner PUTs exactly that range to
// /api/runner/streams/:id (runner token, local-only by default) and the hub pipes it to the browser.
// Nothing is buffered or stored on the hub; aborting the browser request aborts the runner upload.
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ArtifactVersion, HubEvent } from '@agent-hub/shared';

interface Pending {
  v: ArtifactVersion;
  range: { start: number; end: number };
  partial: boolean;
  browser: FastifyReply;
  settle: (r: { ok: true } | { ok: false; status: number; error: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** JSON error on a reply that already carries the file's headers (content-type etc.). */
const fail = (reply: FastifyReply, status: number, error: string) =>
  reply.code(status).removeHeader('content-disposition').removeHeader('etag').removeHeader('cache-control').header('content-type', 'application/json; charset=utf-8').send(JSON.stringify({ error }));

export class RunnerStreams {
  private pending = new Map<string, Pending>();

  constructor(private sockets: Set<{ send: (s: string) => void }>) {}

  /** Browser side: wait for the runner to start sending, then pipe. */
  serve(req: FastifyRequest, reply: FastifyReply, v: ArtifactVersion, range: { start: number; end: number }, partial: boolean): Promise<unknown> {
    if (!this.sockets.size) return Promise.resolve(fail(reply, 503, 'файл хранится на runner’е, а runner сейчас не подключён'));
    const id = randomUUID();
    const event: HubEvent = { type: 'artifact.stream', projectId: v.projectId, request: { requestId: id, projectId: v.projectId, snapshotPath: v.snapshotPath, size: v.size, sha256: v.sha256, start: range.start, end: range.end } };
    return new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(fail(reply, 504, 'runner не начал передачу файла'));
      }, 30_000);
      this.pending.set(id, {
        v,
        range,
        partial,
        browser: reply,
        timer,
        settle: (r) => {
          if (!r.ok) resolve(fail(reply, r.status, r.error));
          else resolve(undefined);
        },
      });
      req.raw.on('close', () => {
        // Browser went away before the runner started: forget the request.
        const p = this.pending.get(id);
        if (p && !reply.raw.headersSent) {
          clearTimeout(p.timer);
          this.pending.delete(id);
        }
      });
      const msg = JSON.stringify(event);
      for (const s of this.sockets) s.send(msg);
    });
  }

  /** Runner side: PUT /api/runner/streams/:id with the bytes (or x-stream-error). */
  async accept(id: string, req: FastifyRequest, reply: FastifyReply) {
    const p = this.pending.get(id);
    if (!p) return reply.code(410).send({ error: 'stream request is gone (browser closed it or timed out)' });
    this.pending.delete(id);
    clearTimeout(p.timer);
    const err = req.headers['x-stream-error'];
    if (err) {
      p.settle({ ok: false, status: 404, error: `runner: ${decodeURIComponent(String(err))}` });
      return reply.send({ ok: true });
    }
    const browser = p.browser;
    browser.hijack();
    const headers: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(browser.getHeaders())) if (v !== undefined) headers[k] = v as string;
    headers['content-length'] = p.range.end - p.range.start + 1;
    if (p.partial) headers['content-range'] = `bytes ${p.range.start}-${p.range.end}/${p.v.size}`;
    browser.raw.writeHead(p.partial ? 206 : 200, headers);
    p.settle({ ok: true });
    const body = req.body as Readable;
    browser.raw.on('close', () => {
      if (!browser.raw.writableFinished) body.destroy(); // browser aborted (seek / closed tab) → stop the runner
    });
    try {
      await pipeline(body, browser.raw);
      return reply.send({ ok: true });
    } catch {
      return reply.code(499).send({ error: 'client closed the stream' });
    }
  }
}
