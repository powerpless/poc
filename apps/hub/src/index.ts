import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { RunnerRpc } from './runner-rpc.ts';
import { registerProfileFileDownload, registerProfileRoutes } from './profiles-api.ts';
import { registerWorkflowRoutes } from './workflow-api.ts';
import { registerArtifactFileRoutes } from './artifact-files.ts';
import { registerToolRoutes } from './tools-api.ts';
import { Auth, safeEq as safeTokenEq, headerToken, isLocalRequest, loadAuthConfig } from './auth.ts';
import { RunnerStreams } from './runner-stream.ts';
import { BackupScheduler, listBackups } from './backup.ts';
import { StorageManager } from './storage.ts';
import { ErrorLog, diagnostics, sanitizedReport } from './diagnostics.ts';
import { ElevenLabs, ElevenLabsError } from '@agent-hub/shared/elevenlabs';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ARTIFACT_TYPES, AUTONOMY_LEVELS, HUMAN, REPO_URL_RE, audioFormatInfo, type HubEvent, sumUsage } from '@agent-hub/shared';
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

const PROFILE_DIR = resolve(process.env.HUB_PROFILE_DIR ?? join(dirname(DB_PATH), 'profiles'));
const ARTIFACT_DIR = resolve(process.env.HUB_ARTIFACT_DIR ?? join(dirname(DB_PATH), 'artifacts'));
/** Versions larger than this stay on the runner only (metadata is still registered). */
const ARTIFACT_MAX_BYTES = Number(process.env.HUB_ARTIFACT_MAX_MB ?? 2048) * 1024 * 1024;
const MEDIA_DIR = resolve(process.env.HUB_MEDIA_DIR ?? join(dirname(DB_PATH), 'media'));
const db = openDb(DB_PATH);
// Anything that was mid-run when the hub stopped is retried by the next runner.
db.exec(`UPDATE agents SET state = 'queued' WHERE state = 'running'; UPDATE runs SET status = 'error', finished_at = datetime('now') WHERE status = 'running';`);
const store = new Store(db, dirname(DB_PATH));
store.reliability.start();

// Behind cloudflared / a reverse proxy on this machine or a private network: trust its X-Forwarded-* headers.
const TRUST_PROXY = process.env.HUB_TRUST_PROXY ?? 'loopback,uniquelocal';
const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["cf-access-jwt-assertion"]'] },
  bodyLimit: 5 * 1024 * 1024,
  trustProxy: TRUST_PROXY === 'false' ? false : TRUST_PROXY === 'true' ? true : TRUST_PROXY.split(',').map((x) => x.trim()),
});
await app.register(websocket);
// Accept an empty JSON body (e.g. DELETE/POST without payload from generic clients).
// Binary uploads (artifact blobs) are streamed, never buffered.
app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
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

const auth = new Auth(db, loadAuthConfig());
for (const p of auth.cfg.problems) console.error(`[hub] ${p}`);
if (!auth.runnerCredentialsConfigured()) {
  console.warn('[hub] No runner token is configured — runners cannot connect. Issue one: npm run runner:token (writes RUNNER_TOKEN to .env).');
}
const unauthorized = (reply: FastifyReply, error = 'unauthorized') => reply.code(401).send({ error });
/** Admin (session / bearer header / Access-gated); cookie sessions also need the CSRF header for changes. */
const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
  const gate = await auth.cfGate(req);
  if (gate) return unauthorized(reply, gate);
  const p = await auth.admin(req);
  if (!p || p.role !== 'admin') return unauthorized(reply);
  if (p.via === 'session' && !auth.csrfOk(req)) return reply.code(403).send({ error: 'missing CSRF header (x-agent-hub-csrf)' });
  (req as any).principal = p;
};
/** Runner endpoints: runner token, and only from this machine unless HUB_REMOTE_RUNNER=1. */
const requireRunner = async (req: FastifyRequest, reply: FastifyReply) => {
  if (!auth.cfg.remoteRunner && !isLocalRequest(req as any)) return reply.code(403).send({ error: 'runner endpoints are local-only (set HUB_REMOTE_RUNNER=1 for a remote runner)' });
  if (!auth.runner(req)) return unauthorized(reply);
};
/** Files opened by <img>/<video>/<a download>: session cookie or bearer header (never ?token=). */
const isAdminRequest = async (req: FastifyRequest) => !!(await auth.admin(req));

const errorLog = new ErrorLog();
app.setErrorHandler((err, req, reply) => {
  if (err instanceof HubError) return reply.code(err.status).send({ error: err.message });
  if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid input', issues: err.issues });
  app.log.error(err);
  errorLog.push(`${req.method} ${req.url.split('?')[0]}`, (err as Error).message);
  return reply.code((err as any).statusCode ?? 500).send({ error: (err as Error).message });
});

// --------------------------------------------------------------- live events

const sockets = new Set<{ send: (s: string) => void }>();
const runnerSockets = new Set<{ send: (s: string) => void }>();
const runnerRpc = new RunnerRpc(runnerSockets);
store.tools.ingest = (projectId, path) => runnerRpc.ingest(projectId, path);
const runnerStreams = new RunnerStreams(runnerSockets);
const BACKUP_DIR = resolve(process.env.HUB_BACKUP_DIR ?? join(dirname(DB_PATH), 'backups'));
const backups = new BackupScheduler(db, BACKUP_DIR, () => store.getSettingsRaw().backup);
backups.start();
const storageMgr = new StorageManager(db, store, runnerRpc, ARTIFACT_DIR);
const HUB_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')).version ?? 'dev';
  } catch {
    return 'dev';
  }
})();
const STARTED_AT = Date.now();
const diagDeps = () => ({
  db,
  store,
  auth,
  backups,
  storage: storageMgr,
  errors: errorLog,
  paths: { db: DB_PATH, data: dirname(DB_PATH), artifacts: ARTIFACT_DIR, profiles: PROFILE_DIR, backups: BACKUP_DIR },
  startedAt: STARTED_AT,
  version: HUB_VERSION,
});
const SHA_RE = /^[a-f0-9]{64}$/;
store.on((e: HubEvent) => {
  const payload = JSON.stringify(e);
  for (const s of sockets) s.send(payload);
});

// Checked before the upgrade: runner → runner token in the Authorization header (local-only by default);
// browser → session cookie + same-site Origin; scripts → admin bearer header. Tokens in the URL are refused.
const wsAuth = async (req: FastifyRequest, reply: FastifyReply) => {
  const role = (req.query as Record<string, string>)?.role;
  if ((req.query as Record<string, string>)?.token) return unauthorized(reply, 'tokens in the URL are not accepted — use the Authorization header or a session');
  if (role === 'runner') return requireRunner(req, reply);
  const gate = await auth.cfGate(req);
  if (gate) return unauthorized(reply, gate);
  const p = await auth.admin(req);
  if (!p || p.role !== 'admin') return unauthorized(reply);
  if (p.via === 'session' && !auth.originOk(req)) return reply.code(403).send({ error: 'cross-site WebSocket refused' });
};
app.get('/ws', { websocket: true, preValidation: wsAuth }, (socket, req) => {
  sockets.add(socket);
  const isRunner = (req.query as Record<string, string>)?.role === 'runner';
  if (isRunner) runnerSockets.add(socket);
  socket.send(JSON.stringify({ type: 'hello' }));
  const ping = setInterval(() => socket.ping(), 25_000);
  socket.on('close', () => {
    clearInterval(ping);
    sockets.delete(socket);
    if (isRunner && runnerSockets.delete(socket) && runnerSockets.size === 0) {
      store.setRunnerStatus({ online: false });
      runnerRpc.failAll('runner отключился');
    }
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

// ------------------------------------------------------------- browser auth
// Login exchanges the admin token for a server-side session (HttpOnly, SameSite=Strict, Secure behind
// HTTPS); the token is not kept in the browser. Cloudflare Access identities (verified JWT) get a session
// without the token when CF_ACCESS_* is configured.
app.post('/auth/login', async (req, reply) => {
  const gate = await auth.cfGate(req);
  if (gate) return unauthorized(reply, gate);
  const wait = auth.loginBlocked(req.ip);
  if (wait) return reply.code(429).header('retry-after', String(wait)).send({ error: `слишком много попыток входа — повторите через ${Math.ceil(wait / 60)} мин` });
  const { token } = z.object({ token: z.string().max(500) }).parse(req.body ?? {});
  if (!auth.cfg.adminToken || !safeTokenEq(token, auth.cfg.adminToken)) {
    auth.loginFailed(req.ip);
    return unauthorized(reply, 'неверный токен');
  }
  auth.loginOk(req.ip);
  auth.createSession(req, reply, 'admin', 'token');
  return { ok: true, user: 'admin' };
});
app.post('/auth/logout', async (req, reply) => {
  const s = auth.session(req);
  if (s) auth.deleteSession(s.id);
  auth.clearCookie(req, reply);
  return { ok: true };
});
app.get('/auth/session', async (req, reply) => {
  const cfConfigured = !!auth.cf;
  const gate = await auth.cfGate(req);
  if (gate) return { authenticated: false, cfAccess: cfConfigured, error: gate };
  const s = auth.session(req);
  if (s) return { authenticated: true, user: s.user, method: s.method, cfAccess: cfConfigured };
  if (auth.cf) {
    const id = await auth.cfIdentity(req);
    if (id && 'email' in id) {
      auth.createSession(req, reply, id.email, 'cf-access');
      return { authenticated: true, user: id.email, method: 'cf-access', cfAccess: true };
    }
  }
  return { authenticated: false, cfAccess: cfConfigured };
});

app.register(async (api) => {
  api.addHook('onRequest', async (req, reply) => (req.url.startsWith('/api/runner/') ? requireRunner(req, reply) : requireAdmin(req, reply)));

  api.get('/projects', async () => store.listProjects());

  const providerSchema = z.object({ provider: z.enum(['codex', 'claude']), name: z.string().regex(/^[a-z0-9_-]+$/).optional(), model: z.string().nullish() });
  api.post('/projects', async (req) => {
    const body = z
      .object({
        name: z.string().min(1),
        goal: z.string().default(''),
        repoPath: z.string().default(''),
        kind: z.enum(['development', 'production']).default('development'),
        profileId: z.string().nullish(),
        workflowTemplateId: z.string().nullish(),
        repoUrl: repoUrlSchema.default(''),
        autoPush: z.boolean().default(false),
        baseBranch: branchSchema.default('main'),
        autonomy: z.enum(AUTONOMY_LEVELS as [string, ...string[]]).default('review'),
        approvalPolicy: z.enum(['MANUAL', 'AUTOMATIC']).default('MANUAL'),
        maxRuns: z.number().int().positive().optional(),
        maxIterations: z.number().int().min(0).max(20).optional(),
        maxTechRetries: z.number().int().min(0).max(20).optional(),
        maxTaskMinutes: z.number().int().min(0).max(7 * 24 * 60).optional(),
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
        profileId: z.string().nullable().optional(),
        repoPath: z.string().optional(),
        repoUrl: repoUrlSchema.optional(),
        autoPush: z.boolean().optional(),
        baseBranch: branchSchema.optional(),
        autonomy: z.enum(AUTONOMY_LEVELS as [string, ...string[]]).optional(),
        // Owner only: this route needs the admin session / token; agent tokens work only for /mcp.
        approvalPolicy: z.enum(['MANUAL', 'AUTOMATIC']).optional(),
        status: z.enum(['running', 'paused']).optional(),
        maxRuns: z.number().int().positive().optional(),
        maxIterations: z.number().int().min(0).max(20).optional(),
        maxTechRetries: z.number().int().min(0).max(20).optional(),
        maxTaskMinutes: z.number().int().min(0).max(7 * 24 * 60).optional(),
      })
      .parse(req.body);
    return store.updateProject((req.params as any).id, patch as any);
  });

  api.delete('/projects/:id', async (req) => {
    const id = (req.params as any).id as string;
    store.deleteProject(id);
    if (/^p_[a-z0-9]+$/.test(id)) {
      await rm(join(MEDIA_DIR, id), { recursive: true, force: true });
      await rm(join(ARTIFACT_DIR, id), { recursive: true, force: true });
    }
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

  // Human intervention in the review cycle.
  const commentSchema = z.object({ comment: z.string().max(5000).default('') });
  api.post('/projects/:id/tasks/:taskId/resume', async (req) => {
    const p = req.params as any;
    return store.resumeTask(p.id, p.taskId, commentSchema.parse(req.body ?? {}).comment);
  });
  api.post('/projects/:id/tasks/:taskId/accept', async (req) => {
    const p = req.params as any;
    return store.acceptAsIs(p.id, p.taskId, commentSchema.parse(req.body ?? {}).comment);
  });

  api.post('/projects/:id/agents/:name/resume', async (req) => {
    const p = req.params as any;
    return store.reliability.resumeAgent(p.id, p.name);
  });
  api.put('/settings/limits', async (req) => {
    const b = z
      .object({
        paidApproval: z.enum(['always', 'over_limit']),
        paidRunsPerDay: z.number().int().min(0).max(100_000),
        paidCharsPerDay: z.number().int().min(0).max(100_000_000),
        warnFreeMb: z.number().int().min(0).max(10_000_000),
        criticalFreeMb: z.number().int().min(0).max(10_000_000),
        maxProjectsMb: z.number().int().min(0).max(100_000_000),
      })
      .partial()
      .parse(req.body);
    return store.updateLimits(b);
  });
  api.put('/settings/backup', async (req) => {
    const b = z.object({ enabled: z.boolean(), intervalHours: z.number().min(1).max(24 * 30), keep: z.number().int().min(1).max(365) }).partial().parse(req.body);
    return store.updateBackupSettings(b);
  });

  // ---- agent settings (per project)
  api.patch('/projects/:id/agents/:name', async (req) => {
    const p = req.params as any;
    const patch = z
      .object({
        displayName: z.string().trim().max(60).optional(),
        role: z.enum(['architect', 'executor']).optional(),
        responsibilities: z.string().max(10_000).nullable().optional(),
        instructions: z.string().max(20_000).optional(),
        maxRuns: z.number().int().min(1).max(10_000).nullable().optional(),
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

  /** One project: usage per agent and per workflow stage (all runs). */
  api.get('/projects/:id/usage', async (req) => {
    const pid = (req.params as any).id as string;
    const runs = store.allRuns(pid);
    const agents = store.listAgents(pid);
    const wf = store.workflow.state(pid);
    const byAgent = agents.map((a) => ({ agent: a.name, provider: a.provider, role: a.role, totals: sumUsage(runs.filter((r) => r.agent === a.name)) }));
    const stages = [...(wf?.stages ?? []).map((s) => ({ id: s.id as string | null, name: `${s.index + 1}. ${s.name}` })), { id: null, name: 'вне этапов workflow' }];
    const byStage = stages
      .map((st) => ({
        stage: st.name,
        byProvider: Object.fromEntries((['claude', 'codex'] as const).map((prov) => [prov, sumUsage(runs.filter((r) => (r.stageId ?? null) === st.id && agents.find((a) => a.name === r.agent)?.provider === prov))])),
      }))
      .filter((x) => x.byProvider.claude.runs + x.byProvider.codex.runs > 0);
    return { byAgent, byStage };
  });

  /** Token usage reported by the CLIs, per project and provider (providers are never mixed: different semantics). */
  api.get('/usage/projects', async () =>
    store.listProjects().map((p) => {
      const runs = store.allRuns(p.id);
      const byProvider = Object.fromEntries(
        (['claude', 'codex'] as const).map((prov) => {
          const agents = new Set(store.listAgents(p.id).filter((a) => a.provider === prov).map((a) => a.name));
          return [prov, sumUsage(runs.filter((r) => agents.has(r.agent)))];
        }),
      );
      return { projectId: p.id, name: p.name, runs: runs.length, byProvider };
    }),
  );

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
      cwd: state.project.kind === 'production' && state.project.repoPath ? state.project.repoPath : '<рабочая папка агента на машине runner’а>',
      reasons: ['<причина пробуждения — подставляется при запуске>'],
      notes: [],
      media: audio && agent.role === 'executor' ? { voice: el.voiceName || el.voiceId, maxChars: el.maxCharsPerRequest, ext: audioFormatInfo(el.outputFormat).ext } : undefined,
      audioAvailable: audio,
      context: store.agentContext(p.id, agent.name),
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

  // ---- profiles & knowledge base
  registerProfileRoutes(api, store, PROFILE_DIR);
  registerWorkflowRoutes(api, store);
  registerToolRoutes(api, store);
  registerArtifactFileRoutes(null, api, { store, artifactDir: ARTIFACT_DIR, adminToken: ADMIN_TOKEN ?? '', isAdmin: isAdminRequest, gate: (req) => auth.cfGate(req), streamFromRunner: (req, reply, v, range, partial) => runnerStreams.serve(req, reply, v, range, partial) });

  // ---- artifacts
  api.get('/projects/:id/artifacts', async (req) => {
    const q = z.object({ type: z.enum(ARTIFACT_TYPES).optional(), taskId: z.string().optional() }).parse(req.query ?? {});
    store.getProject((req.params as any).id);
    return store.artifacts.list((req.params as any).id, q);
  });

  api.get('/runner/settings', async () => store.getSettingsRaw());
  // Runner-scoped project access (the runner never uses the admin API).
  api.get('/runner/projects', async () => store.listProjects());
  api.get('/runner/projects/:id', async (req) => store.getState((req.params as any).id));
  api.patch('/runner/projects/:id', async (req) => {
    const b = z.object({ repoPath: z.string().max(1000).optional(), baseBranch: branchSchema.optional() }).parse(req.body);
    return store.updateProject((req.params as any).id, b);
  });
  api.get('/runner/production-tools', async () => store.tools.listTools());
  api.put('/runner/streams/:id', async (req, reply) => runnerStreams.accept((req.params as any).id, req, reply));

  // Runner tokens (issued here, stored as SHA-256; the plaintext is shown once).
  api.get('/security/runner-tokens', async () => ({ tokens: auth.listRunnerTokens(), env: auth.cfg.runnerTokenHashes.length }));
  api.post('/security/runner-tokens', async (req) => {
    const { name } = z.object({ name: z.string().trim().max(100).default('runner') }).parse(req.body ?? {});
    return auth.issueRunnerToken(name);
  });
  api.delete('/security/runner-tokens/:id', async (req) => {
    auth.revokeRunnerToken((req.params as any).id);
    return { ok: true };
  });

  // ---- diagnostics, backups, storage
  api.get('/diagnostics', async () => diagnostics(diagDeps()));
  api.get('/diagnostics/report', async (_req, reply) =>
    reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="agent-hub-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json"`)
      .send(sanitizedReport(diagDeps())),
  );
  api.get('/backups', async () => ({ dir: BACKUP_DIR, backups: listBackups(BACKUP_DIR), schedule: store.getSettingsRaw().backup, lastError: backups.lastError }));
  api.post('/backups', async (req) => {
    const b = z.object({ passphrase: z.string().min(12, 'пароль шифрования — не короче 12 символов').max(500).optional() }).parse(req.body ?? {});
    return backups.run('manual', b.passphrase);
  });
  api.get('/storage', async () => ({ ...store.reliability.storage(), projects: storageMgr.projectSizes() }));
  api.post('/storage/cleanup/preview', async (req) => {
    const b = z.object({ projectId: z.string().optional() }).parse(req.body ?? {});
    return storageMgr.preview(b.projectId);
  });
  api.post('/storage/cleanup', async (req) => {
    const b = z.object({ previewId: z.string(), categories: z.array(z.enum(['references', 'tool_leftovers', 'old_snapshots', 'hub_orphans'])).optional() }).parse(req.body);
    return storageMgr.apply(b.previewId, b.categories);
  });

  // Sessions (browser logins) — list / revoke.
  api.get('/auth/sessions', async (req) => auth.listSessions((req as any).principal?.sessionId));
  api.delete('/auth/sessions/:id', async (req) => {
    auth.deleteSession((req.params as any).id);
    return { ok: true };
  });
  api.post('/auth/sessions/revoke-others', async (req) => {
    auth.deleteAllSessions((req as any).principal?.sessionId);
    return { ok: true };
  });
  /** Profile + relevant knowledge + current tasks for one agent turn (built fresh every turn). */
  api.get('/runner/projects/:id/context/:agent', async (req) => {
    const p = req.params as any;
    return store.agentContext(p.id, p.agent);
  });

  // Runner → hub: answer to an artifact.ingest request.
  api.post('/runner/requests/:id', async (req) => {
    const b = z
      .object({
        ok: z.boolean(),
        error: z.string().optional(),
        result: z
          .record(z.string(), z.unknown())
          .optional(),
      })
      .parse(req.body);
    runnerRpc.settle((req.params as any).id, b.ok && b.result ? { ok: true, result: b.result } : { ok: false, error: b.error ?? 'runner error' });
    return { ok: true };
  });

  // Runner → hub: blob store (content-addressed by sha256, per project).
  const blobPath = (req: FastifyRequest) => {
    const p = z.object({ pid: z.string().regex(/^p_[a-z0-9]+$/), sha: z.string().regex(SHA_RE) }).parse(req.params);
    store.getProject(p.pid);
    return { ...p, file: join(ARTIFACT_DIR, p.pid, p.sha) };
  };
  api.get('/runner/blobs/:pid/:sha', async (req) => {
    const { file } = blobPath(req);
    return { exists: existsSync(file), maxBytes: ARTIFACT_MAX_BYTES };
  });
  api.put('/runner/blobs/:pid/:sha', async (req, reply) => {
    const { file, sha, pid } = blobPath(req);
    if (existsSync(file)) return { ok: true, existed: true };
    const body = req.body as NodeJS.ReadableStream;
    if (!body || typeof (body as any).pipe !== 'function') throw new HubError('expected application/octet-stream body');
    await mkdir(join(ARTIFACT_DIR, pid), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.part`;
    const hash = createHash('sha256');
    let size = 0;
    try {
      await pipeline(
        body as any,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > ARTIFACT_MAX_BYTES) throw new HubError('file is larger than the hub limit (HUB_ARTIFACT_MAX_MB)', 413);
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(tmp),
      );
      const got = hash.digest('hex');
      if (got !== sha) throw new HubError(`sha256 mismatch: expected ${sha}, got ${got}`, 422);
      await rename(tmp, file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return reply.code(201).send({ ok: true, size });
  });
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
    const b = req.body as any;
    store.setRunnerStatus({ ...b, online: true, ...(b?.metrics ? { heartbeatAt: new Date().toISOString() } : {}) });
    return { ok: true };
  });
  api.get('/runner/projects/:id/agents', async (req) => store.listAgentsWithTokens((req.params as any).id));

  api.post('/runner/runs', async (req) => {
    const b = z.object({ projectId: z.string(), agent: z.string(), reason: z.string().default(''), reasons: z.array(z.string()).max(200).optional() }).parse(req.body);
    // Newer runners send the queued reasons as a list: redundant ones are dropped, an empty turn is not started.
    if (b.reasons) {
      const reasons = store.relevantWakeReasons(b.projectId, b.agent, b.reasons);
      if (!reasons.length) {
        store.skipQueuedTurn(b.projectId, b.agent, b.reasons);
        return { run: null, reasons: [], skipped: true };
      }
      return { run: store.startRun(b.projectId, b.agent, reasons.join('; ')), reasons };
    }
    return { run: store.startRun(b.projectId, b.agent, b.reason) };
  });
  api.post('/runner/runs/:id/log', async (req) => {
    const { chunk } = z.object({ chunk: z.string() }).parse(req.body);
    store.appendRunLog((req.params as any).id, chunk);
    return { ok: true };
  });
  api.post('/runner/runs/:id/finish', async (req) => {
    const b = z
      .object({
        status: z.enum(['ok', 'error']),
        requeue: z.boolean().default(false),
        failure: z.object({ kind: z.enum(['cli_limit', 'cli_auth', 'model', 'network', 'disk', 'timeout', 'crash']), detail: z.string().max(1000).default(''), retryAfterSec: z.number().int().min(0).max(30 * 86400).optional() }).nullish(),
        usage: z
          .object({
            provider: z.enum(['codex', 'claude']),
            inputTokens: z.number().nonnegative().nullable(),
            outputTokens: z.number().nonnegative().nullable(),
            cacheCreationTokens: z.number().nonnegative().nullable(),
            cacheReadTokens: z.number().nonnegative().nullable(),
            requests: z.number().int().nonnegative().nullable(),
            durationMs: z.number().nonnegative().nullable(),
            costUsd: z.number().nonnegative().nullable(),
            model: z.string().max(200).nullish(),
          })
          .nullish(),
      })
      .parse(req.body);
    store.finishRun((req.params as any).id, b.status, b.requeue, b.failure ?? null, (b.usage as any) ?? null);
    return { ok: true };
  });
  api.post('/runner/merge-result', async (req) => {
    const b = z.object({ projectId: z.string(), taskId: z.string(), ok: z.boolean(), info: z.string().default('') }).parse(req.body);
    store.mergeResult(b.projectId, b.taskId, b.ok, b.info);
    return { ok: true };
  });
}, { prefix: '/api' });

registerProfileFileDownload(app, store, PROFILE_DIR, isAdminRequest);

// Artifact version files: admin token or a signed link; Range requests; isolation headers per type.
registerArtifactFileRoutes(app, null, { store, artifactDir: ARTIFACT_DIR, adminToken: ADMIN_TOKEN ?? '', isAdmin: isAdminRequest, gate: (req) => auth.cfGate(req), streamFromRunner: (req, reply, v, range, partial) => runnerStreams.serve(req, reply, v, range, partial) });

// Audio files: <audio src> cannot send headers, so the admin token may come as ?token=.
app.get('/media/:id', async (req, reply) => {
  if (!(await isAdminRequest(req))) return unauthorized(reply);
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
  // Agents' CLIs run on the runner machine: MCP is not exposed through the tunnel / proxy.
  if (!auth.cfg.remoteRunner && !isLocalRequest(req as any)) return reply.code(403).send({ jsonrpc: '2.0', error: { code: -32001, message: 'MCP is local-only' }, id: null });
  const agent = store.agentByToken(headerToken(req));
  if (!agent) return reply.code(401).send({ jsonrpc: '2.0', error: { code: -32001, message: 'invalid agent token' }, id: null });
  const server = buildMcpServer(store, agent, {
    ingest: (projectId, path) => runnerRpc.ingest(projectId, path),
    fetchReference: (req) => runnerRpc.fetchReference(req),
    readProfileFileText: async (file, max) => {
      const p = join(PROFILE_DIR, file.profileId, file.sha256);
      if (!existsSync(p) || file.size > max) return null;
      return (await readFile(p)).toString('utf8');
    },
    readBlobText: async (projectId, sha256, max) => {
      const file = join(ARTIFACT_DIR, projectId, sha256);
      if (!existsSync(file)) return null;
      const buf = await readFile(file);
      return buf.length > max ? null : buf.toString('utf8');
    },
  });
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

// Graceful shutdown: signals (console) or "shutdown" on stdin (the Windows supervisor — no signals there).
let closing = false;
const shutdown = async (why: string) => {
  if (closing) return;
  closing = true;
  app.log.info(`shutting down (${why})`);
  const force = setTimeout(() => process.exit(0), 8000);
  force.unref();
  store.reliability.stop();
  await app.close().catch(() => {});
  try {
    db.close();
  } catch {}
  process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, () => void shutdown(sig));
if (process.env.AGENT_HUB_SUPERVISED === '1') {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => String(d).includes('shutdown') && void shutdown('supervisor'));
}
