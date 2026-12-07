import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AUTONOMY_LEVELS, HUMAN, REPO_URL_RE, type HubEvent } from '@agent-hub/shared';
import { openDb } from './db.ts';
import { HubError, Store } from './store.ts';
import { buildMcpServer } from './mcp.ts';

const PORT = Number(process.env.HUB_PORT ?? 8787);
const HOST = process.env.HUB_HOST ?? '0.0.0.0';
const ADMIN_TOKEN = process.env.HUB_ADMIN_TOKEN ?? '';
const DB_PATH = resolve(process.env.HUB_DB_PATH ?? './data/hub.db');
const WEB_DIST = resolve(process.env.HUB_WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)));

if (!ADMIN_TOKEN || ADMIN_TOKEN === 'change-me') {
  console.warn('[hub] WARNING: HUB_ADMIN_TOKEN is not set to a real secret. Do NOT expose this hub publicly.');
}

const db = openDb(DB_PATH);
// Anything that was mid-run when the hub stopped is retried by the next runner.
db.exec(`UPDATE agents SET state = 'queued' WHERE state = 'running'; UPDATE runs SET status = 'error', finished_at = datetime('now') WHERE status = 'running';`);
const store = new Store(db);

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 5 * 1024 * 1024 });
await app.register(websocket);
// Accept an empty JSON body (e.g. DELETE/POST without payload from generic clients).
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  const text = String(body);
  if (!text.trim()) return done(null, undefined);
  try {
    done(null, JSON.parse(text));
  } catch (e) {
    (e as any).statusCode = 400;
    done(e as Error, undefined);
  }
});

// ------------------------------------------------------------------ auth

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const bearer = (req: FastifyRequest) => {
  const h = req.headers.authorization ?? '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  const q = (req.query as Record<string, string> | undefined)?.token;
  return q ?? '';
};
const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
  if (!ADMIN_TOKEN || !safeEq(bearer(req), ADMIN_TOKEN)) return reply.code(401).send({ error: 'unauthorized' });
};

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof HubError) return reply.code(err.status).send({ error: err.message });
  if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid input', issues: err.issues });
  app.log.error(err);
  return reply.code((err as any).statusCode ?? 500).send({ error: (err as Error).message });
});

// --------------------------------------------------------------- live events

const sockets = new Set<{ send: (s: string) => void }>();
const runnerSockets = new Set<unknown>();
store.on((e: HubEvent) => {
  const payload = JSON.stringify(e);
  for (const s of sockets) s.send(payload);
});

app.get('/ws', { websocket: true }, (socket, req) => {
  if (!ADMIN_TOKEN || !safeEq(bearer(req), ADMIN_TOKEN)) {
    socket.close(4401, 'unauthorized');
    return;
  }
  sockets.add(socket);
  const isRunner = (req.query as Record<string, string>)?.role === 'runner';
  if (isRunner) runnerSockets.add(socket);
  socket.send(JSON.stringify({ type: 'hello' }));
  const ping = setInterval(() => socket.ping(), 25_000);
  socket.on('close', () => {
    clearInterval(ping);
    sockets.delete(socket);
    if (isRunner && runnerSockets.delete(socket) && runnerSockets.size === 0) store.setRunnerStatus({ online: false });
  });
});

// ------------------------------------------------------------------- REST

const repoUrlSchema = z
  .string()
  .trim()
  .refine((s) => s === '' || REPO_URL_RE.test(s), 'URL репозитория: https://…, ssh://…, git@host:path или file://…');
// Branch names go to git as arguments: forbid option-like and odd names.
const branchSchema = z.string().trim().regex(/^(?!-)[A-Za-z0-9._\/-]{1,100}$/, 'некорректное имя ветки');

app.get('/api/health', async () => ({ ok: true }));

app.register(async (api) => {
  api.addHook('onRequest', requireAdmin);

  api.get('/projects', async () => store.listProjects());

  const providerSchema = z.object({ provider: z.enum(['codex', 'claude']), name: z.string().regex(/^[a-z0-9_-]+$/).optional(), model: z.string().nullish() });
  api.post('/projects', async (req) => {
    const body = z
      .object({
        name: z.string().min(1),
        goal: z.string().default(''),
        repoPath: z.string().default(''),
        repoUrl: repoUrlSchema.default(''),
        autoPush: z.boolean().default(false),
        baseBranch: branchSchema.default('main'),
        autonomy: z.enum(AUTONOMY_LEVELS as [string, ...string[]]).default('review'),
        maxRuns: z.number().int().positive().optional(),
        maxIterations: z.number().int().positive().optional(),
        architect: providerSchema.optional(),
        executor: providerSchema.optional(),
      })
      .parse(req.body);
    return store.createProject(body as any);
  });

  api.get('/projects/:id', async (req) => store.getState((req.params as any).id));

  api.patch('/projects/:id', async (req) => {
    const patch = z
      .object({
        name: z.string().min(1).optional(),
        goal: z.string().optional(),
        repoPath: z.string().optional(),
        repoUrl: repoUrlSchema.optional(),
        autoPush: z.boolean().optional(),
        baseBranch: branchSchema.optional(),
        autonomy: z.enum(AUTONOMY_LEVELS as [string, ...string[]]).optional(),
        status: z.enum(['running', 'paused']).optional(),
        maxRuns: z.number().int().positive().optional(),
        maxIterations: z.number().int().positive().optional(),
      })
      .parse(req.body);
    return store.updateProject((req.params as any).id, patch as any);
  });

  api.delete('/projects/:id', async (req) => {
    store.deleteProject((req.params as any).id);
    return { ok: true };
  });

  api.post('/projects/:id/messages', async (req) => {
    const { to, body } = z.object({ to: z.string().nullish(), body: z.string().min(1) }).parse(req.body);
    return store.postMessage((req.params as any).id, HUMAN, to ?? null, body);
  });

  api.delete('/projects/:id/messages', async (req) => {
    store.clearMessages((req.params as any).id);
    return { ok: true };
  });

  api.delete('/projects/:id/messages/:messageId', async (req) => {
    const p = req.params as any;
    store.deleteMessage(p.id, z.coerce.number().int().parse(p.messageId));
    return { ok: true };
  });

  api.post('/projects/:id/sync', async (req) => {
    const { push } = z.object({ push: z.boolean().default(false) }).parse(req.body ?? {});
    store.syncProject((req.params as any).id, push);
    return { ok: true };
  });

  api.post('/projects/:id/tasks', async (req) => {
    const b = z.object({ title: z.string().min(1), description: z.string().default(''), assignee: z.string().optional() }).parse(req.body);
    return store.createTask((req.params as any).id, HUMAN, b.title, b.description, b.assignee);
  });

  api.post('/projects/:id/tasks/:taskId/cancel', async (req) => {
    const p = req.params as any;
    return store.cancelTask(p.id, p.taskId);
  });

  api.post('/projects/:id/agents/:name/wake', async (req) => {
    const p = req.params as any;
    store.wake(p.id, p.name, 'manual wake from human');
    return { ok: true };
  });

  api.post('/approvals/:id', async (req) => {
    const { decision, response } = z
      .object({ decision: z.enum(['approved', 'rejected']), response: z.string().default('') })
      .parse(req.body);
    return store.resolveApproval((req.params as any).id, decision, response);
  });

  // ---- settings: provider connections
  const providerParam = (req: FastifyRequest) => z.enum(['codex', 'claude']).parse((req.params as any).provider);

  api.get('/settings', async () => ({ settings: store.getSettings(), runner: store.getRunnerStatus() }));

  api.put('/settings/providers/:provider', async (req) => {
    const patch = z
      .object({
        enabled: z.boolean().optional(),
        authMode: z.enum(['cli', 'subscription', 'api_key']).optional(),
        apiKey: z.string().optional(),
        oauthToken: z.string().optional(),
        baseUrl: z.string().refine((s) => s === '' || /^https?:\/\//.test(s), 'base URL must start with http(s)://').optional(),
        model: z.string().optional(),
        effort: z.enum(['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
        profile: z.string().regex(/^[A-Za-z0-9_.-]*$/).optional(),
      })
      .parse(req.body);
    return store.updateProviderSettings(providerParam(req), patch);
  });

  api.post('/settings/providers/:provider/:action', async (req) => {
    const action = z.enum(['check', 'test', 'login', 'logout']).parse((req.params as any).action);
    store.runnerCommand(providerParam(req), action);
    return { ok: true };
  });

  // ---- runner-only endpoints (same admin token for now)
  api.put('/settings/git', async (req) => {
    const patch = z
      .object({
        token: z.string().optional(),
        username: z.string().max(100).optional(),
        authorName: z.string().max(100).optional(),
        authorEmail: z.string().max(200).optional(),
      })
      .parse(req.body);
    return store.updateGitSettings(patch);
  });

  api.get('/runner/settings', async () => store.getSettingsRaw());
  api.post('/runner/projects/:id/message', async (req) => {
    const b = z.object({ body: z.string().min(1), to: z.string().nullish() }).parse(req.body);
    return store.postMessage((req.params as any).id, 'system', b.to ?? null, b.body, null, false);
  });
  api.post('/runner/status', async (req) => {
    store.setRunnerStatus({ ...(req.body as any), online: true });
    return { ok: true };
  });
  api.get('/runner/projects/:id/agents', async (req) => store.listAgentsWithTokens((req.params as any).id));

  api.post('/runner/runs', async (req) => {
    const b = z.object({ projectId: z.string(), agent: z.string(), reason: z.string().default('') }).parse(req.body);
    return { run: store.startRun(b.projectId, b.agent, b.reason) };
  });
  api.post('/runner/runs/:id/log', async (req) => {
    const { chunk } = z.object({ chunk: z.string() }).parse(req.body);
    store.appendRunLog((req.params as any).id, chunk);
    return { ok: true };
  });
  api.post('/runner/runs/:id/finish', async (req) => {
    const b = z.object({ status: z.enum(['ok', 'error']), requeue: z.boolean().default(false) }).parse(req.body);
    store.finishRun((req.params as any).id, b.status, b.requeue);
    return { ok: true };
  });
  api.post('/runner/merge-result', async (req) => {
    const b = z.object({ projectId: z.string(), taskId: z.string(), ok: z.boolean(), info: z.string().default('') }).parse(req.body);
    store.mergeResult(b.projectId, b.taskId, b.ok, b.info);
    return { ok: true };
  });
}, { prefix: '/api' });

// -------------------------------------------------------------------- MCP
// Stateless Streamable HTTP: each request authenticates with the agent's token.

app.post('/mcp', async (req, reply) => {
  const agent = store.agentByToken(bearer(req));
  if (!agent) return reply.code(401).send({ jsonrpc: '2.0', error: { code: -32001, message: 'invalid agent token' }, id: null });
  const server = buildMcpServer(store, agent);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  reply.hijack();
  reply.raw.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req.raw, reply.raw, req.body);
});
const methodNotAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
  reply.code(405).send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
app.get('/mcp', methodNotAllowed);
app.delete('/mcp', methodNotAllowed);

// -------------------------------------------------------------- web UI

if (existsSync(WEB_DIST)) {
  // wildcard: true resolves files per request, so a rebuilt UI is served without restarting the hub.
  await app.register(fastifyStatic, {
    root: WEB_DIST,
    wildcard: true,
    setHeaders: (reply, path) => {
      // Hashed assets never change; index.html must always be revalidated so it points at current assets.
      reply.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  app.setNotFoundHandler((req, reply) => {
    const url = req.raw.url ?? '';
    // Missing API routes and missing assets are real 404s — never answer a script request with HTML.
    if (/^\/(api|mcp|ws|assets)(\/|$)/.test(url) || /\.[a-z0-9]+(\?|$)/i.test(url)) return reply.code(404).send({ error: 'not found' });
    return reply.header('cache-control', 'no-cache').sendFile('index.html');
  });
} else {
  app.log.info(`web UI not built (${WEB_DIST}); run "npm run build" or use the Vite dev server`);
}

await app.listen({ port: PORT, host: HOST });
