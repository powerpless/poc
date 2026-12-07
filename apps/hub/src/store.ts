import { ArtifactRegistry } from './artifacts.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ELEVENLABS_SETTINGS,
  dirsOverlap,
  normalizeProjectRelPath,
  type ProjectKind,
  type ArtifactRef,
  type AgentSettingsPatch,
  DEFAULT_GIT_SETTINGS,
  DEFAULT_PROVIDER_SETTINGS,
  type ElevenLabsSettings,
  type GitSettings,
  type Media,
  HUMAN,
  SYSTEM,
  type ProviderAction,
  type ProviderSettings,
  type ProviderStatus,
  type RunnerStatus,
  type Settings,
  agentBranch,
  type Agent,
  type AgentWithToken,
  type Approval,
  type ApprovalKind,
  type Autonomy,
  type HubEvent,
  type Message,
  type Project,
  type ProjectState,
  type Provider,
  type Role,
  type Run,
  type Task,
  type TaskStatus,
} from '@agent-hub/shared';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const shortId = (p: string) => `${p}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const LOG_CAP = 60_000;
const parseRefs = (v: unknown): ArtifactRef[] => {
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
};
/** Deliverables with their bound artifact versions, for approval details. */
const fmtDeliverables = (t: Task) =>
  t.deliverables
    .map((d) => {
      const r = t.artifactVersions.find((x) => x.path === d);
      return r ? `- ${d} — artifact ${r.artifactId} v${r.version} (sha256 ${r.sha256?.slice(0, 12)}…)` : `- ${d}`;
    })
    .join('\n') || '(none)';
const parseList = (v: unknown): string[] => {
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};
const PROVIDERS: Provider[] = ['codex', 'claude'];

export class HubError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  goal: r.goal,
  kind: r.kind ?? 'development',
  repoPath: r.repo_path,
  repoUrl: r.repo_url ?? '',
  autoPush: !!r.auto_push,
  baseBranch: r.base_branch,
  autonomy: r.autonomy,
  status: r.status,
  maxRuns: r.max_runs,
  runCount: r.run_count,
  maxIterations: r.max_iterations,
  createdAt: r.created_at,
});
const toAgent = (r: Row): Agent => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  displayName: r.display_name ?? '',
  provider: r.provider,
  role: r.role,
  defaultRole: r.default_role ?? r.role,
  model: r.model,
  responsibilities: r.responsibilities ?? null,
  instructions: r.instructions ?? '',
  state: r.state,
  lastRunAt: r.last_run_at,
});
const toTask = (r: Row): Task => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  description: r.description,
  status: r.status,
  assignee: r.assignee,
  createdBy: r.created_by,
  iterations: r.iterations,
  reviewNotes: r.review_notes,
  summary: r.summary,
  deliverables: parseList(r.deliverables),
  artifactVersions: parseRefs(r.artifact_versions),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toMessage = (r: Row): Message => ({
  id: r.id,
  projectId: r.project_id,
  from: r.sender,
  to: r.recipient,
  body: r.body,
  taskId: r.task_id,
  mediaId: r.media_id ?? null,
  createdAt: r.created_at,
});
const toMedia = (r: Row): Media => ({
  id: r.id,
  projectId: r.project_id,
  agent: r.agent,
  kind: r.kind,
  path: r.path,
  prompt: r.prompt,
  voice: r.voice,
  mime: r.mime,
  bytes: r.bytes,
  chars: r.chars,
  createdAt: r.created_at,
});
const toApproval = (r: Row): Approval => ({
  id: r.id,
  projectId: r.project_id,
  kind: r.kind,
  requestedBy: r.requested_by,
  taskId: r.task_id,
  title: r.title,
  details: r.details,
  status: r.status,
  response: r.response,
  artifactVersions: parseRefs(r.artifact_versions),
  createdAt: r.created_at,
});
const toRun = (r: Row): Run => ({
  id: r.id,
  projectId: r.project_id,
  agent: r.agent,
  reason: r.reason,
  status: r.status,
  log: r.log,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export interface CreateProjectInput {
  name: string;
  goal?: string;
  repoPath?: string;
  kind?: ProjectKind;
  repoUrl?: string;
  autoPush?: boolean;
  baseBranch?: string;
  autonomy?: Autonomy;
  maxRuns?: number;
  maxIterations?: number;
  architect?: { provider: Provider; name?: string; model?: string | null };
  executor?: { provider: Provider; name?: string; model?: string | null };
}

export class Store {
  private listeners = new Set<(e: HubEvent) => void>();

  /** Artifact registry (production projects). */
  readonly artifacts: ArtifactRegistry;

  constructor(private db: DatabaseSync) {
    this.artifacts = new ArtifactRegistry(db, (e) => this.emit(e));
  }

  on(fn: (e: HubEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: HubEvent) {
    for (const fn of this.listeners) fn(e);
  }

  // ---------------------------------------------------------------- projects

  listProjects(): Project[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all().map(toProject);
  }

  getProject(id: string): Project {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!r) throw new HubError('project not found', 404);
    return toProject(r);
  }

  createProject(input: CreateProjectInput): ProjectState {
    if (input.kind === 'production' && input.repoUrl) throw new HubError('production-проект не клонируется из git: укажите рабочую папку');
    if (input.repoPath) this.assertDirIsolated(input.repoPath, null);
    const id = shortId('p');
    this.db
      .prepare(
        `INSERT INTO projects (id, name, goal, kind, repo_path, repo_url, auto_push, base_branch, autonomy, status, max_runs, max_iterations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'paused', ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.goal ?? '',
        input.kind ?? 'development',
        input.repoPath ?? '',
        input.repoUrl ?? '',
        input.autoPush ? 1 : 0,
        input.baseBranch ?? 'main',
        input.autonomy ?? 'review',
        input.maxRuns ?? 60,
        input.maxIterations ?? 3,
        now(),
      );
    const architect = input.architect ?? { provider: 'codex' };
    const executor = input.executor ?? { provider: 'claude' };
    this.addAgent(id, architect.name ?? defaultName(architect.provider), architect.provider, 'architect', architect.model ?? null);
    this.addAgent(id, executor.name ?? defaultName(executor.provider), executor.provider, 'executor', executor.model ?? null);
    this.postMessage(id, SYSTEM, null, `Project created. Goal:\n${input.goal ?? '(not set)'}`);
    // Ask the runner to clone / create the repo right away so problems surface before the first run.
    this.emit({ type: 'project.prepare', projectId: id });
    return this.getState(id);
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, 'name' | 'goal' | 'repoPath' | 'repoUrl' | 'autoPush' | 'baseBranch' | 'autonomy' | 'status' | 'maxRuns' | 'maxIterations'>>,
  ): Project {
    const before = this.getProject(id);
    if (patch.repoPath) this.assertDirIsolated(patch.repoPath, id);
    const cols: Record<string, string> = {
      name: 'name',
      goal: 'goal',
      repoPath: 'repo_path',
      repoUrl: 'repo_url',
      autoPush: 'auto_push',
      baseBranch: 'base_branch',
      autonomy: 'autonomy',
      status: 'status',
      maxRuns: 'max_runs',
      maxIterations: 'max_iterations',
    };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !cols[k]) continue;
      this.db.prepare(`UPDATE projects SET ${cols[k]} = ? WHERE id = ?`).run(typeof v === 'boolean' ? Number(v) : (v as any), id);
    }
    // Resuming after hitting the run cap resets the counter.
    if (patch.status === 'running' && before.runCount >= before.maxRuns) {
      this.db.prepare('UPDATE projects SET run_count = 0 WHERE id = ?').run(id);
    }
    const project = this.getProject(id);
    this.emit({ type: 'project.updated', projectId: id, project });
    if (before.status !== 'running' && project.status === 'running') this.kick(id);
    return project;
  }

  syncProject(id: string, push: boolean) {
    const p = this.getProject(id);
    if (!p.repoUrl && push) throw new HubError('у проекта нет удалённого репозитория');
    if (!this.runnerStatus.online) throw new HubError('runner не подключён', 409);
    this.emit({ type: 'project.sync', projectId: id, push });
  }

  /**
   * Project directories must not overlap: no project may use the same directory as another, or one
   * nested inside another's, so agents of one project cannot reach another project's materials.
   */
  assertDirIsolated(dir: string, selfId: string | null) {
    for (const other of this.listProjects()) {
      if (other.id === selfId || !other.repoPath) continue;
      if (dirsOverlap(dir, other.repoPath)) {
        throw new HubError(`папка пересекается с папкой проекта «${other.name}» (${other.repoPath}) — у каждого проекта должна быть своя отдельная папка`, 409);
      }
    }
  }

  deleteProject(id: string) {
    this.getProject(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    this.emit({ type: 'project.deleted', projectId: id });
  }

  /** On (re)start wake whoever has something to do. */
  private kick(projectId: string) {
    const agents = this.listAgents(projectId);
    const tasks = this.listTasks(projectId);
    for (const a of agents) {
      if (a.role === 'architect') {
        const hasWork = tasks.some((t) => t.status === 'review') || !tasks.length || tasks.every((t) => ['done', 'cancelled'].includes(t.status));
        if (hasWork) this.wake(projectId, a.name, tasks.length ? 'project resumed: review pending work / plan next steps' : 'project started: plan the work');
      } else if (tasks.some((t) => t.assignee === a.name && ['todo', 'in_progress'].includes(t.status))) {
        this.wake(projectId, a.name, 'project resumed: continue assigned tasks');
      }
      if (this.unreadCount(a) > 0) this.wake(projectId, a.name, 'unread messages');
    }
  }

  getState(id: string): ProjectState {
    return {
      project: this.getProject(id),
      agents: this.listAgents(id),
      tasks: this.listTasks(id),
      messages: this.listMessages(id, 500),
      approvals: this.db.prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY created_at DESC LIMIT 100').all(id).map(toApproval),
      runs: this.db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 30').all(id).map(toRun),
      media: this.listMedia(id),
      artifacts: this.artifacts.list(id),
    };
  }

  // ------------------------------------------------------------------ agents

  private addAgent(projectId: string, name: string, provider: Provider, role: Role, model: string | null) {
    this.db
      .prepare('INSERT INTO agents (id, project_id, name, provider, role, default_role, model, token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(shortId('a'), projectId, name, provider, role, role, model, `ah_${randomBytes(24).toString('hex')}`);
  }

  /**
   * Update an agent's editable settings. The address (`name`), provider, token and git branch never change.
   * Role changes swap roles with the other agent so the team always has one architect and one executor;
   * that is only allowed while no task is open, because open work is tied to the current executor's branch.
   */
  updateAgentSettings(projectId: string, name: string, patch: AgentSettingsPatch): Agent {
    const agent = this.getAgent(projectId, name);
    this.db.exec('BEGIN');
    try {
      if (patch.role && patch.role !== agent.role) this.swapRoles(projectId, agent, patch.role);
      const cols: [string, unknown][] = [];
      if (patch.displayName !== undefined) cols.push(['display_name', patch.displayName.trim() === agent.name ? '' : patch.displayName.trim()]);
      if (patch.responsibilities !== undefined) cols.push(['responsibilities', patch.responsibilities]);
      if (patch.instructions !== undefined) cols.push(['instructions', patch.instructions]);
      if (patch.model !== undefined) cols.push(['model', patch.model?.trim() || null]);
      for (const [col, v] of cols) this.db.prepare(`UPDATE agents SET ${col} = ? WHERE id = ?`).run(v as any, agent.id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    for (const a of this.listAgents(projectId)) this.emit({ type: 'agent.updated', projectId, agent: a });
    return this.getAgent(projectId, name);
  }

  /** Restore name, role, responsibilities, instructions and model to their defaults. */
  resetAgentSettings(projectId: string, name: string): Agent {
    const agent = this.getAgent(projectId, name);
    return this.updateAgentSettings(projectId, name, {
      displayName: '',
      role: agent.defaultRole,
      responsibilities: null,
      instructions: '',
      model: null,
    });
  }

  private swapRoles(projectId: string, agent: Agent, role: Role) {
    const open = this.listTasks(projectId).filter((t) => !['done', 'cancelled'].includes(t.status));
    if (open.length) {
      throw new HubError(`Сменить роль можно только без открытых задач (сейчас открыто: ${open.length}). Завершите или отмените их.`, 409);
    }
    const other = this.listAgents(projectId).find((a) => a.name !== agent.name && a.role === role);
    this.db.prepare('UPDATE agents SET role = ? WHERE id = ?').run(role, agent.id);
    if (other) this.db.prepare('UPDATE agents SET role = ? WHERE id = ?').run(agent.role, other.id);
  }

  listAgents(projectId: string): Agent[] {
    return this.db.prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY role').all(projectId).map(toAgent);
  }

  listAgentsWithTokens(projectId: string): AgentWithToken[] {
    return this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY role')
      .all(projectId)
      .map((r) => ({ ...toAgent(r), token: r.token as string }));
  }

  getAgent(projectId: string, name: string): Agent {
    const r = this.db.prepare('SELECT * FROM agents WHERE project_id = ? AND name = ?').get(projectId, name);
    if (!r) throw new HubError(`agent "${name}" not found`, 404);
    return toAgent(r);
  }

  agentByToken(token: string): Agent | null {
    const r = this.db.prepare('SELECT * FROM agents WHERE token = ?').get(token);
    return r ? toAgent(r) : null;
  }

  setAgentState(projectId: string, name: string, state: Agent['state']) {
    this.db
      .prepare(`UPDATE agents SET state = ?, last_run_at = CASE WHEN ? = 'running' THEN ? ELSE last_run_at END WHERE project_id = ? AND name = ?`)
      .run(state, state, now(), projectId, name);
    this.emit({ type: 'agent.updated', projectId, agent: this.getAgent(projectId, name) });
  }

  private architectOf(projectId: string): Agent {
    const a = this.listAgents(projectId).find((x) => x.role === 'architect');
    if (!a) throw new HubError('project has no architect');
    return a;
  }
  private executorOf(projectId: string): Agent {
    const a = this.listAgents(projectId).find((x) => x.role === 'executor');
    if (!a) throw new HubError('project has no executor');
    return a;
  }

  /** Ask runners to start a turn for an agent. No-op while the project is paused. */
  wake(projectId: string, agentName: string, reason: string) {
    const p = this.getProject(projectId);
    if (p.status !== 'running') return;
    if (agentName === HUMAN || agentName === SYSTEM) return;
    const agent = this.getAgent(projectId, agentName);
    if (agent.state === 'idle' || agent.state === 'error') this.setAgentState(projectId, agentName, 'queued');
    this.emit({ type: 'agent.wake', projectId, agent: agentName, reason });
  }

  // ---------------------------------------------------------------- messages

  listMessages(projectId: string, limit = 200): Message[] {
    return this.db
      .prepare('SELECT * FROM (SELECT * FROM messages WHERE project_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
      .all(projectId, limit)
      .map(toMessage);
  }

  postMessage(
    projectId: string,
    from: string,
    to: string | null,
    body: string,
    taskId: string | null = null,
    wake = true,
    mediaId: string | null = null,
  ): Message {
    if (to && to !== HUMAN) this.getAgent(projectId, to); // validate recipient
    const r = this.db
      .prepare('INSERT INTO messages (project_id, sender, recipient, body, task_id, media_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *')
      .get(projectId, from, to, body, taskId, mediaId, now())!;
    const message = toMessage(r);
    this.emit({ type: 'message.created', projectId, message });
    if (wake && from !== SYSTEM) {
      const targets = to ? [to] : this.listAgents(projectId).map((a) => a.name).filter((n) => n !== from);
      for (const t of targets) this.wake(projectId, t, `new message from ${from}`);
    }
    return message;
  }

  deleteMessage(projectId: string, id: number) {
    const r = this.db.prepare('DELETE FROM messages WHERE project_id = ? AND id = ?').run(projectId, id);
    if (!r.changes) throw new HubError('message not found', 404);
    this.emit({ type: 'messages.deleted', projectId, ids: [id] });
  }

  /** Inbox cursors are message ids, which keep increasing, so they stay valid after a clear. */
  clearMessages(projectId: string) {
    this.getProject(projectId);
    this.db.prepare('DELETE FROM messages WHERE project_id = ?').run(projectId);
    this.emit({ type: 'messages.deleted', projectId, ids: null });
  }

  private unreadCount(agent: Agent): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m JOIN agents a ON a.id = ?
         WHERE m.project_id = a.project_id AND m.id > a.inbox_cursor
           AND m.sender != a.name AND (m.recipient = a.name OR m.recipient IS NULL) AND m.sender != 'system'`,
      )
      .get(agent.id)!;
    return Number(r.n);
  }

  readInbox(agent: Agent): Message[] {
    const cursor = Number(this.db.prepare('SELECT inbox_cursor FROM agents WHERE id = ?').get(agent.id)!.inbox_cursor);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE project_id = ? AND id > ? AND sender != ?
           AND (recipient = ? OR recipient IS NULL) ORDER BY id ASC LIMIT 100`,
      )
      .all(agent.projectId, cursor, agent.name, agent.name)
      .map(toMessage);
    if (rows.length) this.db.prepare('UPDATE agents SET inbox_cursor = ? WHERE id = ?').run(rows.at(-1)!.id, agent.id);
    return rows;
  }

  // ------------------------------------------------------------------- tasks

  listTasks(projectId: string): Task[] {
    return this.db.prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(toTask);
  }

  getTask(projectId: string, id: string): Task {
    const r = this.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?').get(projectId, id);
    if (!r) throw new HubError(`task ${id} not found`, 404);
    return toTask(r);
  }

  private patchTask(projectId: string, id: string, patch: Partial<Record<'status' | 'assignee' | 'iterations' | 'review_notes' | 'summary' | 'deliverables' | 'artifact_versions', any>>): Task {
    for (const [k, v] of Object.entries(patch)) {
      this.db.prepare(`UPDATE tasks SET ${k} = ?, updated_at = ? WHERE project_id = ? AND id = ?`).run(v, now(), projectId, id);
    }
    const task = this.getTask(projectId, id);
    this.emit({ type: 'task.updated', projectId, task });
    return task;
  }

  createTask(projectId: string, by: string, title: string, description: string, assignee?: string): Task {
    const p = this.getProject(projectId);
    const to = assignee ?? this.executorOf(projectId).name;
    this.getAgent(projectId, to);
    const status: TaskStatus = p.autonomy === 'manual' ? 'proposed' : 'todo';
    const id = shortId('t');
    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, description, status, assignee, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, title, description, status, to, by, now(), now());
    const task = this.getTask(projectId, id);
    this.emit({ type: 'task.updated', projectId, task });
    if (status === 'proposed') {
      this.createApproval(projectId, 'task', by, id, `New task: ${title}`, description);
    } else {
      this.wake(projectId, to, `task assigned: ${title}`);
    }
    return task;
  }

  claimTask(projectId: string, agent: string, id: string): Task {
    const t = this.getTask(projectId, id);
    if (t.status !== 'todo' && t.status !== 'in_progress') throw new HubError(`task is ${t.status}, cannot claim`);
    return this.patchTask(projectId, id, { status: 'in_progress', assignee: agent });
  }

  /** `versions`: artifact versions the runner registered for the submitted files (production). */
  submitForReview(projectId: string, agent: string, id: string, summary: string, files: string[] = [], versions: ArtifactRef[] = []): Task {
    const p = this.getProject(projectId);
    const t = this.getTask(projectId, id);
    if (t.assignee !== agent) throw new HubError('only the assignee can submit this task');
    if (!['todo', 'in_progress'].includes(t.status)) throw new HubError(`task is ${t.status}`);
    const deliverables: string[] = [];
    for (const f of files) {
      const n = normalizeProjectRelPath(f);
      if (!n) throw new HubError(`invalid file path "${f}": use paths relative to the project directory, without ".."`);
      if (!deliverables.includes(n)) deliverables.push(n);
    }
    if (p.kind === 'production' && !deliverables.length) {
      throw new HubError('production project: pass "files" — the files you created or changed, relative to the working directory');
    }
    const task = this.patchTask(projectId, id, {
      status: 'review',
      summary,
      deliverables: JSON.stringify(deliverables),
      artifact_versions: JSON.stringify(versions),
    });
    const reviewer = t.createdBy !== HUMAN ? t.createdBy : this.architectOf(projectId).name;
    const where = p.kind === 'production' ? `Files:\n${deliverables.map((d) => `- ${d}`).join('\n')}` : `Branch: ${agentBranch(agent)}${deliverables.length ? `\nFiles:\n${deliverables.map((d) => `- ${d}`).join('\n')}` : ''}`;
    this.postMessage(projectId, agent, reviewer, `Task "${t.title}" (${id}) is ready for review.\n${where}\n\n${summary}`, id);
    return task;
  }

  reviewTask(projectId: string, reviewer: string, id: string, decision: 'approve' | 'reject', notes: string): Task {
    const p = this.getProject(projectId);
    const t = this.getTask(projectId, id);
    if (t.status !== 'review') throw new HubError(`task is ${t.status}, not in review`);
    if (decision === 'approve') {
      const task = this.patchTask(projectId, id, { status: 'merge_pending', review_notes: notes });
      const needsHuman = p.autonomy === 'manual' || p.autonomy === 'review';
      if (p.kind === 'production') {
        // No git merge: the reviewed result is accepted as is (by the human in manual/review modes).
        if (needsHuman) {
          this.createApproval(
            projectId,
            'merge',
            reviewer,
            id,
            `Accept result of "${t.title}"`,
            `Reviewer notes:\n${notes}\n\nFiles:\n${fmtDeliverables(t)}\n\nExecutor summary:\n${t.summary}`,
            t.artifactVersions,
          );
          return task;
        }
        return this.acceptTask(projectId, id, false);
      }
      if (needsHuman) {
        this.createApproval(projectId, 'merge', reviewer, id, `Merge "${t.title}" into ${p.baseBranch}`, `Reviewer notes:\n${notes}\n\nExecutor summary:\n${t.summary}`);
      } else {
        this.requestMerge(projectId, task);
      }
      return task;
    }
    const iterations = t.iterations + 1;
    if (iterations >= p.maxIterations) {
      const task = this.patchTask(projectId, id, { status: 'todo', iterations, review_notes: notes });
      this.createApproval(
        projectId,
        'escalation',
        SYSTEM,
        id,
        `Task "${t.title}" rejected ${iterations}x — continue?`,
        `Latest review notes from ${reviewer}:\n${notes}\n\nApprove = give the executor another round, reject = cancel the task.`,
      );
      return task;
    }
    const task = this.patchTask(projectId, id, { status: 'todo', iterations, review_notes: notes });
    this.postMessage(projectId, reviewer, t.assignee, `Changes requested on "${t.title}" (${id}):\n${notes}`, id);
    return task;
  }

  /**
   * Production projects: finish an approved task without any git step.
   * `wakeArchitect` is false when the architect accepted it itself during its own turn (auto/bypass) —
   * it already knows and continues planning in that turn; waking it again only duplicated its report.
   * It is true when the human accepted the result, which the architect has not seen yet.
   */
  private acceptTask(projectId: string, taskId: string, wakeArchitect: boolean): Task {
    const t = this.getTask(projectId, taskId);
    const task = this.patchTask(projectId, taskId, { status: 'done' });
    this.postMessage(projectId, SYSTEM, null, `Task "${t.title}" accepted.${t.deliverables.length ? `\nFiles: ${t.deliverables.join(', ')}` : ''}`, taskId, false);
    if (wakeArchitect) this.wake(projectId, this.architectOf(projectId).name, `task accepted: ${t.title} — plan next step`);
    return task;
  }

  private requestMerge(projectId: string, task: Task) {
    this.emit({ type: 'task.merge', projectId, taskId: task.id, branch: agentBranch(task.assignee ?? 'unknown') });
  }

  /** Called by the runner after attempting a merge. */
  mergeResult(projectId: string, taskId: string, ok: boolean, info: string) {
    const t = this.getTask(projectId, taskId);
    if (ok) {
      this.patchTask(projectId, taskId, { status: 'done' });
      this.postMessage(projectId, SYSTEM, null, `Task "${t.title}" merged.\n${info}`, taskId, false);
      this.wake(projectId, this.architectOf(projectId).name, `task merged: ${t.title} — plan next step`);
    } else {
      this.patchTask(projectId, taskId, { status: 'todo' });
      this.postMessage(projectId, SYSTEM, t.assignee, `Merge of "${t.title}" failed — resolve conflicts with ${this.getProject(projectId).baseBranch} on your branch and resubmit.\n${info}`, taskId);
    }
  }

  cancelTask(projectId: string, id: string): Task {
    return this.patchTask(projectId, id, { status: 'cancelled' });
  }

  // --------------------------------------------------------------- approvals

  createApproval(
    projectId: string,
    kind: ApprovalKind,
    requestedBy: string,
    taskId: string | null,
    title: string,
    details: string,
    artifactVersions: ArtifactRef[] = [],
  ): Approval {
    const id = shortId('ap');
    this.db
      .prepare(
        `INSERT INTO approvals (id, project_id, kind, requested_by, task_id, title, details, status, artifact_versions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, projectId, kind, requestedBy, taskId, title, details, JSON.stringify(artifactVersions), now());
    const approval = this.getApproval(id);
    this.emit({ type: 'approval.updated', projectId, approval });
    return approval;
  }

  getApproval(id: string): Approval {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    if (!r) throw new HubError('approval not found', 404);
    return toApproval(r);
  }

  resolveApproval(id: string, decision: 'approved' | 'rejected', response = ''): Approval {
    const a = this.getApproval(id);
    if (a.status !== 'pending') throw new HubError('approval already resolved');
    this.db.prepare('UPDATE approvals SET status = ?, response = ? WHERE id = ?').run(decision, response, id);
    const approval = this.getApproval(id);
    this.emit({ type: 'approval.updated', projectId: a.projectId, approval });
    const pid = a.projectId;
    const ok = decision === 'approved';
    const task = a.taskId ? this.getTask(pid, a.taskId) : null;

    switch (a.kind) {
      case 'task':
        if (!task) break;
        if (ok) {
          this.patchTask(pid, task.id, { status: 'todo' });
          this.wake(pid, task.assignee!, `task approved: ${task.title}`);
        } else {
          this.patchTask(pid, task.id, { status: 'cancelled' });
          this.postMessage(pid, HUMAN, a.requestedBy, `I rejected task "${task.title}".${response ? `\n${response}` : ''}`, task.id);
        }
        break;
      case 'merge':
        if (!task) break;
        if (ok) {
          if (this.getProject(pid).kind === 'production') this.acceptTask(pid, task.id, true);
          else this.requestMerge(pid, task);
        } else {
          const what = this.getProject(pid).kind === 'production' ? 'The result' : 'Merge';
          this.patchTask(pid, task.id, { status: 'todo', review_notes: response });
          this.postMessage(pid, HUMAN, task.assignee, `${what} of "${task.title}" was declined.${response ? `\n${response}` : ''}`, task.id);
        }
        break;
      case 'escalation':
        if (!task) break;
        if (ok) {
          this.patchTask(pid, task.id, { iterations: 0 });
          this.postMessage(pid, HUMAN, task.assignee, `Another round on "${task.title}". Review notes:\n${task.reviewNotes}${response ? `\n\nFrom me: ${response}` : ''}`, task.id);
        } else {
          this.patchTask(pid, task.id, { status: 'cancelled' });
          this.postMessage(pid, HUMAN, this.architectOf(pid).name, `Cancelled "${task.title}" after repeated rejections.${response ? `\n${response}` : ''}`, task.id);
        }
        break;
      case 'question':
        this.postMessage(pid, HUMAN, a.requestedBy, `Answer to "${a.title}":\n${response || (ok ? 'yes' : 'no')}`, a.taskId);
        break;
    }
    return approval;
  }

  // ---------------------------------------------------------------- settings

  /** Full settings including secrets — for runners only. */
  getSettingsRaw(): Settings {
    const providers = {} as Settings['providers'];
    for (const p of PROVIDERS) {
      const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(`provider.${p}`);
      providers[p] = { ...DEFAULT_PROVIDER_SETTINGS, ...(r ? JSON.parse(String(r.value)) : {}) };
    }
    const g = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('git');
    const el = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('elevenlabs');
    return {
      providers,
      git: { ...DEFAULT_GIT_SETTINGS, ...(g ? JSON.parse(String(g.value)) : {}) },
      elevenlabs: { ...DEFAULT_ELEVENLABS_SETTINGS, ...(el ? JSON.parse(String(el.value)) : {}) },
    };
  }

  updateElevenLabsSettings(patch: Partial<ElevenLabsSettings>): Settings {
    const next: ElevenLabsSettings = { ...this.getSettingsRaw().elevenlabs };
    for (const k of ['enabled', 'baseUrl', 'voiceId', 'voiceName', 'modelId', 'outputFormat', 'maxCharsPerRequest'] as const) {
      if (patch[k] !== undefined) (next as any)[k] = patch[k];
    }
    if (patch.apiKey === '') delete next.apiKey;
    else if (patch.apiKey !== undefined) next.apiKey = patch.apiKey;
    delete next.hasApiKey;
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('elevenlabs', JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
  }

  // ------------------------------------------------------------------- media

  listMedia(projectId: string): Media[] {
    return this.db.prepare('SELECT * FROM media WHERE project_id = ? ORDER BY created_at DESC LIMIT 200').all(projectId).map(toMedia);
  }

  /** Returns the media row plus the on-disk file name (relative to the media dir). */
  getMediaFile(id: string): { media: Media; file: string } {
    const r = this.db.prepare('SELECT * FROM media WHERE id = ?').get(id);
    if (!r) throw new HubError('media not found', 404);
    return { media: toMedia(r), file: String(r.file) };
  }

  newMediaId() {
    return shortId('m');
  }

  /** Register an already-written media file and announce it in the chat. */
  addMedia(id: string, m: Omit<Media, 'id' | 'createdAt'>, fileName: string, note: string): Media {
    this.getProject(m.projectId);
    this.db
      .prepare(
        `INSERT INTO media (id, project_id, agent, kind, path, prompt, voice, mime, bytes, chars, file, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.projectId, m.agent, m.kind, m.path, m.prompt, m.voice, m.mime, m.bytes, m.chars, fileName, now());
    const media = toMedia(this.db.prepare('SELECT * FROM media WHERE id = ?').get(id)!);
    this.emit({ type: 'media.created', projectId: m.projectId, media });
    // Show it in the chat with a player; no wake-up — it is informational.
    this.postMessage(m.projectId, m.agent, HUMAN, note, null, false, id);
    return media;
  }

  deleteMedia(id: string): string {
    const { media, file } = this.getMediaFile(id);
    this.db.prepare('DELETE FROM media WHERE id = ?').run(id);
    this.db.prepare('UPDATE messages SET media_id = NULL WHERE media_id = ?').run(id);
    this.emit({ type: 'messages.deleted', projectId: media.projectId, ids: [] });
    return file;
  }

  /** Settings safe to show in the UI: secrets replaced by has* flags. */
  getSettings(): Settings {
    const raw = this.getSettingsRaw();
    const providers = {} as Settings['providers'];
    for (const p of PROVIDERS) {
      const { apiKey, oauthToken, ...rest } = raw.providers[p];
      providers[p] = { ...rest, hasApiKey: !!apiKey, hasOauthToken: !!oauthToken };
    }
    const { token, ...git } = raw.git;
    const { apiKey: elKey, ...elevenlabs } = raw.elevenlabs;
    return { providers, git: { ...git, hasToken: !!token }, elevenlabs: { ...elevenlabs, hasApiKey: !!elKey } };
  }

  /** Secrets: undefined = keep, '' = clear, value = replace. */
  updateProviderSettings(provider: Provider, patch: Partial<ProviderSettings>): Settings {
    const current = this.getSettingsRaw().providers[provider];
    const next: ProviderSettings = { ...current };
    for (const k of ['enabled', 'authMode', 'baseUrl', 'model', 'effort', 'profile'] as const) {
      if (patch[k] !== undefined) (next as any)[k] = patch[k];
    }
    for (const k of ['apiKey', 'oauthToken'] as const) {
      if (patch[k] === '') delete next[k];
      else if (patch[k] !== undefined) next[k] = patch[k];
    }
    delete next.hasApiKey;
    delete next.hasOauthToken;
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`provider.${provider}`, JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
  }

  updateGitSettings(patch: Partial<GitSettings>): Settings {
    const next: GitSettings = { ...this.getSettingsRaw().git };
    for (const k of ['username', 'authorName', 'authorEmail'] as const) if (patch[k] !== undefined) next[k] = patch[k]!;
    if (patch.token === '') delete next.token;
    else if (patch.token !== undefined) next.token = patch.token;
    delete next.hasToken;
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('git', JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
  }

  // ------------------------------------------------------------ runner status

  private runnerStatus: RunnerStatus = { online: false, host: '', platform: '', lastSeen: '', providers: {} };

  getRunnerStatus(): RunnerStatus {
    return this.runnerStatus;
  }

  setRunnerStatus(patch: Partial<RunnerStatus>) {
    const providers = { ...this.runnerStatus.providers };
    for (const [k, v] of Object.entries(patch.providers ?? {})) providers[k as Provider] = { ...providers[k as Provider], ...v } as ProviderStatus;
    this.runnerStatus = { ...this.runnerStatus, ...patch, providers, lastSeen: now() };
    this.emit({ type: 'runner.status', status: this.runnerStatus });
  }

  runnerCommand(provider: Provider, action: ProviderAction) {
    if (!this.runnerStatus.online) throw new HubError('runner не подключён', 409);
    this.emit({ type: 'runner.command', provider, action });
  }

  // -------------------------------------------------------------------- runs

  startRun(projectId: string, agent: string, reason: string): Run | null {
    const p = this.getProject(projectId);
    if (p.status !== 'running') return null;
    if (p.runCount >= p.maxRuns) {
      this.updateProject(projectId, { status: 'paused' });
      this.postMessage(projectId, SYSTEM, HUMAN, `Run limit (${p.maxRuns}) reached — project paused. Resume to continue.`, null, false);
      return null;
    }
    this.db.prepare('UPDATE projects SET run_count = run_count + 1 WHERE id = ?').run(projectId);
    this.emit({ type: 'project.updated', projectId, project: this.getProject(projectId) });
    const id = shortId('r');
    this.db
      .prepare(`INSERT INTO runs (id, project_id, agent, reason, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)`)
      .run(id, projectId, agent, reason, now());
    this.setAgentState(projectId, agent, 'running');
    const run = this.getRun(id);
    this.emit({ type: 'run.updated', projectId, run });
    return run;
  }

  getRun(id: string): Run {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    if (!r) throw new HubError('run not found', 404);
    return toRun(r);
  }

  appendRunLog(id: string, chunk: string) {
    const run = this.getRun(id);
    let log = run.log + chunk;
    if (log.length > LOG_CAP) log = '…' + log.slice(-LOG_CAP);
    this.db.prepare('UPDATE runs SET log = ? WHERE id = ?').run(log, id);
    this.emit({ type: 'run.updated', projectId: run.projectId, run: { ...run, log } });
  }

  finishRun(id: string, status: 'ok' | 'error', requeue: boolean) {
    const run = this.getRun(id);
    this.db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(status, now(), id);
    this.emit({ type: 'run.updated', projectId: run.projectId, run: this.getRun(id) });
    this.setAgentState(run.projectId, run.agent, status === 'error' ? 'error' : requeue ? 'queued' : 'idle');
  }
}

function defaultName(p: Provider) {
  return p === 'codex' ? 'gpt' : 'claude';
}
