import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  HUMAN,
  agentBranch,
  slugify,
  audioFormatInfo,
  type AgentWithToken,
  type AgentContextBundle,
  type ArtifactIngestRequest,
  type ArtifactStreamRequest,
  type StorageRequest,
  type RunnerMetrics,
  type TurnFailure,
  classifyFailure,

  type ReferenceFetchRequest,
  type GitSettings,
  type HubEvent,
  type Project,
  type Provider,
  type ProviderAction,
  type ProviderStatus,
  type Run,
  type RunUsage,
  type Settings,
} from '@agent-hub/shared';
import { buildEnv, checkStatus, login, logout, testConnection, type Streamed } from './providers.ts';
import { buildInvocation } from './agents.ts';
import { ToolRunner, findCommand, killTree } from './tools.ts';
import { resolveCli } from './cli-resolve.ts';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { statfs, stat, realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { isAbsolute, relative } from 'node:path';
import { MediaMcpHost } from './media-mcp.ts';
import { ensureWorkdir } from './workdir.ts';
import { downloadReference, fileBody, ingestFile } from './artifacts.ts';
import { existsSync } from 'node:fs';
import {
  authorEnv,
  autoCommit,
  checkRepo,
  cloneRepo,
  ensureWorktree,
  git as gitCmd,
  initRepo,
  mergeIntoBase,
  pullBase,
  pushBase,
  redactUrl,
  setAuthor,
  syncWithBase,
} from './git.ts';

export interface RunnerOptions {
  hubUrl: string;
  token: string;
  workspace: string;
  /** URL the CLIs use to reach the MCP endpoint (defaults to hubUrl). */
  mcpUrl?: string;
  /**
   * Tests only: run this command instead of the real codex/claude CLI. It gets the same prompt on stdin,
   * the same cwd and agent token, plus AGENT_HUB_MCP_URL / AGENT_HUB_ROLE / AGENT_HUB_AGENT / AGENT_HUB_PROJECT_KIND.
   */
  agentCommand?: { command: string; args: string[] };
  /** Kill an agent turn after this long. */
  turnTimeoutMs?: number;
  log?: (msg: string) => void;
}

interface Slot {
  running: boolean;
  pending: string[];
}

/** Connects to a hub, listens for wake/merge events and drives the agent CLIs. */
export class Runner {
  private ws: WebSocket | null = null;
  private slots = new Map<string, Slot>();
  private projects = new Map<string, Project>();
  private stopped = false;
  private log: (msg: string) => void;
  private mergeQueue: Promise<void> = Promise.resolve();

  constructor(private opts: RunnerOptions) {
    this.log = opts.log ?? ((m) => console.log(`[runner] ${m}`));
    this.opts.workspace = resolve(opts.workspace);
  }

  // --------------------------------------------------------------- hub I/O

  private async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(this.opts.hubUrl.replace(/\/$/, '') + path, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${j.error ?? ''}`);
    return j;
  }

  async start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.tools.stop();
    // Agent CLIs must not outlive the runner (they would keep running unsupervised).
    for (const c of this.children) killTree(c);
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.ws?.close();
    this.media.stop();
  }

  private secretCache: string[] | null = null;
  /** Agent CLI processes of running turns. */
  private children = new Set<ChildProcess>();
  private readonly startedAt = Date.now();
  private conn = { connectedAt: null as string | null, reconnects: 0, lastError: '', lastErrorAt: null as string | null };
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private cpuPrev = cpus().map((c) => c.times);

  private noteError(msg: string) {
    this.conn.lastError = msg.slice(0, 500);
    this.conn.lastErrorAt = new Date().toISOString();
  }

  /** CPU usage since the previous sample (all cores). */
  private cpuUsage(): number | null {
    const now = cpus().map((c) => c.times);
    let idle = 0;
    let total = 0;
    now.forEach((t, i) => {
      const p = this.cpuPrev[i];
      if (!p) return;
      idle += t.idle - p.idle;
      total += t.user - p.user + (t.nice - p.nice) + (t.sys - p.sys) + (t.irq - p.irq) + (t.idle - p.idle);
    });
    this.cpuPrev = now;
    return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : null;
  }

  private async metrics(): Promise<RunnerMetrics> {
    const c = cpus();
    let disk: RunnerMetrics['disk'] = null;
    try {
      const st = await statfs(this.opts.workspace);
      disk = { path: this.opts.workspace, freeMb: Math.round((st.bavail * st.bsize) / 1048576), totalMb: Math.round((st.blocks * st.bsize) / 1048576) };
    } catch {}
    const gpus: RunnerMetrics['gpus'] = [];
    const smi = findCommand('nvidia-smi');
    if (smi) {
      const r = spawnSync(smi, ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      for (const line of String(r.stdout ?? '').trim().split('\n').filter(Boolean)) {
        const [name, util, used, total] = line.split(',').map((x) => x.trim());
        const num = (x: string) => (x !== '' && Number.isFinite(Number(x)) ? Number(x) : null);
        gpus.push({ name, utilPct: num(util), memUsedMb: num(used), memTotalMb: num(total) });
      }
    }
    const active = [...this.slots.entries()].filter(([, sl]) => sl.running).map(([k]) => k);
    const queued = [...this.slots.values()].reduce((n, sl) => n + sl.pending.length, 0);
    const profile = process.env.USERPROFILE ?? process.env.HOME ?? '';
    const machineAccount = /\$$/.test(process.env.USERNAME ?? '');
    const session: RunnerMetrics['session'] =
      process.platform === 'win32' ? (/systemprofile|ServiceProfiles/i.test(profile) || machineAccount ? 'service' : 'interactive') : profile ? 'interactive' : 'unknown';
    return {
      version: process.env.npm_package_version ?? 'dev',
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      session,
      cpu: { model: c[0]?.model?.trim() ?? '', cores: c.length, usagePct: this.cpuUsage(), load1: process.platform === 'win32' ? null : loadavg()[0] },
      memory: { totalMb: Math.round(totalmem() / 1048576), freeMb: Math.round(freemem() / 1048576) },
      gpus,
      disk,
      agents: { active, queued },
      tools: this.tools.stats(),
      connection: { ...this.conn },
      projects: this.projectSizes,
    };
  }

  /** Every 15 s while connected: liveness + workstation metrics. */
  private async heartbeat() {
    const send = async () => {
      void this.scanProjectSizes().catch(() => {});
      try {
        await this.api('POST', '/api/runner/status', { host: hostname(), platform: process.platform, metrics: await this.metrics() });
      } catch (e) {
        this.noteError(`heartbeat: ${(e as Error).message}`);
      }
    };
    await send();
    if (!this.hbTimer) this.hbTimer = setInterval(() => void (this.conn.connectedAt && send()), Number(process.env.RUNNER_HEARTBEAT_MS ?? 15_000));
  }

  /** Hub request: stream a byte range of a version kept only here (bigger than the hub limit). */
  private async streamArtifact(r: ArtifactStreamRequest) {
    const url = `${this.opts.hubUrl.replace(/\/$/, '')}/api/runner/streams/${r.requestId}`;
    const auth = { authorization: `Bearer ${this.opts.token}` };
    try {
      const p = await this.project(r.projectId);
      if (p.kind !== 'production') throw new Error('not a production project');
      const wd = await this.workdirFor(p);
      const rel = String(r.snapshotPath).replace(/\\/g, '/');
      if (!rel.startsWith('.agent-hub/versions/') || rel.includes('..')) throw new Error('bad snapshot path');
      const abs = resolve(wd, rel);
      const back = relative(wd, abs);
      if (back.startsWith('..') || isAbsolute(back)) throw new Error('bad snapshot path');
      const st = await stat(abs);
      if (st.size !== r.size) throw new Error('snapshot size differs from the registered version');
      if (r.start < 0 || r.end >= r.size || r.start > r.end) throw new Error('bad range');
      const body = Readable.toWeb(createReadStream(abs, { start: r.start, end: r.end }));
      const res = await fetch(url, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/octet-stream', 'content-length': String(r.end - r.start + 1) },
        body: body as any,
        duplex: 'half',
      } as RequestInit);
      await res.arrayBuffer().catch(() => {});
    } catch (e) {
      // The browser went away (the hub aborted the upload), or the file is unavailable.
      if (!/aborted|terminated|socket|ECONNRESET|other side closed/i.test((e as Error).message)) {
        await fetch(url, { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-stream-error': encodeURIComponent((e as Error).message) }, body: '' }).catch(() => {});
      }
    }
  }
  /** Production tools (local queue; state on the hub). */
  private tools = new ToolRunner({
    api: (m, p, b) => this.api(m, p, b),
    workdir: async (projectId) => {
      const p = await this.project(projectId);
      if (p.kind !== 'production') throw new Error('инструменты работают в production-проектах');
      return this.workdirFor(p);
    },
    settings: () => this.settings(),
    diskProblem: () => this.diskProblem(),
    log: (m) => this.log(m),
    secrets: () => {
      if (!this.secretCache) {
        this.secretCache = [this.opts.token];
        void this.settings()
          .then((s) => {
            this.secretCache = [this.opts.token, s.elevenlabs.apiKey ?? '', s.git.token ?? '', ...Object.values(s.providers).flatMap((p) => [p.apiKey ?? '', p.oauthToken ?? ''])].filter(Boolean);
          })
          .catch(() => {});
      }
      return this.secretCache;
    },
  });

  /** Local MCP server with ElevenLabs tools for executor turns. */
  private media = new MediaMcpHost();

  private connect() {
    if (this.stopped) return;
    const url = this.opts.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws?role=runner';
    // Token in the Authorization header — never in the URL.
    const ws = new (WebSocket as any)(url, { headers: { authorization: `Bearer ${this.opts.token}` } }) as WebSocket;
    this.ws = ws;
    ws.onopen = () => {
      this.log(`connected to ${this.opts.hubUrl}`);
      this.conn.connectedAt = new Date().toISOString();
      void this.heartbeat();
      this.resume().catch((e) => this.log(`resume failed: ${e.message}`));
      this.reportStatus().catch((e) => this.log(`status failed: ${e.message}`));
      this.tools.reconcile().catch((e) => this.log(`tools reconcile failed: ${e.message}`));
      this.tools.checkAvailability().catch((e) => this.log(`tools check failed: ${e.message}`));
    };
    ws.onmessage = (ev) => {
      let e: HubEvent;
      try {
        e = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      this.onEvent(e).catch((err) => this.log(`event error: ${err.message}`));
    };
    ws.onclose = (ev) => {
      if (ev.code === 4401) {
        this.log('hub rejected the token — check HUB_TOKEN');
        this.stopped = true;
        return;
      }
      this.conn.reconnects++;
      this.conn.connectedAt = null;
      if (ev.code !== 1000) this.noteError(`соединение с хабом закрыто (код ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`);
      this.log('disconnected, retrying in 3s');
      setTimeout(() => this.connect(), 3000);
    };
    ws.onerror = (ev: any) => this.noteError(`ошибка WebSocket: ${ev?.message ?? 'хаб недоступен'}`);
  }

  /** After (re)connecting, pick up agents left queued while no runner was online. */
  private async resume() {
    const projects: Project[] = await this.api('GET', '/api/runner/projects');
    for (const p of projects) {
      this.projects.set(p.id, p);
      if (p.status !== 'running') continue;
      const state = await this.api('GET', `/api/runner/projects/${p.id}`);
      for (const a of state.agents) {
        if (a.state === 'queued' || a.state === 'running') this.enqueue(p.id, a.name, 'resumed after runner reconnect');
      }
    }
  }

  private async onEvent(e: HubEvent) {
    switch (e.type) {
      case 'project.deleted':
        this.projects.delete(e.projectId);
        for (const [key, slot] of this.slots) if (key.startsWith(`${e.projectId}/`)) slot.pending.length = 0;
        break;
      case 'project.updated':
        this.projects.set(e.projectId, e.project);
        break;
      case 'reference.fetch':
        void this.fetchReference(e.request);
        break;
      case 'artifact.ingest':
        void this.ingest(e.request);
        break;
      case 'project.prepare':
        void this.prepare(e.projectId);
        break;
      case 'project.sync':
        void this.sync(e.projectId, e.push);
        break;
      case 'agent.wake':
        this.enqueue(e.projectId, e.agent, e.reason);
        break;
      case 'runner.command':
        void this.providerCommand(e.provider, e.action);
        break;
      case 'settings.updated':
        void this.reportStatus().catch(() => {});
        this.secretCache = null;
        void this.tools.refreshLimits().catch(() => {});
        void this.tools.checkAvailability().catch(() => {});
        break;
      case 'storage.scan':
      case 'storage.delete':
        void this.storageRequest(e.type, e.request);
        break;
      case 'artifact.stream':
        void this.streamArtifact(e.request);
        break;
      case 'tool.dispatch':
        void this.tools.dispatch(e.executionId).catch((err) => this.log(`tool ${e.executionId}: ${err.message}`));
        break;
      case 'tool.cancel':
        this.tools.cancel(e.executionId);
        break;
      case 'tools.check':
        void this.tools.checkAvailability().catch((err) => this.log(`tools check: ${err.message}`));
        break;
      case 'task.merge':
        this.mergeQueue = this.mergeQueue.then(() => this.merge(e.projectId, e.taskId, e.branch)).catch((err) => this.log(`merge: ${err.message}`));
        break;
    }
  }

  // ------------------------------------------------------------ scheduling

  private enqueue(projectId: string, agent: string, reason: string) {
    const key = `${projectId}/${agent}`;
    const slot = this.slots.get(key) ?? { running: false, pending: [] };
    this.slots.set(key, slot);
    if (!slot.pending.includes(reason)) slot.pending.push(reason);
    if (!slot.running) void this.drain(projectId, agent, slot);
  }

  private async drain(projectId: string, agentName: string, slot: Slot) {
    slot.running = true;
    try {
      while (slot.pending.length && !this.stopped) {
        // Small debounce so bursts of events become one turn.
        await new Promise((r) => setTimeout(r, 1500));
        const reasons = slot.pending.splice(0);
        await this.turn(projectId, agentName, reasons, () => slot.pending.length > 0);
      }
    } catch (e) {
      this.log(`${agentName}@${projectId}: ${(e as Error).message}`);
    } finally {
      slot.running = false;
    }
  }

  // ----------------------------------------------------------- workspaces

  private async project(projectId: string): Promise<Project> {
    const p = (await this.api('GET', `/api/runner/projects/${projectId}`)).project as Project;
    this.projects.set(projectId, p);
    return p;
  }

  private repoLocks = new Map<string, Promise<unknown>>();

  /** Serialize repo-level git operations (clone, pull, merge, push) per project. */
  private withRepoLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.repoLocks.set(projectId, next);
    return next;
  }

  private systemMessage(projectId: string, body: string, to: string | null = null) {
    return this.api('POST', `/api/runner/projects/${projectId}/message`, { body, to }).catch(() => {});
  }

  /**
   * Ensure the project's main repo exists on this machine:
   * existing path → verify; repoUrl → clone into the workspace; otherwise → fresh local repo.
   */
  private repoFor(p: Project, git: GitSettings): Promise<string> {
    return this.withRepoLock(p.id, async () => {
      const fresh = await this.project(p.id); // another call may have cloned meanwhile
      Object.assign(p, fresh);
      if (!p.repoPath) {
        const slug = slugify(p.name);
        const path = join(this.opts.workspace, 'repos', `${slug}-${p.id}`);
        if (p.repoUrl) {
          this.log(`cloning ${redactUrl(p.repoUrl)} → ${path}`);
          await this.systemMessage(p.id, `Клонирую ${redactUrl(p.repoUrl)}…`, HUMAN);
          const { base, note } = await cloneRepo(p.repoUrl, path, p.baseBranch, git);
          const patch: Partial<Project> = { repoPath: path };
          if (base !== p.baseBranch) patch.baseBranch = base;
          await this.api('PATCH', `/api/runner/projects/${p.id}`, patch);
          Object.assign(p, patch);
          const head = (await gitCmd(path, ['log', '--oneline', '-1'])).out;
          await this.systemMessage(p.id, `Репозиторий склонирован в ${path}\nВетка: ${p.baseBranch}, последний коммит: ${head}${note ? `\nВнимание: ${note}` : ''}`, HUMAN);
        } else {
          await initRepo(path, p.baseBranch);
          await this.api('PATCH', `/api/runner/projects/${p.id}`, { repoPath: path });
          p.repoPath = path;
          this.log(`created repo ${path}`);
        }
      }
      await checkRepo(p.repoPath, p.baseBranch);
      return p.repoPath;
    });
  }

  /** Clone/create the repo as soon as a project is created and report problems in the chat. */
  private async prepare(projectId: string) {
    try {
      const p = await this.project(projectId);
      if (p.kind === 'production') {
        const dir = await this.workdirFor(p);
        const git = existsSync(join(dir, '.git'));
        await this.systemMessage(
          projectId,
          `Рабочая папка проекта готова: ${dir}\nGit: ${git ? 'да (репозиторий найден)' : 'нет — агенты могут работать без него'}`,
          HUMAN,
        );
        return;
      }
      if (p.repoPath && !p.repoUrl) return;
      await this.repoFor(p, (await this.settings()).git);
    } catch (e) {
      await this.systemMessage(projectId, `❌ Репозиторий не готов: ${(e as Error).message}`, HUMAN);
    }
  }

  /** Pull base from origin and optionally push it. Triggered from the UI. */
  private async sync(projectId: string, push: boolean) {
    try {
      const p = await this.project(projectId);
      const g = (await this.settings()).git;
      const repo = await this.repoFor(p, g);
      const lines: string[] = [];
      await this.withRepoLock(projectId, async () => {
        const pulled = await pullBase(repo, p.baseBranch, g);
        lines.push(`${pulled.ok ? '⬇' : '❌'} Получение: ${pulled.out}`);
        if (push && pulled.ok) {
          const pushed = await pushBase(repo, p.baseBranch, g);
          lines.push(`${pushed.ok ? '⬆' : '❌'} Отправка: ${pushed.out}`);
        }
      });
      await this.systemMessage(projectId, lines.join('\n'), HUMAN);
    } catch (e) {
      await this.systemMessage(projectId, `❌ Синхронизация не удалась: ${(e as Error).message}`, HUMAN);
    }
  }

  /**
   * Production: the project's shared working directory. Created in <workspace>/projects/ when no path
   * was given; an explicit path is created if missing. Always checked for isolation from other projects.
   */
  private workdirFor(p: Project): Promise<string> {
    return this.withRepoLock(p.id, async () => {
      Object.assign(p, await this.project(p.id));
      const others = ((await this.api('GET', '/api/runner/projects')) as Project[]).filter((x) => x.id !== p.id && x.repoPath).map((x) => x.repoPath);
      const check = { workspace: this.opts.workspace, otherProjectDirs: others };
      if (!p.repoPath) {
        const slug = slugify(p.name);
        const dir = ensureWorkdir(join(this.opts.workspace, 'projects', `${slug}-${p.id}`), check);
        await this.api('PATCH', `/api/runner/projects/${p.id}`, { repoPath: dir });
        p.repoPath = dir;
        this.log(`created workdir ${dir}`);
        return dir;
      }
      return ensureWorkdir(p.repoPath, check);
    });
  }

  /**
   * Hub request: register a project file as an artifact version. All file access happens here, on the
   * runner; only metadata goes back to the hub, and the bytes are streamed to the hub's blob store.
   */
/**
   * Hub request: copy a profile reference file into the requesting agent's working directory
   * (production: the shared workdir; development: the agent's own worktree), under .agent-hub/references/.
   */
  private async fetchReference(req: ReferenceFetchRequest) {
    const reply = (body: unknown) => this.api('POST', `/api/runner/requests/${req.requestId}`, body).catch(() => {});
    try {
      const p = await this.project(req.projectId);
      let dir: string;
      if (p.kind === 'production') dir = await this.workdirFor(p);
      else {
        const repo = await this.repoFor(p, (await this.settings()).git);
        dir = this.worktreePath(p, req.agent);
        await ensureWorktree(repo, dir, agentBranch(req.agent), p.baseBranch);
      }
      const base = this.opts.hubUrl.replace(/\/$/, '');
      const result = await downloadReference(dir, req.name, req.sha256, async () => {
        const r = await fetch(`${base}/api/runner/profile-files/${req.fileId}`, { headers: { authorization: `Bearer ${this.opts.token}` } });
        if (!r.ok || !r.body) throw new Error(`загрузка с хаба не удалась: HTTP ${r.status}`);
        return r.body;
      });
      await reply({ ok: true, result });
    } catch (e) {
      await reply({ ok: false, error: (e as Error).message });
    }
  }

  private async ingest(req: ArtifactIngestRequest) {
    const reply = (body: unknown) => this.api('POST', `/api/runner/requests/${req.requestId}`, body).catch(() => {});
    try {
      const p = await this.project(req.projectId);
      if (p.kind !== 'production') throw new Error('реестр артефактов доступен только в production-проектах');
      const dir = await this.workdirFor(p);
      const base = this.opts.hubUrl.replace(/\/$/, '');
      const result = await ingestFile(dir, req.path, {
        exists: (sha) => this.api('GET', `/api/runner/blobs/${p.id}/${sha}`),
        upload: async (sha, file, size) => {
          const r = await fetch(`${base}/api/runner/blobs/${p.id}/${sha}`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/octet-stream', 'content-length': String(size) },
            body: fileBody(file),
            duplex: 'half',
          } as RequestInit);
          if (!r.ok) throw new Error(`загрузка на хаб не удалась: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
        },
      });
      this.log(`artifact ${result.path} (${result.size} B, ${result.sha256.slice(0, 12)}…) ingested`);
      await reply({ ok: true, result });
    } catch (e) {
      await reply({ ok: false, error: (e as Error).message });
    }
  }

  private worktreePath(p: Project, agent: string) {
    return join(this.opts.workspace, 'worktrees', p.id, agent);
  }

  // ----------------------------------------------------------------- turns

  private async turn(projectId: string, agentName: string, queuedReasons: string[], hasMore: () => boolean) {
    let reasons = queuedReasons;
    const p = await this.project(projectId);
    if (p.status !== 'running') return;
    const team: AgentWithToken[] = await this.api('GET', `/api/runner/projects/${projectId}/agents`);
    const agent = team.find((a) => a.name === agentName);
    if (!agent) return;
    const settings = await this.settings();
    const providerSettings = settings.providers[agent.provider];

    // The hub may drop reasons that became redundant while the turn was queued (e.g. "stage started — plan its tasks"
    // when the task already exists) and skip the turn when nothing is left.
    const started = await this.api<{ run: Run | null; reasons?: string[] }>('POST', '/api/runner/runs', { projectId, agent: agentName, reason: reasons.join('; '), reasons });
    const run = started.run;
    if (!run) return; // paused, budget exhausted or nothing left to do
    if (started.reasons?.length) reasons = started.reasons;

    const logChunk = (s: string) => this.api('POST', `/api/runner/runs/${run.id}/log`, { chunk: s + '\n' }).catch(() => {});
    let status: 'ok' | 'error' = 'ok';
    let failure: TurnFailure | null = null;
    let mediaSession: { token: string; close: () => void } | null = null;
    let usage: (() => RunUsage | null) | null = null;
    try {
      // Critical disk space: do not start a CLI that would fail half-way (the hub pauses the agent until space is back).
      const disk = await this.diskProblem();
      if (disk) {
        failure = { kind: 'disk', detail: disk };
        throw new Error(disk);
      }
      if (!providerSettings.enabled) throw new Error(`Провайдер ${agent.provider} отключён в настройках`);
      const production = p.kind === 'production';
      const notes: string[] = [];
      let repo: string;
      let cwd: string;
      if (production) {
        // One shared directory for the whole team; access level comes from the CLI sandbox/permissions per role.
        repo = cwd = await this.workdirFor(p);
      } else {
        repo = await this.repoFor(p, settings.git);
        if (p.repoUrl) {
          // Pick up commits pushed to the remote by humans or CI since the last turn.
          const pulled = await this.withRepoLock(p.id, () => pullBase(repo, p.baseBranch, settings.git));
          if (!pulled.ok) {
            notes.push(`Could not update ${p.baseBranch} from origin: ${pulled.out}`);
            await logChunk(`⚠ origin: ${pulled.out}`);
          } else if (pulled.out.startsWith('получено')) {
            await logChunk(`⬇ origin: ${pulled.out}`);
          }
        }
        cwd = this.worktreePath(p, agentName);
        await ensureWorktree(repo, cwd, agentBranch(agentName), p.baseBranch);
        const conflict = await syncWithBase(cwd, p.baseBranch);
        if (conflict) notes.push(conflict);
      }

      const el = settings.elevenlabs;
      const audioAvailable = el.enabled && !!el.apiKey;
      if (audioAvailable && agent.role === 'executor') {
        await this.media.start();
        mediaSession = this.media.open({
          projectId,
          agent: agentName,
          cwd,
          settings: el,
          upload: (m) =>
            this.api('POST', '/api/runner/media', {
              projectId,
              agent: agentName,
              kind: m.kind,
              path: m.path,
              prompt: m.prompt,
              voice: m.voice,
              mime: m.mime,
              chars: m.chars,
              dataBase64: m.data.toString('base64'),
            }),
        });
      }

      const inv = buildInvocation({
        project: p,
        agent,
        team,
        cwd,
        repoGitDir: production ? '' : join(repo, '.git'),
        workdirIsGit: production ? existsSync(join(cwd, '.git')) : undefined,
        mcpUrl: (this.opts.mcpUrl ?? this.opts.hubUrl).replace(/\/$/, '') + '/mcp',
        reasons,
        notes,
        settings: providerSettings,
        media: mediaSession
          ? { url: this.media.url, token: mediaSession.token, voice: el.voiceName || el.voiceId, maxChars: el.maxCharsPerRequest, ext: audioFormatInfo(el.outputFormat).ext }
          : undefined,
        audioAvailable,
        // Fresh every turn: approved knowledge and profile edits apply from the next run on.
        context: await this.api<AgentContextBundle>('GET', `/api/runner/projects/${projectId}/context/${encodeURIComponent(agentName)}`).catch(() => null),
      });
      usage = () => inv.usage?.result() ?? null;
      this.gitIdentity = authorEnv(settings.git);
      setAuthor(settings.git.authorName, settings.git.authorEmail);
      this.log(`▶ ${agentName}@${p.name}: ${reasons.join('; ')}`);
      await logChunk(`▶ ${inv.command} (${p.autonomy}, ${production ? 'production' : 'development'}) in ${cwd}${mediaSession ? ' · 🔊 ElevenLabs' : ''}`);
      if (this.opts.agentCommand) {
        // Mock agent (tests): same prompt, cwd and credentials, different program.
        inv.command = this.opts.agentCommand.command;
        inv.args = [...this.opts.agentCommand.args];
        Object.assign(inv.env, {
          AGENT_HUB_MCP_URL: (this.opts.mcpUrl ?? this.opts.hubUrl).replace(/\/$/, '') + '/mcp',
          AGENT_HUB_ROLE: agent.role,
          AGENT_HUB_AGENT: agent.name,
          AGENT_HUB_PROJECT_KIND: p.kind,
          AGENT_HUB_PROJECT_ID: p.id,
          AGENT_HUB_REASONS: reasons.join(' | '),
        });
        inv.summarize = (line) => line.trim() || null;
      }
      const res = await this.exec(inv, cwd, logChunk);
      const code = res.code;
      if (code !== 0 || res.timedOut) {
        status = 'error';
        failure = classifyFailure(res.tail, { timedOut: res.timedOut, exitCode: code });
        await logChunk(`⚠ turn failed: ${failure.kind}${failure.detail ? ` — ${failure.detail}` : ''}`);
      }
      // Production: git is optional, the runner never commits on the team's behalf.
      if (!production && agent.role === 'executor' && (await autoCommit(cwd, 'WIP: auto-commit by agent-hub after turn'))) {
        await logChunk('• runner auto-committed leftover changes');
      }
      this.log(`■ ${agentName}@${p.name} exited ${code}`);
    } catch (e) {
      status = 'error';
      failure ??= classifyFailure((e as Error).message);
      await logChunk(`❌ ${(e as Error).message}`);
      this.log(`${agentName}: ${(e as Error).message}`);
    } finally {
      mediaSession?.close();
      // Delivered even across a lost connection / hub restart, so the agent never stays "running".
      await this.reliablePost(`/api/runner/runs/${run.id}/finish`, { status, requeue: hasMore(), failure, usage: usage?.() ?? null });
    }
  }

  /** POST with retries (network loss, hub restart): up to ~1 h, then give up (the hub closes lost runs itself). */
  private async reliablePost(path: string, body: unknown) {
    for (let i = 0; i < 720 && !this.stopped; i++) {
      try {
        await this.api('POST', path, body);
        return;
      } catch (e) {
        if (/→ (4\d\d)/.test((e as Error).message) && !/→ (408|429)/.test((e as Error).message)) return; // rejected for good
        await new Promise((r) => setTimeout(r, Math.min(5000, 500 * 2 ** Math.min(i, 4))));
      }
    }
  }

  /**
   * Storage cleanup on the runner. The hub decides WHAT may go (it knows approvals, versions, dependencies);
   * the runner re-checks every path: relative, inside the project directory (symlinks resolved), never .git,
   * never an existing artifact file (the hub sends only candidates), files only.
   */
  private async storageRequest(kind: 'storage.scan' | 'storage.delete', r: StorageRequest) {
    const reply = (body: unknown) => this.api('POST', `/api/runner/requests/${r.requestId}`, body).catch(() => {});
    try {
      const p = await this.project(r.projectId);
      if (!p.repoPath || !existsSync(p.repoPath)) return await reply({ ok: true, result: { files: [], dirs: [], deleted: 0, bytes: 0, skipped: [] } });
      const root = await realpath(p.repoPath);
      const safe = async (rel: string) => {
        const norm = String(rel).replace(/\\/g, '/');
        if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..') || norm.split('/')[0] === '.git') return null;
        const abs = resolve(root, norm);
        const real = await realpath(abs).catch(() => null);
        if (!real) return null;
        const back = relative(root, real);
        if (back.startsWith('..') || isAbsolute(back)) return null;
        return real;
      };
      if (kind === 'storage.scan') {
        const files: { path: string; bytes: number }[] = [];
        for (const rel of r.paths.slice(0, 20_000)) {
          const abs = await safe(rel);
          const st = abs ? await stat(abs).catch(() => null) : null;
          if (st?.isFile()) files.push({ path: rel, bytes: st.size });
        }
        const dirs: { path: string; bytes: number }[] = [];
        for (const rel of r.dirs) {
          const abs = await safe(rel);
          if (abs) dirs.push({ path: rel, bytes: await dirSize(abs) });
        }
        return await reply({ ok: true, result: { files, dirs } });
      }
      let deleted = 0;
      let bytes = 0;
      const skipped: string[] = [];
      const { rm } = await import('node:fs/promises');
      for (const rel of r.paths.slice(0, 20_000)) {
        const abs = await safe(rel);
        const st = abs ? await stat(abs).catch(() => null) : null;
        if (!abs || !st) {
          skipped.push(rel);
          continue;
        }
        // Directories only for the re-downloadable reference cache; everything else file by file.
        if (st.isDirectory() && !String(rel).replace(/\\/g, '/').startsWith('.agent-hub/references')) {
          skipped.push(rel);
          continue;
        }
        const size = st.isDirectory() ? await dirSize(abs) : st.size;
        await rm(abs, { recursive: st.isDirectory(), force: true });
        deleted++;
        bytes += size;
      }
      void this.scanProjectSizes(true).catch(() => {});
      await reply({ ok: true, result: { deleted, bytes, skipped } });
    } catch (e) {
      await reply({ ok: false, error: (e as Error).message });
    }
  }

  /** Free space below the critical threshold, or the project quota exceeded → reason; otherwise null. */
  private async diskProblem(): Promise<string | null> {
    const lim = (await this.settings()).limits;
    try {
      const st = await statfs(this.opts.workspace);
      const freeMb = Math.round((st.bavail * st.bsize) / 1048576);
      if (freeMb < lim.criticalFreeMb) return `ENOSPC: free space ${freeMb} MB is below the critical threshold ${lim.criticalFreeMb} MB`;
    } catch {}
    if (lim.maxProjectsMb > 0 && this.projectSizes.length) {
      const mb = Math.round(this.projectSizes.reduce((n, p) => n + p.bytes, 0) / 1048576);
      if (mb > lim.maxProjectsMb) return `ENOSPC: projects use ${mb} MB, above the limit ${lim.maxProjectsMb} MB`;
    }
    return null;
  }

  // ------------------------------------------------------------ project sizes
  private projectSizes: NonNullable<RunnerMetrics['projects']> = [];
  private sizingAt = 0;

  /** Sizes of project directories (incl. .agent-hub/versions snapshots and references), refreshed every 5 min. */
  private async scanProjectSizes(force = false) {
    if (!force && Date.now() - this.sizingAt < Number(process.env.RUNNER_SIZE_SCAN_MS ?? 5 * 60_000)) return;
    this.sizingAt = Date.now();
    const projects: Project[] = await this.api('GET', '/api/runner/projects').catch(() => []);
    const out: NonNullable<RunnerMetrics['projects']> = [];
    for (const p of projects) {
      if (!p.repoPath || !existsSync(p.repoPath)) continue;
      out.push({
        projectId: p.id,
        bytes: await dirSize(p.repoPath),
        versionsBytes: await dirSize(join(p.repoPath, '.agent-hub', 'versions')),
        referencesBytes: await dirSize(join(p.repoPath, '.agent-hub', 'references')),
        scannedAt: new Date().toISOString(),
      });
    }
    this.projectSizes = out;
  }

  /** Run the CLI; returns the exit code plus the output tail (for failure classification). */
  private exec(inv: ReturnType<typeof buildInvocation>, cwd: string, logChunk: (s: string) => Promise<unknown>): Promise<{ code: number; tail: string; timedOut: boolean }> {
    return new Promise((resolveExit) => {
      let timedOut = false;
      let rawTail = '';
      const cli = resolveCli(inv.command);
      const child = spawn(cli.command, [...cli.prefix, ...inv.args], {
        cwd,
        env: { ...buildEnv(inv, this.gitIdentity), ...cli.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.children.add(child);
      child.on('close', () => this.children.delete(child));
      const timeout = setTimeout(() => {
        timedOut = true;
        void logChunk('⏱ turn timed out, killing the CLI and its child processes');
        killTree(child);
      }, this.opts.turnTimeoutMs ?? 30 * 60_000);

      let buffer: string[] = [];
      const flush = () => {
        if (buffer.length) void logChunk(buffer.join('\n'));
        buffer = [];
      };
      const flusher = setInterval(flush, 1000);

      createInterface({ input: child.stdout }).on('line', (line) => {
        rawTail = (rawTail + line + '\n').slice(-4000);
        inv.usage?.feed(line);
        const s = inv.summarize(line);
        if (s) buffer.push(s);
      });
      let stderrTail = '';
      child.stderr.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-4000);
      });
      child.on('error', (err) => {
        buffer.push(`❌ failed to start ${inv.command}: ${err.message}`);
        stderrTail += `\n${err.message}`;
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        clearInterval(flusher);
        if (code !== 0 && stderrTail.trim()) buffer.push(`stderr:\n${stderrTail.trim()}`);
        flush();
        resolveExit({ code: code ?? 1, tail: `${rawTail}\n${stderrTail}`, timedOut });
      });
      child.stdin.end(inv.stdin);
    });
  }

  // ------------------------------------------------------------- providers

  private settings(): Promise<Settings> {
    return this.api('GET', '/api/runner/settings');
  }

  private postStatus(providers: Partial<Record<Provider, Partial<ProviderStatus>>> = {}) {
    return this.api('POST', '/api/runner/status', { host: hostname(), platform: process.platform, providers }).catch(() => {});
  }

  async reportStatus() {
    const s = await this.settings();
    const [codex, claude] = await Promise.all([checkStatus('codex', s.providers.codex), checkStatus('claude', s.providers.claude)]);
    await this.postStatus({ codex, claude });
  }

  private active = new Map<Provider, Streamed>();
  /** Commit identity passed to agent CLIs. */
  private gitIdentity: Record<string, string> = {};

  private async providerCommand(provider: Provider, action: ProviderAction) {
    const s = (await this.settings()).providers[provider];
    if (action === 'check') {
      await this.postStatus({ [provider]: await checkStatus(provider, s) });
      return;
    }
    this.active.get(provider)?.kill();
    const at = new Date().toISOString();
    let output = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const push = (running: boolean) => this.postStatus({ [provider]: { activity: { action, running, output: output.slice(-8000), at } } });
    const onOutput = (chunk: string) => {
      output += chunk;
      timer ??= setTimeout(() => ((timer = null), void push(true)), 400);
    };
    const started = Date.now();
    const proc =
      action === 'test'
        ? testConnection(provider, s, onOutput)
        : action === 'login' || action === 'login_device'
          ? login(provider, s, onOutput, action === 'login_device')
          : logout(provider, onOutput);
    if (typeof proc === 'string') {
      output = proc;
      await push(false);
      return;
    }
    this.active.set(provider, proc);
    await push(true);
    this.log(`${provider}: ${action}…`);
    const code = await proc.done;
    if (timer) clearTimeout(timer);
    this.active.delete(provider);
    const status: Partial<ProviderStatus> = { activity: { action, running: false, output: (output.trim() || `exit ${code}`).slice(-8000), at } };
    if (action === 'test') {
      const ok = code === 0 && /\bOK\b/.test(output);
      status.test = { ok, at, ms: Date.now() - started, output: output.trim().slice(-2000) };
    }
    await this.postStatus({ [provider]: status });
    this.log(`${provider}: ${action} exited ${code}`);
    await this.reportStatus().catch(() => {});
  }

  // ----------------------------------------------------------------- merge

  private async merge(projectId: string, taskId: string, branch: string) {
    const p = await this.project(projectId);
    if (p.kind === 'production') return; // production tasks are accepted by the hub without git
    const state = await this.api('GET', `/api/runner/projects/${projectId}`);
    const task = state.tasks.find((t: any) => t.id === taskId);
    const g = (await this.settings()).git;
    setAuthor(g.authorName, g.authorEmail);
    const repo = await this.repoFor(p, g);
    // Make sure nothing is left uncommitted in the executor worktree.
    const agent = branch.replace(/^hub\//, '');
    await autoCommit(this.worktreePath(p, agent), 'WIP: auto-commit by agent-hub before merge').catch(() => false);
    const { ok, info } = await this.withRepoLock(projectId, async () => {
      const notes: string[] = [];
      if (p.repoUrl) {
        const pulled = await pullBase(repo, p.baseBranch, g);
        if (!pulled.ok) notes.push(`⚠ origin: ${pulled.out}`);
      }
      const r = await mergeIntoBase(repo, p.baseBranch, branch, `Merge ${branch}: ${task?.title ?? taskId} (${taskId})`);
      notes.unshift(r.out);
      if (r.ok && p.repoUrl && p.autoPush) {
        const pushed = await pushBase(repo, p.baseBranch, g);
        notes.push(`${pushed.ok ? '⬆' : '❌'} ${pushed.out}`);
      }
      return { ok: r.ok, info: notes.join('\n') };
    });
    this.log(`merge ${branch} → ${p.baseBranch}: ${ok ? 'ok' : 'failed'}`);
    await this.api('POST', '/api/runner/merge-result', { projectId, taskId, ok, info });
  }
}

/** Total size of a directory tree (bytes); symlinks are not followed. */
async function dirSize(root: string): Promise<number> {
  const { readdir, lstat } = await import('node:fs/promises');
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) total += (await lstat(p).catch(() => null))?.size ?? 0;
    }
  }
  return total;
}
