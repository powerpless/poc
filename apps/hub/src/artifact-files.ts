// Serving artifact versions to the viewer: signed short-lived links (no admin token in media/iframe URLs),
// HTTP Range requests streamed from the hub's blob store (never buffered), and per-type isolation headers.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ArtifactVersion } from '@agent-hub/shared';
import type { Store } from './store.ts';

const LINK_BUCKET_MS = 60 * 60_000; // links are stable within an hour (browser cache), valid 1–2 h

export interface ArtifactFileOptions {
  store: Store;
  artifactDir: string;
  adminToken: string;
  /** Is the request authenticated as the admin (header or ?token=)? */
  isAdmin: (req: FastifyRequest) => boolean | Promise<boolean>;
  /** Extra gate before anything else (Cloudflare Access enforcement); returns an error or null. */
  gate?: (req: FastifyRequest) => Promise<string | null>;
  /** Serve a version kept only on the runner (headers already set on `reply`). */
  streamFromRunner?: (req: FastifyRequest, reply: FastifyReply, v: ArtifactVersion, range: { start: number; end: number }, partial: boolean) => Promise<unknown>;
}

/** Content-Security-Policy per type. HTML/SVG and everything else run in an opaque sandbox origin. */
export function isolationHeaders(mime: string, scripts: boolean): Record<string, string> {
  const base = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin' };
  if (mime === 'text/html') {
    // Opaque origin: no access to the app, its storage or cookies; no network. Scripts only on explicit request,
    // and even then they run inside the sandbox, never in Agent Hub's context.
    return {
      ...base,
      'content-security-policy': [
        `sandbox${scripts ? ' allow-scripts' : ''}`,
        "default-src 'none'",
        "style-src 'unsafe-inline' data:",
        'img-src data: blob:',
        'media-src data: blob:',
        'font-src data:',
        scripts ? "script-src 'unsafe-inline'" : "script-src 'none'",
        "frame-ancestors 'self'",
        "form-action 'none'",
      ].join('; '),
    };
  }
  if (mime === 'application/pdf') {
    // The browser's PDF viewer does not work inside a CSP sandbox; PDFs are not executed in the app origin.
    return { ...base, 'content-security-policy': "default-src 'none'; frame-ancestors 'self'" };
  }
  return { ...base, 'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'" };
}

/** Parse a single "bytes=" range. null = no/unsupported range (serve whole file); 'invalid' = 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multiple ranges / other units: ignore, send the full body (allowed by RFC 9110)
  const [, a, b] = m;
  if (a === '' && b === '') return 'invalid';
  let start: number;
  let end: number;
  if (a === '') {
    const n = Number(b); // suffix: last n bytes
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** Call with the /api scope (link route) and with the root app (file route); signing is deterministic. */
export function registerArtifactFileRoutes(app: FastifyInstance | null, api: FastifyInstance | null, o: ArtifactFileOptions) {
  const secret = createHash('sha256').update(`artifact-link\0${o.adminToken}`).digest();
  const sign = (id: string, version: number, exp: number) => createHmac('sha256', secret).update(`${id}:${version}:${exp}`).digest('base64url');
  const validSig = (id: string, version: number, exp: string | undefined, sig: string | undefined) => {
    if (!o.adminToken || !exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
    const want = Buffer.from(sign(id, version, Number(exp)));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  };

  /** Admin → short-lived link bound to exactly one artifact version (for <video>, <img>, <iframe>). */
  api?.get('/artifacts/:id/versions/:version/link', async (req) => {
    const p = z.object({ id: z.string(), version: z.coerce.number().int().min(1) }).parse(req.params);
    const v = o.store.artifacts.getVersion(p.id, p.version);
    const exp = (Math.floor(Date.now() / LINK_BUCKET_MS) + 2) * LINK_BUCKET_MS;
    return {
      url: `/artifacts/${encodeURIComponent(p.id)}/versions/${p.version}/file?exp=${exp}&sig=${sign(p.id, p.version, exp)}`,
      expiresAt: new Date(exp).toISOString(),
      available: true,
      /** Kept only on the runner: streamed on demand (runner must be online). */
      runnerOnly: !v.storedOnHub,
    };
  });

  app?.get('/artifacts/:id/versions/:version/file', async (req: FastifyRequest, reply: FastifyReply) => {
    const p = z.object({ id: z.string().regex(/^[\w-]{1,80}$/), version: z.coerce.number().int().min(1) }).safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not found' });
    const q = req.query as Record<string, string | undefined>;
    const gate = o.gate ? await o.gate(req) : null;
    if (gate) return reply.code(401).send({ error: gate });
    if (!validSig(p.data.id, p.data.version, q.exp, q.sig) && !(await o.isAdmin(req))) return reply.code(401).send({ error: 'unauthorized' });
    let v: ArtifactVersion;
    try {
      v = o.store.artifacts.getVersion(p.data.id, p.data.version);
    } catch {
      return reply.code(404).send({ error: 'not found' });
    }
    // Content-addressed blob path: built from the DB (sha256 + project id), never from request input.
    if (!/^[a-f0-9]{64}$/.test(v.sha256)) return reply.code(404).send({ error: 'not found' });
    const file = join(o.artifactDir, v.projectId, v.sha256);
    const onHub = v.storedOnHub && existsSync(file);
    if (!onHub && !o.streamFromRunner) return reply.code(404).send({ error: v.storedOnHub ? 'file missing on the hub' : 'эта версия хранится только на runner’е' });

    const name = v.path.split('/').pop() || `${p.data.id}-v${p.data.version}`;
    const ascii = name.replace(/[^\w.-]/g, '_');
    const download = q.download === '1';
    const type = /^text\/|json|xml|yaml|toml|subrip|javascript/.test(v.mime) && !/charset=/.test(v.mime) ? `${v.mime}; charset=utf-8` : v.mime;
    reply
      .header('content-type', download ? v.mime : type)
      .header('accept-ranges', 'bytes')
      .header('etag', `"${v.sha256}"`)
      .header('cache-control', 'private, max-age=3600, immutable')
      .header('content-disposition', `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    for (const [k, val] of Object.entries(isolationHeaders(v.mime, q.scripts === '1'))) reply.header(k, val);

    const range = parseRange(req.headers.range, v.size);
    if (range === 'invalid') return reply.code(416).header('content-range', `bytes */${v.size}`).send();
    if (!onHub) {
      // Larger than the hub limit: stream the requested range from the runner over its authorized channel.
      if (req.method === 'HEAD') {
        // Headers only (Fastify would otherwise report the empty body's length).
        reply.hijack();
        const h: Record<string, string | number> = {};
        for (const [k, val] of Object.entries(reply.getHeaders())) if (val !== undefined) h[k] = val as string;
        h['content-length'] = range ? range.end - range.start + 1 : v.size;
        if (range) h['content-range'] = `bytes ${range.start}-${range.end}/${v.size}`;
        reply.raw.writeHead(range ? 206 : 200, h);
        reply.raw.end();
        return;
      }
      return o.streamFromRunner!(req, reply, v, range ?? { start: 0, end: v.size - 1 }, !!range);
    }
    if (range) {
      return reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${v.size}`)
        .header('content-length', String(range.end - range.start + 1))
        .send(createReadStream(file, { start: range.start, end: range.end }));
    }
    return reply.header('content-length', String(v.size)).send(createReadStream(file));
  });
}
