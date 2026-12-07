import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { agentBranch, type AgentWithToken, type HubEvent, type Project, type Provider, type ProviderAction, type ProviderStatus, type Run, type Settings } from '@agent-hub/shared';
import { buildEnv, checkStatus, login, logout, testConnection, type Streamed } from './providers.ts';
import { buildInvocation } from './agents.ts';
import { autoCommit, checkRepo, ensureWorktree, initRepo, mergeIntoBase, syncWithBase } from './git.ts';

export interface RunnerOptions {
  hubUrl: string;
  token: string;
  workspace: string;
  /** URL the CLIs use to reach the MCP endpoint (defaults to hubUrl). */
  mcpUrl?: string;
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
    this.ws?.close();
  }

  private connect() {
    if (this.stopped) return;
    const url = this.opts.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '') + `/ws?role=runner&token=${encodeURIComponent(this.opts.token)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.log(`connected to ${this.opts.hubUrl}`);
      this.resume().catch((e) => this.log(`resume failed: ${e.message}`));
      this.reportStatus().catch((e) => this.log(`status failed: ${e.message}`));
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
      this.log('disconnected, retrying in 3s');
      setTimeout(() => this.connect(), 3000);
    };
    ws.onerror = () => {};
  }

  /** After (re)connecting, pick up agents left queued while no runner was online. */
  private async resume() {
    const projects: Project[] = await this.api('GET', '/api/projects');
    for (const p of projects) {
      this.projects.set(p.id, p);
      if (p.status !== 'running') continue;
      const state = await this.api('GET', `/api/projects/${p.id}`);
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
      case 'agent.wake':
        this.enqueue(e.projectId, e.agent, e.reason);
        break;
      case 'runner.command':
        void this.providerCommand(e.provider, e.action);
        break;
      case 'settings.updated':
        void this.reportStatus().catch(() => {});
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
    const p = (await this.api('GET', `/api/projects/${projectId}`)).project as Project;
    this.projects.set(projectId, p);
    return p;
  }

  /** Ensure the project's main repo exists on this machine. New projects get a fresh repo in the workspace. */
  private async repoFor(p: Project): Promise<string> {
    if (!p.repoPath) {
      const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
      const path = join(this.opts.workspace, 'repos', `${slug}-${p.id}`);
      await initRepo(path, p.baseBranch);
      await this.api('PATCH', `/api/projects/${p.id}`, { repoPath: path });
      p.repoPath = path;
      this.log(`created repo ${path}`);
    }
    await checkRepo(p.repoPath, p.baseBranch);
    return p.repoPath;
  }

  private worktreePath(p: Project, agent: string) {
    return join(this.opts.workspace, 'worktrees', p.id, agent);
  }

  // ----------------------------------------------------------------- turns

  private async turn(projectId: string, agentName: string, reasons: string[], hasMore: () => boolean) {
    const p = await this.project(projectId);
    if (p.status !== 'running') return;
    const team: AgentWithToken[] = await this.api('GET', `/api/runner/projects/${projectId}/agents`);
    const agent = team.find((a) => a.name === agentName);
    if (!agent) return;
    const settings = await this.settings();
    const providerSettings = settings.providers[agent.provider];

    const { run } = await this.api<{ run: Run | null }>('POST', '/api/runner/runs', { projectId, agent: agentName, reason: reasons.join('; ') });
    if (!run) return; // paused or budget exhausted

    const logChunk = (s: string) => this.api('POST', `/api/runner/runs/${run.id}/log`, { chunk: s + '\n' }).catch(() => {});
    let status: 'ok' | 'error' = 'ok';
    try {
      if (!providerSettings.enabled) throw new Error(`Провайдер ${agent.provider} отключён в настройках`);
      const repo = await this.repoFor(p);
      const cwd = this.worktreePath(p, agentName);
      await ensureWorktree(repo, cwd, agentBranch(agentName), p.baseBranch);
      const notes: string[] = [];
      const conflict = await syncWithBase(cwd, p.baseBranch);
      if (conflict) notes.push(conflict);

      const inv = buildInvocation({
        project: p,
        agent,
        team,
        cwd,
        repoGitDir: join(repo, '.git'),
        mcpUrl: (this.opts.mcpUrl ?? this.opts.hubUrl).replace(/\/$/, '') + '/mcp',
        reasons,
        notes,
        settings: providerSettings,
      });
      this.log(`▶ ${agentName}@${p.name}: ${reasons.join('; ')}`);
      await logChunk(`▶ ${inv.command} (${p.autonomy}) in ${cwd}`);
      const code = await this.exec(inv, cwd, logChunk);
      if (code !== 0) status = 'error';
      if (agent.role === 'executor' && (await autoCommit(cwd, 'WIP: auto-commit by agent-hub after turn'))) {
        await logChunk('• runner auto-committed leftover changes');
      }
      this.log(`■ ${agentName}@${p.name} exited ${code}`);
    } catch (e) {
      status = 'error';
      await logChunk(`❌ ${(e as Error).message}`);
      this.log(`${agentName}: ${(e as Error).message}`);
    } finally {
      await this.api('POST', `/api/runner/runs/${run.id}/finish`, { status, requeue: hasMore() }).catch(() => {});
    }
  }

  private exec(inv: ReturnType<typeof buildInvocation>, cwd: string, logChunk: (s: string) => Promise<unknown>): Promise<number> {
    return new Promise((resolveExit) => {
      const child = spawn(inv.command, inv.args, {
        cwd,
        env: buildEnv(inv),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timeout = setTimeout(() => {
        void logChunk('⏱ turn timed out, killing');
        child.kill();
      }, this.opts.turnTimeoutMs ?? 30 * 60_000);

      let buffer: string[] = [];
      const flush = () => {
        if (buffer.length) void logChunk(buffer.join('\n'));
        buffer = [];
      };
      const flusher = setInterval(flush, 1000);

      createInterface({ input: child.stdout }).on('line', (line) => {
        const s = inv.summarize(line);
        if (s) buffer.push(s);
      });
      let stderrTail = '';
      child.stderr.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-4000);
      });
      child.on('error', (err) => {
        buffer.push(`❌ failed to start ${inv.command}: ${err.message}`);
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        clearInterval(flusher);
        if (code !== 0 && stderrTail.trim()) buffer.push(`stderr:\n${stderrTail.trim()}`);
        flush();
        resolveExit(code ?? 1);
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
    const proc = action === 'test' ? testConnection(provider, s, onOutput) : action === 'login' ? login(provider, s, onOutput) : logout(provider, onOutput);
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
    const state = await this.api('GET', `/api/projects/${projectId}`);
    const task = state.tasks.find((t: any) => t.id === taskId);
    const repo = await this.repoFor(p);
    // Make sure nothing is left uncommitted in the executor worktree.
    const agent = branch.replace(/^hub\//, '');
    await autoCommit(this.worktreePath(p, agent), 'WIP: auto-commit by agent-hub before merge').catch(() => false);
    const r = await mergeIntoBase(repo, p.baseBranch, branch, `Merge ${branch}: ${task?.title ?? taskId} (${taskId})`);
    this.log(`merge ${branch} → ${p.baseBranch}: ${r.ok ? 'ok' : 'failed'}`);
    await this.api('POST', '/api/runner/merge-result', { projectId, taskId, ok: r.ok, info: r.out });
  }
}
