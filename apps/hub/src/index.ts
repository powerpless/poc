import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { ElevenLabs, ElevenLabsError } from '@agent-hub/shared/elevenlabs';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AUTONOMY_LEVELS, HUMAN, REPO_URL_RE, audioFormatInfo, type HubEvent } from '@agent-hub/shared';
import { buildAgentPrompt } from '@agent-hub/shared/prompt';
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

const MEDIA_DIR = resolve(process.env.HUB_MEDIA_DIR ?? join(dirname(DB_PATH), 'media'));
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
    const id = (req.params as any).id as string;
    store.deleteProject(id);
    if (/^p_[a-z0-9]+$/.test(id)) await rm(join(MEDIA_DIR, id), { recursive: true, force: true });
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

  // ---- agent settings (per project)
  /** All agents of all projects — for the overview in the global settings page. */
  api.get('/agents', async () =>
    store.listProjects().flatMap((p) => store.listAgents(p.id).map((a) => ({ ...a, projectName: p.name }))),
  );

  api.patch('/projects/:id/agents/:name', async (req) => {
    const p = req.params as any;
    const patch = z
      .object({
        displayName: z.string().trim().max(60).optional(),
        role: z.enum(['architect', 'executor']).optional(),
        responsibilities: z.string().max(10_000).nullable().optional(),
        instructions: z.string().max(20_000).optional(),
        model: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9._:\/\[\]@-]{0,100}$/, 'недопустимое имя модели')
          .nullable()
          .optional(),
      })
      .parse(req.body);
    return store.updateAgentSettings(p.id, p.name, patch);
  });

  api.post('/projects/:id/agents/:name/reset', async (req) => {
    const p = req.params as any;
    return store.resetAgentSettings(p.id, p.name);
  });

  /** The exact prompt the runner will build on the next turn (cwd and wake reason are placeholders). */
  api.get('/projects/:id/agents/:name/prompt', async (req) => {
    const p = req.params as any;
    const state = store.getState(p.id);
    const agent = state.agents.find((a) => a.name === p.name);
    if (!agent) throw new HubError('agent not found', 404);
    const el = store.getSettingsRaw().elevenlabs;
    const audio = el.enabled && !!el.apiKey;
    return buildAgentPrompt({
      project: state.project,
      agent,
      team: state.agents,
      cwd: '<рабочая папка агента на машине runner’а>',
      reasons: ['<причина пробуждения — подставляется при запуске>'],
      notes: [],
      media: audio && agent.role === 'executor' ? { voice: el.voiceName || el.voiceId, maxChars: el.maxCharsPerRequest, ext: audioFormatInfo(el.outputFormat).ext } : undefined,
      audioAvailable: audio,
    });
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
    const action = z.enum(['check', 'test', 'login', 'login_device', 'logout']).parse((req.params as any).action);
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

  // ---- ElevenLabs
  api.put('/settings/elevenlabs', async (req) => {
    const patch = z
      .object({
        enabled: z.boolean().optional(),
        apiKey: z.string().trim().optional(),
        baseUrl: z.string().trim().refine((s) => s === '' || /^https?:\/\//.test(s), 'base URL must start with http(s)://').optional(),
        voiceId: z.string().trim().max(100).optional(),
        voiceName: z.string().max(200).optional(),
        modelId: z.string().trim().max(100).optional(),
        outputFormat: z.string().regex(/^(mp3|opus|wav|pcm)_\d+(_\d+)?$/).optional(),
        maxCharsPerRequest: z.number().int().min(100).max(40_000).optional(),
      })
      .parse(req.body);
    return store.updateElevenLabsSettings(patch);
  });

  const elevenlabs = () => new ElevenLabs(store.getSettingsRaw().elevenlabs, 30_000);
  api.post('/settings/elevenlabs/test', async () => {
    const client = elevenlabs();
    try {
      return { ok: true, subscription: await client.subscription() };
    } catch (e) {
      // Restricted keys may lack user_read; listing voices still proves the key works.
      if (e instanceof ElevenLabsError && e.status === 401) {
        const voices = await client.voices().catch(() => null);
        if (voices) return { ok: true, subscription: null, voices: voices.length };
      }
      throw new HubError((e as Error).message, 502);
    }
  });
  api.get('/elevenlabs/voices', async () => {
    try {
      return await elevenlabs().voices();
    } catch (e) {
      throw new HubError((e as Error).message, 502);
    }
  });

  api.get('/projects/:id/media', async (req) => store.listMedia((req.params as any).id));
  api.delete('/media/:id', async (req) => {
    const file = store.deleteMedia((req.params as any).id);
    await rm(join(MEDIA_DIR, file), { force: true });
    return { ok: true };
  });

  api.get('/runner/settings', async () => store.getSettingsRaw());
  api.post(
    '/runner/media',
    { bodyLimit: 60 * 1024 * 1024 },
    async (req) => {
      const b = z
        .object({
          projectId: z.string(),
          agent: z.string(),
          kind: z.enum(['speech', 'sfx']),
          path: z.string().max(500),
          prompt: z.string().max(50_000),
          voice: z.string().max(200).default(''),
          mime: z.string().regex(/^audio\/[\w.+-]+$/),
          chars: z.number().int().min(0),
          dataBase64: z.string().min(1),
        })
        .parse(req.body);
      const data = Buffer.from(b.dataBase64, 'base64');
      const ext = b.mime === 'audio/mpeg' ? 'mp3' : b.mime === 'audio/ogg' ? 'ogg' : b.mime === 'audio/wav' ? 'wav' : 'bin';
      store.getProject(b.projectId);
      const id = store.newMediaId();
      const rel = join(b.projectId, `${id}.${ext}`);
      await mkdir(join(MEDIA_DIR, b.projectId), { recursive: true });
      await writeFile(join(MEDIA_DIR, rel), data);
      const icon = b.kind === 'speech' ? '🔊' : '🎵';
      const what = b.kind === 'speech' ? `Озвучка (${b.chars} симв., голос ${b.voice || '?'})` : 'Звуковой эффект';
      return store.addMedia(
        id,
        { projectId: b.projectId, agent: b.agent, kind: b.kind, path: b.path, prompt: b.prompt, voice: b.voice, mime: b.mime, bytes: data.length, chars: b.chars },
        rel,
        `${icon} ${what} → ${b.path}\n${b.prompt.length > 300 ? b.prompt.slice(0, 300) + '…' : b.prompt}`,
      );
    },
  );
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

// Audio files: <audio src> cannot send headers, so the admin token may come as ?token=.
app.get('/media/:id', async (req, reply) => {
  if (!ADMIN_TOKEN || !safeEq(bearer(req), ADMIN_TOKEN)) return reply.code(401).send({ error: 'unauthorized' });
  const { media, file } = store.getMediaFile((req.params as any).id);
  const data = await readFile(join(MEDIA_DIR, file)).catch(() => null);
  if (!data) return reply.code(404).send({ error: 'file missing' });
  const name = media.path.split(/[\\/]/).pop() || `${media.id}`;
  return reply
    .header('content-type', media.mime)
    .header('cache-control', 'private, max-age=86400')
    .header('content-disposition', `inline; filename="${name.replace(/[^\w.-]/g, '_')}"`)
    .send(data);
});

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
