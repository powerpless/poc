import { ToolEngine } from './tools.ts';
import { Reliability } from './reliability.ts';
import { WorkflowEngine } from './workflow.ts';
import { KnowledgeBase, tokens as kbTokens } from './knowledge.ts';
import { ArtifactRegistry } from './artifacts.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ELEVENLABS_SETTINGS,
  type RunUsage,
  type ApprovalPolicy,
  AUTOMATIC_DECIDER,
  DEFAULT_TOOL_LIMITS,
  DEFAULT_LIMITS,
  DEFAULT_BACKUP,
  type LimitSettings,
  type BackupSettings,
  dirsOverlap,
  normalizeProjectRelPath,
  type ProjectKind,
  type ArtifactRef,
  type AgentContextBundle,
  type KbCategory,
  type KbScope,
  type KbSource,
  type KbStatus,
  type KbVersion,
  type Review,
  type ReviewComment,
  type ReviewDecision,
  type AgentSettingsPatch,
  DEFAULT_GIT_SETTINGS,
  DEFAULT_PROVIDER_SETTINGS,
  type ElevenLabsSettings,
  type ToolLimits,
  type TurnFailure,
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
/** Input of review_task (MCP) — structured fields; `approve`/`reject`/`notes` kept for compatibility. */
export interface ReviewInput {
  decision: ReviewDecision | 'approve' | 'reject';
  assessment?: string;
  notes?: string;
  score?: number | null;
  comments?: ReviewComment[];
  requiredChanges?: string[];
}

/** Human-readable review for task.reviewNotes and messages to the executor. */
const fmtReviewNotes = (r: Review) =>
  [
    `${r.decision} (iteration ${r.iteration}${r.score != null ? `, score ${r.score}/10` : ''}) by ${r.reviewer}`,
    `Assessment: ${r.assessment}`,
    r.requiredChanges.length ? `Required changes:\n${r.requiredChanges.map((c, i) => `${i + 1}. ${c}`).join('\n')}` : '',
    r.comments.length ? `Comments:\n${r.comments.map((c) => `- ${c.artifactId ? `[${c.artifactId}${c.version ? ` v${c.version}` : ''}] ` : ''}${c.text}`).join('\n')}` : '',
    r.artifactVersions.length ? `Reviewed versions: ${r.artifactVersions.map((x) => `${x.path ?? x.artifactId} v${x.version}`).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

const jaccard = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
};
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
  profileId: r.profile_id ?? null,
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
  maxTechRetries: r.max_tech_retries ?? 3,
  maxTaskMinutes: r.max_task_minutes ?? 0,
  approvalPolicy: r.approval_policy === 'AUTOMATIC' ? 'AUTOMATIC' : 'MANUAL',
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
  maxRuns: r.max_runs ?? null,
  runCount: r.run_count ?? 0,
  failCount: r.fail_count ?? 0,
  pausedReason: r.paused_reason ?? '',
  pauseKind: r.pause_kind ?? '',
  pausedUntil: r.paused_until ?? null,
  retryAt: r.retry_at ?? null,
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
  submissions: r.submissions ?? 0,
  stageId: r.stage_id ?? null,
  stageAttempt: r.stage_attempt ?? null,
  pausedReason: r.paused_reason ?? '',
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
const toReview = (r: Row): Review => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id,
  reviewer: r.reviewer,
  decision: r.decision,
  assessment: r.assessment,
  score: r.score ?? null,
  comments: parseRefs(r.comments) as unknown as ReviewComment[],
  requiredChanges: parseList(r.required_changes),
  iteration: r.iteration,
  artifactVersions: parseRefs(r.artifact_versions),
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
  kbVersionId: r.kb_version_id ?? null,
  stageId: r.stage_id ?? null,
  toolExecutionId: r.tool_execution_id ?? null,
  artifactVersions: parseRefs(r.artifact_versions),
  decidedBy: r.decided_by ?? null,
  decidedAt: r.decided_at ?? null,
  automatic: !!r.automatic,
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
  stageId: r.stage_id ?? null,
  usage: r.usage ? (JSON.parse(r.usage) as RunUsage) : null,
});

export interface CreateProjectInput {
  name: string;
  goal?: string;
  repoPath?: string;
  kind?: ProjectKind;
  profileId?: string | null;
  /** Workflow template to attach (frozen copy); started from the project's workflow panel. */
  workflowTemplateId?: string | null;
  repoUrl?: string;
  autoPush?: boolean;
  baseBranch?: string;
  autonomy?: Autonomy;
  approvalPolicy?: ApprovalPolicy;
  maxRuns?: number;
  maxIterations?: number;
  architect?: { provider: Provider; name?: string; model?: string | null };
  executor?: { provider: Provider; name?: string; model?: string | null };
}

export class Store {
  private listeners = new Set<(e: HubEvent) => void>();

  /** Artifact registry (production projects). */
  readonly artifacts: ArtifactRegistry;
  /** Project profiles & knowledge base. */
  readonly kb: KnowledgeBase;
  /** Workflow engine (sequential stages over tasks / reviews / approvals). */
  readonly workflow: WorkflowEngine;
  readonly tools: ToolEngine;
  readonly reliability: Reliability;

  constructor(
    private db: DatabaseSync,
    dataDir = '.',
  ) {
    this.artifacts = new ArtifactRegistry(db, (e) => this.emit(e));
    this.kb = new KnowledgeBase(db, (e) => this.emit(e));
    this.workflow = new WorkflowEngine(db, this);
    this.tools = new ToolEngine(db, this);
    this.reliability = new Reliability(db, this, dataDir);
  }

  on(fn: (e: HubEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** Broadcast an event (used by the workflow engine and other modules). */
  notify(e: HubEvent) {
    this.emit(e);
  }

  private emit(e: HubEvent) {
    for (const fn of this.listeners) fn(e);
  }

  // ---------------------------------------------------------------- projects

  /** All runs of a project (getState returns only the latest ones) — for usage totals. */
  allRuns(projectId: string): Run[] {
    return this.db.prepare("SELECT id, project_id, agent, reason, status, '' AS log, started_at, finished_at, stage_id, usage FROM runs WHERE project_id = ? ORDER BY started_at").all(projectId).map(toRun);
  }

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
    if (input.approvalPolicy === 'AUTOMATIC' && input.kind !== 'production') throw new HubError('approval policy AUTOMATIC applies to production workflows only');
    if (input.repoPath) this.assertDirIsolated(input.repoPath, null);
    if (input.profileId) this.kb.getProfile(input.profileId);
    if (input.workflowTemplateId) this.workflow.getTemplate(input.workflowTemplateId);
    const id = shortId('p');
    this.db
      .prepare(
        `INSERT INTO projects (id, name, goal, kind, profile_id, repo_path, repo_url, auto_push, base_branch, autonomy, status, max_runs, max_iterations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paused', ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.goal ?? '',
        input.kind ?? 'development',
        input.profileId ?? null,
        input.repoPath ?? '',
        input.repoUrl ?? '',
        input.autoPush ? 1 : 0,
        input.baseBranch ?? 'main',
        input.autonomy ?? 'review',
        input.maxRuns ?? 60,
        input.maxIterations ?? 3,
        now(),
      );
    if (input.approvalPolicy === 'AUTOMATIC') this.db.prepare("UPDATE projects SET approval_policy = 'AUTOMATIC' WHERE id = ?").run(id);
    const architect = input.architect ?? { provider: 'codex' };
    const executor = input.executor ?? { provider: 'claude' };
    this.addAgent(id, architect.name ?? defaultName(architect.provider), architect.provider, 'architect', architect.model ?? null);
    this.addAgent(id, executor.name ?? defaultName(executor.provider), executor.provider, 'executor', executor.model ?? null);
    this.postMessage(id, SYSTEM, null, `Project created. Goal:\n${input.goal ?? '(not set)'}`);
    // Ask the runner to clone / create the repo right away so problems surface before the first run.
    this.emit({ type: 'project.prepare', projectId: id });
    if (input.workflowTemplateId) this.workflow.createRun(id, input.workflowTemplateId);
    return this.getState(id);
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, 'name' | 'goal' | 'profileId' | 'repoPath' | 'repoUrl' | 'autoPush' | 'baseBranch' | 'autonomy' | 'status' | 'maxRuns' | 'maxIterations' | 'maxTechRetries' | 'maxTaskMinutes' | 'approvalPolicy'>>,
  ): Project {
    const before = this.getProject(id);
    if (patch.approvalPolicy === 'AUTOMATIC' && before.kind !== 'production') throw new HubError('approval policy AUTOMATIC applies to production workflows only');
    if (patch.repoPath) this.assertDirIsolated(patch.repoPath, id);
    if (patch.profileId) this.kb.getProfile(patch.profileId);
    const cols: Record<string, string> = {
      name: 'name',
      goal: 'goal',
      profileId: 'profile_id',
      repoPath: 'repo_path',
      repoUrl: 'repo_url',
      autoPush: 'auto_push',
      baseBranch: 'base_branch',
      autonomy: 'autonomy',
      status: 'status',
      maxRuns: 'max_runs',
      maxIterations: 'max_iterations',
      maxTechRetries: 'max_tech_retries',
      maxTaskMinutes: 'max_task_minutes',
      approvalPolicy: 'approval_policy',
    };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !cols[k]) continue;
      this.db.prepare(`UPDATE projects SET ${cols[k]} = ? WHERE id = ?`).run(typeof v === 'boolean' ? Number(v) : (v as any), id);
    }
    if (patch.approvalPolicy && patch.approvalPolicy !== before.approvalPolicy) {
      // Only new decisions follow the new policy: earlier decisions and gates already waiting stay as they are.
      this.postMessage(
        id,
        SYSTEM,
        HUMAN,
        patch.approvalPolicy === 'AUTOMATIC'
          ? 'Политика согласований этапов изменена владельцем: MANUAL → AUTOMATIC. Новые точки согласования будут закрываться автоматически после выполнения всех правил этапа; уже ожидающие решения и прошлые решения не меняются.'
          : 'Политика согласований этапов изменена владельцем: AUTOMATIC → MANUAL. Новые точки согласования ждут решения владельца; прошлые решения не меняются.',
        null,
        false,
      );
    }
    // Resuming after hitting the run cap resets the counter.
    if (patch.status === 'running' && before.runCount >= before.maxRuns) {
      this.db.prepare('UPDATE projects SET run_count = 0 WHERE id = ?').run(id);
    }
    const project = this.getProject(id);
    this.emit({ type: 'project.updated', projectId: id, project });
    if (before.status !== 'running' && project.status === 'running') this.kick(id);
    // Paused: queued turns will not run; show the agents as idle (resuming re-wakes whoever has work).
    if (before.status === 'running' && project.status === 'paused') {
      for (const a of this.listAgents(id)) if (a.state === 'queued') this.setAgentState(id, a.name, 'idle');
    }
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
    // With an active workflow the engine decides whether (and why) the architect is woken.
    const workflowHandled = this.workflow.kick(projectId);
    for (const a of agents) {
      if (a.role === 'architect') {
        if (workflowHandled) {
          if (tasks.some((t) => t.status === 'review')) this.wake(projectId, a.name, 'project resumed: review pending work');
          this.wakeForUnread(projectId, a);
          continue;
        }
        const hasWork = tasks.some((t) => t.status === 'review') || !tasks.length || tasks.every((t) => ['done', 'cancelled'].includes(t.status));
        if (hasWork) this.wake(projectId, a.name, tasks.length ? 'project resumed: review pending work / plan next steps' : 'project started: plan the work');
      } else if (tasks.some((t) => t.assignee === a.name && ['todo', 'in_progress'].includes(t.status))) {
        this.wake(projectId, a.name, 'project resumed: continue assigned tasks');
      }
      this.wakeForUnread(projectId, a);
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
      reviews: this.listReviews(id),
      workflow: this.workflow.state(id),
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
      if (patch.maxRuns !== undefined) cols.push(['max_runs', patch.maxRuns]);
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

  architectName(projectId: string): string {
    return this.architectOf(projectId).name;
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

  hasOpenTask(projectId: string, agent: string): boolean {
    return this.listTasks(projectId).some((t) => t.assignee === agent && ['todo', 'in_progress'].includes(t.status));
  }

  /** Ask runners to start a turn for an agent. No-op while the project is paused. */
  wake(projectId: string, agentName: string, reason: string) {
    const p = this.getProject(projectId);
    if (p.status !== 'running') return;
    if (agentName === HUMAN || agentName === SYSTEM) return;
    const agent = this.getAgent(projectId, agentName);
    // A paused agent (CLI limit / expired login / repeated errors / run limit / no disk space) waits for continuation.
    if (agent.state === 'paused') return;
    // Never start an executor without a concrete task (a direct message is the only exception: it may need an answer).
    if (agent.role === 'executor' && !reason.startsWith('new message from') && !this.hasOpenTask(projectId, agentName)) return;
    // While a workflow waits for approval / is paused, agents are not started (unless the human writes to them).
    if (!this.workflow.allowWake(projectId, agent.role, reason)) return;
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
      // Broadcasts do not wake an executor that has no open task — nothing concrete to work on.
      // Direct messages always wake the addressee (so it can answer).
      const targets = to
        ? [to]
        : this.listAgents(projectId)
            .filter((a) => a.name !== from && (a.role !== 'executor' || this.hasOpenTask(projectId, a.name)))
            .map((a) => a.name);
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

  /** Messages that arrived while the project was paused. Human ones count as "new message from human" (allowed even before a workflow starts). */
  private wakeForUnread(projectId: string, a: Agent) {
    if (this.unreadCount(a, 'human') > 0) this.wake(projectId, a.name, 'new message from human (sent while the project was paused)');
    else if (this.unreadCount(a) > 0) this.wake(projectId, a.name, 'unread messages');
  }

  private unreadCount(agent: Agent, sender?: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m JOIN agents a ON a.id = ?
         WHERE m.project_id = a.project_id AND m.id > a.inbox_cursor
           AND m.sender != a.name AND (m.recipient = a.name OR m.recipient IS NULL) AND m.sender != 'system'${sender ? ' AND m.sender = ?' : ''}`,
      )
      .get(...(sender ? [agent.id, sender] : [agent.id]))!;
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

  private patchTask(projectId: string, id: string, patch: Partial<Record<'status' | 'assignee' | 'iterations' | 'review_notes' | 'summary' | 'deliverables' | 'artifact_versions' | 'submissions' | 'paused_reason' | 'started_at', any>>): Task {
    for (const [k, v] of Object.entries(patch)) {
      this.db.prepare(`UPDATE tasks SET ${k} = ?, updated_at = ? WHERE project_id = ? AND id = ?`).run(v, now(), projectId, id);
    }
    // Duration limit counts from the first time the task is worked on.
    if (patch.status === 'in_progress') this.db.prepare('UPDATE tasks SET started_at = COALESCE(started_at, ?) WHERE project_id = ? AND id = ?').run(now(), projectId, id);
    const task = this.getTask(projectId, id);
    this.emit({ type: 'task.updated', projectId, task });
    this.workflow.onTaskChanged(task);
    return task;
  }

  createTask(projectId: string, by: string, title: string, description: string, assignee?: string, requestId?: string | null): Task {
    const p = this.getProject(projectId);
    const to = assignee ?? this.executorOf(projectId).name;
    this.getAgent(projectId, to);
    // With a running workflow, tasks belong to the current stage (and cannot be created while it waits).
    const stageId = this.workflow.stageForNewTask(projectId);
    const stageAttempt = stageId ? this.workflow.stageAttempt(stageId) : null;
    if (stageId) {
      // Idempotency scoped to stage + attempt (a new attempt always allows new tasks with the same title).
      const dup = this.workflow.duplicateTask(stageId, title, requestId);
      if (dup) return dup;
    }
    const status: TaskStatus = p.autonomy === 'manual' ? 'proposed' : 'todo';
    const id = shortId('t');
    this.db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, description, status, assignee, created_by, stage_id, stage_attempt, request_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, title, description, status, to, by, stageId, stageAttempt, requestId ?? null, now(), now());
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
    const submissions = t.submissions + 1;
    const task = this.patchTask(projectId, id, {
      status: 'review',
      summary,
      deliverables: JSON.stringify(deliverables),
      artifact_versions: JSON.stringify(versions),
      submissions,
    });
    // The reviewer is always the architect: whoever created the task, the executor never reviews its own work.
    const reviewer = this.architectOf(projectId).name;
    const fmtRefs = versions.length ? `\nArtifact versions to review:\n${versions.map((r) => `- ${r.path}: ${r.artifactId} v${r.version}`).join('\n')}` : '';
    const where =
      p.kind === 'production'
        ? `Files:\n${deliverables.map((d) => `- ${d}`).join('\n')}${fmtRefs}`
        : `Branch: ${agentBranch(agent)}${deliverables.length ? `\nFiles:\n${deliverables.map((d) => `- ${d}`).join('\n')}` : ''}`;
    // Workflow stage without "review by the other agent": the submitted result is accepted as is.
    if (t.stageId && !this.workflow.stageDef(t.stageId).requiresReview) {
      const merging = this.patchTask(projectId, id, { status: 'merge_pending' });
      if (this.workflow.humanAcceptsTask(merging, p.autonomy)) {
        // manual mode, stage without a gate: the human accepts each result (no agent review on this stage).
        this.createApproval(projectId, 'merge', agent, id, p.kind === 'production' ? `Accept result of "${t.title}"` : `Merge "${t.title}" into ${p.baseBranch}`, `${where}\n\n${summary}`, merging.artifactVersions);
        return merging;
      }
      this.postMessage(projectId, SYSTEM, null, `Task "${t.title}" submitted — the workflow stage does not require review, result accepted.`, id, false);
      if (p.kind === 'production') return this.acceptTask(projectId, id, false);
      this.requestMerge(projectId, merging);
      return merging;
    }
    this.postMessage(projectId, agent, reviewer, `Task "${t.title}" (${id}) is ready for review — iteration ${submissions}.\n${where}\n\n${summary}`, id);
    return task;
  }

  listReviews(projectId: string, taskId?: string): Review[] {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM reviews WHERE project_id = ? AND task_id = ? ORDER BY created_at ASC').all(projectId, taskId)
      : this.db.prepare('SELECT * FROM reviews WHERE project_id = ? ORDER BY created_at ASC').all(projectId);
    return rows.map(toReview);
  }

  private recordReview(t: Task, reviewer: string, r: ReviewInput, decision: ReviewDecision): Review {
    const id = shortId('rv');
    this.db
      .prepare(
        `INSERT INTO reviews (id, project_id, task_id, reviewer, decision, assessment, score, comments, required_changes, iteration, artifact_versions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        t.projectId,
        t.id,
        reviewer,
        decision,
        r.assessment ?? "",
        r.score ?? null,
        JSON.stringify(r.comments ?? []),
        JSON.stringify(r.requiredChanges ?? []),
        Math.max(1, t.submissions),
        JSON.stringify(t.artifactVersions),
        now(),
      );
    const review = toReview(this.db.prepare('SELECT * FROM reviews WHERE id = ?').get(id)!);
    this.emit({ type: 'task.updated', projectId: t.projectId, task: this.getTask(t.projectId, t.id) });
    return review;
  }

  /**
   * Production: the submitted versions must still be the latest ones — an approval only ever covers the
   * exact versions that were reviewed, never a newer one.
   */
  private staleRefs(t: Task): string[] {
    const stale: string[] = [];
    for (const ref of t.artifactVersions) {
      let latest: number;
      try {
        latest = this.artifacts.get(ref.artifactId).latestVersion;
      } catch {
        stale.push(`${ref.path ?? ref.artifactId}: artifact no longer exists`);
        continue;
      }
      if (latest !== ref.version) stale.push(`${ref.path ?? ref.artifactId}: submitted v${ref.version}, now v${latest}`);
    }
    return stale;
  }

  /**
   * Record a review decision and drive the task to its next state. All transitions happen here (backend),
   * never through plain messages: APPROVED → accept/merge (or the human acceptance approval),
   * CHANGES_REQUESTED → back to the executor, or paused once the automatic fix-cycle limit is exhausted.
   */
  reviewTask(projectId: string, reviewer: string, id: string, input: ReviewInput): Task {
    const p = this.getProject(projectId);
    const t = this.getTask(projectId, id);
    if (t.status !== 'review') throw new HubError(`task is ${t.status}, not in review (it may have been reviewed already)`, 409);
    const rev = this.getAgent(projectId, reviewer);
    if (rev.role !== 'architect' || reviewer === t.assignee) {
      throw new HubError('only the architect can review, and nobody can approve their own work', 403);
    }
    const decision: ReviewDecision = input.decision === 'APPROVED' || input.decision === 'approve' ? 'APPROVED' : 'CHANGES_REQUESTED';
    const assessment = (input.assessment ?? '').trim() || (input.notes ?? '').trim();
    if (!assessment) throw new HubError('assessment is required: give an overall assessment of the result');
    let requiredChanges = (input.requiredChanges ?? []).map((x) => x.trim()).filter(Boolean);
    if (decision === 'CHANGES_REQUESTED' && !requiredChanges.length) requiredChanges = [assessment];
    if (decision === 'APPROVED' && p.kind === 'production') {
      // Nobody is an independent reviewer of their own result: versions authored by the reviewer (e.g. files the
      // architect produced for its own stage and an executor submitted unchanged) cannot be approved by them.
      const own = t.artifactVersions.filter((r) => {
        try {
          return this.artifacts.get(r.artifactId).versions!.find((v) => v.version === r.version)?.author === reviewer;
        } catch {
          return false;
        }
      });
      if (own.length) {
        throw new HubError(`cannot approve: ${own.map((r) => `${r.path ?? r.artifactId} v${r.version}`).join(', ')} was produced by you — you cannot be the independent reviewer of your own result. Request changes (the executor creates its own version) or leave the decision to the human.`, 403);
      }
      const stale = this.staleRefs(t);
      if (stale.length) throw new HubError(`cannot approve: the artifacts changed after submission (${stale.join('; ')}). An approval only covers the reviewed versions.`, 409);
    }
    const review = this.recordReview(t, reviewer, { ...input, assessment, requiredChanges }, decision);
    const notes = fmtReviewNotes(review);

    if (decision === 'APPROVED') {
      const task = this.patchTask(projectId, id, { status: 'merge_pending', review_notes: notes });
      // Workflow tasks: human checkpoints come from the workflow (stage gates), see WorkflowEngine.humanAcceptsTask.
      const needsHuman = this.workflow.humanAcceptsTask(t, p.autonomy) ?? (p.autonomy === 'manual' || p.autonomy === 'review');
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
    // CHANGES_REQUESTED: `iterations` counts automatic fix cycles; maxIterations is the per-project limit.
    const fixCycles = t.iterations + 1;
    if (fixCycles > p.maxIterations) {
      const reason = `Лимит автоматических исправлений исчерпан: ${p.maxIterations} из ${p.maxIterations}. Последнее ревью (итерация ${review.iteration}) снова запросило изменения — нужно ваше решение.`;
      const task = this.patchTask(projectId, id, { status: 'paused', iterations: fixCycles, review_notes: notes, paused_reason: reason });
      this.createApproval(
        projectId,
        'escalation',
        SYSTEM,
        id,
        `Task "${t.title}": changes requested ${fixCycles}x — continue?`,
        `${reason}\n\nLatest review from ${reviewer}:\n${notes}\n\nApprove = one more round for the executor (the counter is reset), reject = cancel the task. You can also accept the current result as is from the task card.`,
        t.artifactVersions,
      );
      this.postMessage(projectId, SYSTEM, HUMAN, `⏸ Задача «${t.title}» приостановлена: ${reason}`, id, false);
      return task;
    }
    const task = this.patchTask(projectId, id, { status: 'todo', iterations: fixCycles, review_notes: notes });
    this.postMessage(projectId, reviewer, t.assignee, `Changes requested on "${t.title}" (${id}) — review iteration ${review.iteration}, fix cycle ${fixCycles}/${p.maxIterations}:\n${notes}`, id);
    return task;
  }

  /** Human: give a paused task another automatic round (resets the fix-cycle counter). */
  /** Watchdog: the task ran longer than the project's maxTaskMinutes → paused with an escalation for the user. */
  pauseTaskForDuration(projectId: string, id: string, minutes: number) {
    const t = this.getTask(projectId, id);
    if (t.status === 'paused') return;
    const reason = `Превышена максимальная продолжительность задачи: ${minutes} мин. Задача приостановлена — продолжите (таймер начнётся заново) или отмените.`;
    this.patchTask(projectId, id, { status: 'paused', paused_reason: reason });
    this.createApproval(projectId, 'escalation', SYSTEM, id, `Task "${t.title}" exceeded ${minutes} min`, `${reason}\n\nApprove = continue, reject = cancel the task.`, t.artifactVersions);
  }

  resumeTask(projectId: string, id: string, comment = ''): Task {
    const t = this.getTask(projectId, id);
    if (t.status !== 'paused') throw new HubError(`task is ${t.status}, not paused`, 409);
    this.closePendingApprovals(projectId, id, 'escalation', 'approved', comment || 'resumed from the task card');
    const task = this.patchTask(projectId, id, { status: 'todo', iterations: 0, paused_reason: '', started_at: now() });
    this.postMessage(projectId, HUMAN, t.assignee, `Another round on "${t.title}". Review notes:\n${t.reviewNotes}${comment ? `\n\nFrom me: ${comment}` : ''}`, id);
    return task;
  }

  /**
   * Human: accept the last submitted result as is (paused, in review, or awaiting acceptance).
   * Recorded as a review by "human" bound to the submitted versions.
   */
  acceptAsIs(projectId: string, id: string, comment = ''): Task {
    const p = this.getProject(projectId);
    const t = this.getTask(projectId, id);
    if (!['paused', 'review', 'merge_pending'].includes(t.status)) throw new HubError(`task is ${t.status} — nothing submitted to accept`, 409);
    if (!t.submissions) throw new HubError('the task was never submitted', 409);
    if (p.kind === 'production') {
      const stale = this.staleRefs(t);
      if (stale.length) throw new HubError(`the artifacts changed after submission (${stale.join('; ')}) — the executor must resubmit`, 409);
    }
    this.recordReview(t, HUMAN, { decision: 'APPROVED', assessment: comment || 'Accepted by the human operator as is.' }, 'APPROVED');
    this.closePendingApprovals(projectId, id, null, 'approved', comment || 'accepted as is from the task card');
    this.patchTask(projectId, id, { paused_reason: '' });
    if (p.kind === 'production') return this.acceptTask(projectId, id, true);
    const task = this.patchTask(projectId, id, { status: 'merge_pending' });
    this.requestMerge(projectId, task);
    return task;
  }

  /** Resolve pending approvals of a task without running their side effects (the caller already acted). */
  private closePendingApprovals(projectId: string, taskId: string, kind: ApprovalKind | null, status: Approval['status'], response: string) {
    const rows = this.db
      .prepare(`SELECT id FROM approvals WHERE project_id = ? AND task_id = ? AND status = 'pending'${kind ? ' AND kind = ?' : ''}`)
      .all(...(kind ? [projectId, taskId, kind] : [projectId, taskId])) as { id: string }[];
    for (const r of rows) {
      this.db.prepare("UPDATE approvals SET status = ?, response = ?, decided_by = 'system', decided_at = ? WHERE id = ?").run(status, response, now(), r.id);
      this.emit({ type: 'approval.updated', projectId, approval: this.getApproval(r.id) });
    }
  }

  /**
   * Production: may the executor change this artifact right now? Not while a task that submitted it is
   * under review — the reviewer must see exactly what was submitted.
   */
  assertArtifactEditable(projectId: string, artifactId: string, exceptTaskId?: string) {
    for (const t of this.listTasks(projectId)) {
      if (t.id === exceptTaskId || t.status !== 'review') continue;
      if (t.artifactVersions.some((r) => r.artifactId === artifactId)) {
        throw new HubError(`artifact ${artifactId} is under review in task "${t.title}" (${t.id}) — wait for the review decision before changing it`, 409);
      }
    }
  }

  /**
   * Production: a new artifact version was created. A pending human acceptance that referred to an older
   * version no longer applies: it is superseded and the task goes back to the executor for resubmission.
   */
  onArtifactVersionCreated(projectId: string, artifactId: string, version: number) {
    this.workflow.onArtifactChanged(projectId, artifactId, version);
    for (const t of this.listTasks(projectId)) {
      if (t.status !== 'merge_pending') continue;
      const ref = t.artifactVersions.find((r) => r.artifactId === artifactId && r.version < version);
      if (!ref) continue;
      this.closePendingApprovals(projectId, t.id, 'merge', 'superseded', `${ref.path ?? artifactId}: v${ref.version} → v${version}`);
      const note = `The approval covered ${ref.path ?? artifactId} v${ref.version}, but v${version} was created afterwards — the new version must be submitted and reviewed again.`;
      this.patchTask(projectId, t.id, { status: 'in_progress', review_notes: note });
      this.postMessage(projectId, SYSTEM, HUMAN, `Согласование задачи «${t.title}» отменено: после ревью создана новая версия (${ref.path ?? artifactId} v${version}). Нужна повторная сдача и проверка.`, t.id, false);
      this.postMessage(projectId, SYSTEM, t.assignee, note, t.id, false);
    }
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

  /** Pending approvals of a task become void (a newer decision context replaced them). */
  supersedeTaskApprovals(projectId: string, taskId: string, reason: string) {
    this.closePendingApprovals(projectId, taskId, null, 'superseded', reason);
  }

  cancelTask(projectId: string, id: string): Task {
    this.closePendingApprovals(projectId, id, null, 'rejected', 'task cancelled');
    return this.patchTask(projectId, id, { status: 'cancelled', paused_reason: '' });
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
    kbVersionId: string | null = null,
    stageId: string | null = null,
  ): Approval {
    const id = shortId('ap');
    this.db
      .prepare(
        `INSERT INTO approvals (id, project_id, kind, requested_by, task_id, title, details, status, artifact_versions, kb_version_id, stage_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(id, projectId, kind, requestedBy, taskId, title, details, JSON.stringify(artifactVersions), kbVersionId, stageId, now());
    const approval = this.getApproval(id);
    this.emit({ type: 'approval.updated', projectId, approval });
    return approval;
  }

  /**
   * A stage gate closed by the AUTOMATIC approval policy: recorded as an approval of the same kind, already
   * approved, bound to the exact artifact versions (with SHA-256) — decided by the policy, never by the owner.
   */
  recordAutomaticApproval(projectId: string, requestedBy: string, title: string, details: string, artifactVersions: ArtifactRef[], stageId: string): Approval {
    const id = shortId('ap');
    const t = now();
    this.db
      .prepare(
        `INSERT INTO approvals (id, project_id, kind, requested_by, task_id, title, details, status, response, artifact_versions, kb_version_id, stage_id, decided_by, decided_at, automatic, created_at)
         VALUES (?, ?, 'stage', ?, NULL, ?, ?, 'approved', ?, ?, NULL, ?, ?, ?, 1, ?)`,
      )
      .run(id, projectId, requestedBy, title, details, 'согласовано автоматически: политика AUTOMATIC, все правила этапа выполнены', JSON.stringify(artifactVersions), stageId, AUTOMATIC_DECIDER, t, t);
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
    if (a.status !== 'pending') throw new HubError(`approval already ${a.status}`, 409);
    // Return to an earlier stage: performed first — if it is blocked right now the approval stays pending.
    if (a.kind === 'rollback' && decision === 'approved' && a.stageId) {
      const why = /^Reason: (.*)$/m.exec(a.details)?.[1] ?? a.title;
      this.workflow.returnToStage(a.projectId, a.stageId, `${why} (одобрено владельцем${response ? `: ${response}` : ''})`, `владелец по запросу ${a.requestedBy}`);
    }
    // Production acceptance covers only the reviewed versions: if they changed since, the approval is void.
    if (a.kind === 'merge' && decision === 'approved' && a.taskId && this.getProject(a.projectId).kind === 'production') {
      const t = this.getTask(a.projectId, a.taskId);
      const stale = this.staleRefs(t);
      if (stale.length) {
        this.db.prepare("UPDATE approvals SET status = 'superseded', response = ?, decided_by = 'system', decided_at = ? WHERE id = ?").run(stale.join('; '), now(), id);
        this.emit({ type: 'approval.updated', projectId: a.projectId, approval: this.getApproval(id) });
        this.patchTask(a.projectId, t.id, { status: 'in_progress' });
        throw new HubError(`approval superseded: the artifacts changed after review (${stale.join('; ')}) — the task must be resubmitted`, 409);
      }
    }
    this.db.prepare("UPDATE approvals SET status = ?, response = ?, decided_by = 'human', decided_at = ? WHERE id = ?").run(decision, response, now(), id);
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
          if (task.status === 'paused') this.resumeTask(pid, task.id, response);
          else this.patchTask(pid, task.id, { iterations: 0 });
        } else {
          this.patchTask(pid, task.id, { status: 'cancelled', paused_reason: '' });
          this.postMessage(pid, HUMAN, this.architectOf(pid).name, `Cancelled "${task.title}" after repeated rejections.${response ? `\n${response}` : ''}`, task.id);
        }
        break;
      case 'tool':
        this.tools.onApprovalDecision(a.toolExecutionId, ok, response);
        break;
      case 'stage':
        // The generic approval card: approve = accept the result, reject = reject it (richer choices via /api/workflow).
        if (a.stageId) this.workflow.decide(a.stageId, ok ? 'approve' : 'reject', response, undefined, true);
        break;
      case 'knowledge': {
        if (!a.kbVersionId) break;
        const v = this.kb.getVersion(a.kbVersionId);
        if (v.status !== 'DRAFT') break; // already decided in the profile editor
        this.kb.setStatus(v.id, ok ? 'ACTIVE' : 'DEPRECATED', ok ? 'approved by the user' : `rejected by the user${response ? `: ${response}` : ''}`);
        const verdict = ok ? 'approved — it is now an active rule' : 'rejected';
        this.postMessage(pid, SYSTEM, a.requestedBy, `Your knowledge-base proposal "${v.title}" was ${verdict}.${response ? `\n${response}` : ''}`, null, false);
        break;
      }
      case 'question':
        this.postMessage(pid, HUMAN, a.requestedBy, `Answer to "${a.title}":\n${response || (ok ? 'yes' : 'no')}`, a.taskId);
        break;
    }
    return approval;
  }

  // ---------------------------------------------------------- knowledge base

  /** The profile of a project, or an error telling the agent there is none. */
  profileOf(projectId: string): string {
    const p = this.getProject(projectId);
    if (!p.profileId) throw new HubError('this project has no profile — there is no knowledge base to use', 409);
    return p.profileId;
  }

  /**
   * An agent proposes a rule (new entry or a new version of an existing one). It is stored as a DRAFT and
   * only takes effect after the user approves it (existing approvals flow, kind "knowledge").
   * Sources must point at real tasks / reviews / artifacts of this project.
   */
  proposeRule(
    projectId: string,
    agent: string,
    input: { entryId?: string; title: string; rule: string; rationale: string; category: KbCategory; scope: KbScope; tags?: string[]; sources: KbSource[] },
  ): KbVersion {
    const profileId = this.profileOf(projectId);
    if (!input.sources.length) throw new HubError('a proposal needs at least one source (task, review or artifact) that motivates it');
    const sources: KbSource[] = [];
    for (const src of input.sources) {
      if (src.taskId) this.getTask(projectId, src.taskId);
      if (src.reviewId && !this.listReviews(projectId).some((r) => r.id === src.reviewId)) throw new HubError(`review ${src.reviewId} not found in this project`, 404);
      if (src.artifactId) {
        const a = this.artifacts.get(src.artifactId);
        if (a.projectId !== projectId) throw new HubError(`artifact ${src.artifactId} belongs to another project`, 403);
      }
      sources.push({ ...src, projectId });
    }
    const pending = this.kb.proposals(profileId).filter((v) => v.projectId === projectId);
    if (pending.length >= 10) throw new HubError('there are already 10 pending proposals from this project — wait for the user to decide', 429);
    if (pending.some((v) => v.title.trim().toLowerCase() === input.title.trim().toLowerCase())) throw new HubError('a proposal with this title is already pending', 409);
    const entryInput = {
      title: input.title,
      body: input.rule,
      category: input.category,
      scope: input.scope,
      tags: input.tags ?? [],
      status: 'DRAFT' as KbStatus,
      rationale: input.rationale,
      sources,
      projectId,
    };
    let version: KbVersion;
    if (input.entryId) {
      const e = this.kb.getEntry(input.entryId);
      if (e.profileId !== profileId) throw new HubError('knowledge entry not found', 404);
      version = this.kb.addVersion(e.id, entryInput, agent, 'agent');
    } else {
      version = this.kb.createEntry(profileId, entryInput, agent, 'agent').versions[0];
    }
    const src = sources.map((x) => [x.taskId && `task ${x.taskId}`, x.reviewId && `review ${x.reviewId}`, x.artifactId && `artifact ${x.artifactId}${x.version ? ` v${x.version}` : ''}`].filter(Boolean).join(', ')).join('; ');
    this.createApproval(
      projectId,
      'knowledge',
      agent,
      null,
      `Knowledge rule: ${input.title}`,
      `Category: ${input.category} · scope: ${input.scope}${input.entryId ? ` · new version of ${input.entryId}` : ''}\n\nRule:\n${input.rule}\n\nRationale:\n${input.rationale}\n\nSources: ${src}`,
      [],
      version.id,
    );
    this.postMessage(projectId, agent, HUMAN, `📚 Предложено правило для базы знаний: «${input.title}». Оно вступит в силу после вашего утверждения.`, null, false);
    return version;
  }

  /** User decision in the profile editor; also closes the matching pending approval. */
  setKbStatus(versionId: string, status: KbStatus, note?: string): KbVersion {
    const v = this.kb.setStatus(versionId, status, note);
    const rows = this.db.prepare("SELECT id, project_id FROM approvals WHERE kb_version_id = ? AND status = 'pending'").all(versionId) as { id: string; project_id: string }[];
    for (const r of rows) {
      this.db.prepare('UPDATE approvals SET status = ?, response = ? WHERE id = ?').run(status === 'ACTIVE' ? 'approved' : 'rejected', 'decided in the profile editor', r.id);
      this.emit({ type: 'approval.updated', projectId: r.project_id, approval: this.getApproval(r.id) });
    }
    return v;
  }

  /** Context for one agent turn: profile instructions, relevant ACTIVE knowledge, current task requirements. */
  agentContext(projectId: string, agentName: string): AgentContextBundle {
    const p = this.getProject(projectId);
    const agent = this.getAgent(projectId, agentName);
    const all = this.listTasks(projectId);
    const tasks = (
      agent.role === 'executor'
        ? all.filter((t) => t.assignee === agent.name && ['todo', 'in_progress', 'paused'].includes(t.status))
        : all.filter((t) => ['review', 'todo', 'in_progress', 'paused', 'proposed'].includes(t.status))
    ).map((t) => ({ id: t.id, title: t.title, status: t.status, description: t.description, reviewNotes: t.reviewNotes }));
    const workflow = this.workflow.contextFor(projectId);
    if (!p.profileId) return { profile: null, knowledge: [], knowledgeIndex: [], knowledgeTotal: 0, tasks, workflow };
    const pr = this.kb.getProfile(p.profileId);
    const work = [p.goal, ...tasks.map((t) => `${t.title} ${t.description} ${t.reviewNotes}`)].join('\n');
    return {
      profile: {
        id: pr.id,
        name: pr.name,
        generalInstructions: pr.generalInstructions,
        architectInstructions: pr.architectInstructions,
        executorInstructions: pr.executorInstructions,
        technicalStandards: pr.technicalStandards,
        qualityCriteria: pr.qualityCriteria,
      },
      ...this.kb.selectContext(p.profileId, agent.role, work),
      tasks,
      workflow,
    };
  }

  /**
   * Recurring review findings, mined from the structured review history without any model call:
   * required changes of CHANGES_REQUESTED reviews across all projects sharing this project's profile
   * (only this project when it has none), grouped by word overlap.
   */
  reviewInsights(projectId: string) {
    const p = this.getProject(projectId);
    const projects = p.profileId ? this.listProjects().filter((x) => x.profileId === p.profileId) : [p];
    const items: { text: string; reviewId: string; taskId: string; projectId: string; tokens: Set<string> }[] = [];
    for (const pr of projects) {
      for (const r of this.listReviews(pr.id)) {
        if (r.decision !== 'CHANGES_REQUESTED') continue;
        for (const c of r.requiredChanges) items.push({ text: c, reviewId: r.id, taskId: r.taskId, projectId: pr.id, tokens: new Set(kbTokens(c)) });
      }
    }
    const groups: { examples: string[]; refs: KbSource[]; tokens: Set<string> }[] = [];
    for (const it of items) {
      const g = groups.find((x) => jaccard(x.tokens, it.tokens) >= 0.4);
      if (g) {
        g.examples.push(it.text);
        g.refs.push({ projectId: it.projectId, taskId: it.taskId, reviewId: it.reviewId });
        for (const t of it.tokens) g.tokens.add(t);
      } else groups.push({ examples: [it.text], refs: [{ projectId: it.projectId, taskId: it.taskId, reviewId: it.reviewId }], tokens: new Set(it.tokens) });
    }
    return groups
      .map((g) => ({ count: g.refs.length, tasks: new Set(g.refs.map((r) => r.taskId)).size, examples: [...new Set(g.examples)].slice(0, 5), sources: g.refs }))
      .sort((a, b) => b.count - a.count);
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
    const tl = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('tools');
    const lim = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('limits');
    const bk = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('backup');
    return {
      providers,
      git: { ...DEFAULT_GIT_SETTINGS, ...(g ? JSON.parse(String(g.value)) : {}) },
      elevenlabs: { ...DEFAULT_ELEVENLABS_SETTINGS, ...(el ? JSON.parse(String(el.value)) : {}) },
      tools: { ...DEFAULT_TOOL_LIMITS, ...(tl ? JSON.parse(String(tl.value)) : {}) },
      limits: { ...DEFAULT_LIMITS, ...(lim ? JSON.parse(String(lim.value)) : {}) },
      backup: { ...DEFAULT_BACKUP, ...(bk ? JSON.parse(String(bk.value)) : {}) },
    };
  }

  updateLimits(patch: Partial<LimitSettings>): Settings {
    const next: LimitSettings = { ...this.getSettingsRaw().limits, ...patch };
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('limits', JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
  }

  updateBackupSettings(patch: Partial<BackupSettings>): Settings {
    const next: BackupSettings = { ...this.getSettingsRaw().backup, ...patch };
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('backup', JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
  }

  updateToolLimits(patch: Partial<ToolLimits>): Settings {
    const next: ToolLimits = { ...this.getSettingsRaw().tools };
    for (const k of ['maxParallel', 'maxHeavy', 'maxGpu'] as const) if (patch[k] !== undefined) next[k] = Math.max(1, Math.min(32, Math.floor(patch[k]!)));
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('tools', JSON.stringify(next));
    const settings = this.getSettings();
    this.emit({ type: 'settings.updated', settings });
    return settings;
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
    return { providers, git: { ...git, hasToken: !!token }, elevenlabs: { ...elevenlabs, hasApiKey: !!elKey }, tools: raw.tools, limits: raw.limits, backup: raw.backup };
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

  /**
   * Wake reasons still worth a turn right now. Exact duplicates are merged. For the architect, "stage N started —
   * plan its tasks" is dropped when that executor stage already has an open task for the executor (it was created
   * in the turn that completed the previous stage). Messages, tool results, reviews and owner decisions are kept.
   */
  relevantWakeReasons(projectId: string, agentName: string, reasons: string[]): string[] {
    const uniq = [...new Set(reasons.map((r) => r.trim()).filter(Boolean))];
    let agent: Agent;
    try {
      agent = this.getAgent(projectId, agentName);
    } catch {
      return uniq;
    }
    if (agent.role !== 'architect') return uniq;
    const wf = this.workflow.state(projectId);
    const cur = wf && wf.run.status === 'RUNNING' ? wf.stages[wf.run.currentIndex] : null;
    const def = cur ? wf!.run.stages[cur.index] : null;
    if (!cur || !def || def.role !== 'executor' || !['RUNNING', 'IN_REVIEW'].includes(cur.status)) return uniq;
    const hasTask = this.listTasks(projectId).some((t) => t.stageId === cur.id && ['todo', 'in_progress', 'review', 'merge_pending'].includes(t.status) && !!t.assignee && this.getAgent(projectId, t.assignee).role === 'executor');
    if (!hasTask) return uniq;
    const stageStart = new RegExp(`^workflow stage ${cur.index + 1}/\\d+ ".*" (started|re-started) \\(.*\\) — plan its tasks$`);
    return uniq.filter((r) => !stageStart.test(r));
  }

  /** A queued turn with nothing left to do: the agent goes back to idle, nothing is started, no tokens are spent. */
  skipQueuedTurn(projectId: string, agentName: string, reasons: string[]) {
    try {
      const a = this.getAgent(projectId, agentName);
      if (a.state === 'queued') this.setAgentState(projectId, agentName, 'idle');
    } catch {
      return;
    }
    void reasons;
  }

  private currentStageId(projectId: string): string | null {
    const wf = this.workflow.state(projectId);
    if (!wf || !['RUNNING', 'PAUSED'].includes(wf.run.status)) return null;
    return wf.stages[wf.run.currentIndex]?.id ?? null;
  }

  startRun(projectId: string, agent: string, reason: string): Run | null {
    const p = this.getProject(projectId);
    if (p.status !== 'running') return null;
    if (p.runCount >= p.maxRuns) {
      this.updateProject(projectId, { status: 'paused' });
      this.postMessage(projectId, SYSTEM, HUMAN, `Run limit (${p.maxRuns}) reached — project paused. Resume to continue.`, null, false);
      return null;
    }
    if (this.reliability.beforeRun(projectId, agent)) return null;
    // A previous turn of this agent that never reported back (runner crash / lost connection) is closed.
    this.db.prepare("UPDATE runs SET status = 'error', finished_at = ?, failure = ? WHERE project_id = ? AND agent = ? AND status = 'running'").run(now(), JSON.stringify({ kind: 'crash', detail: 'turn lost (runner restarted or disconnected)' }), projectId, agent);
    this.db.prepare('UPDATE projects SET run_count = run_count + 1 WHERE id = ?').run(projectId);
    this.emit({ type: 'project.updated', projectId, project: this.getProject(projectId) });
    const id = shortId('r');
    this.db
      .prepare(`INSERT INTO runs (id, project_id, agent, reason, status, started_at, stage_id) VALUES (?, ?, ?, ?, 'running', ?, ?)`)
      .run(id, projectId, agent, reason, now(), this.currentStageId(projectId));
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

  finishRun(id: string, status: 'ok' | 'error', requeue: boolean, failure: TurnFailure | null = null, usage: RunUsage | null = null) {
    const run = this.getRun(id);
    if (run.status !== 'running') return; // already closed (duplicate report after a reconnect)
    this.db.prepare('UPDATE runs SET status = ?, finished_at = ?, failure = ?, usage = ? WHERE id = ?').run(status, now(), failure ? JSON.stringify(failure) : null, usage ? JSON.stringify(usage) : null, id);
    this.emit({ type: 'run.updated', projectId: run.projectId, run: this.getRun(id) });
    const decided = this.reliability.afterRun(run.projectId, run.agent, status, failure, run.reason);
    if (decided !== 'paused') this.setAgentState(run.projectId, run.agent, decided ?? (status === 'error' ? 'error' : requeue ? 'queued' : 'idle'));
    this.workflow.afterTurn(run.projectId, run.agent);
  }
}

function defaultName(p: Provider) {
  return p === 'codex' ? 'gpt' : 'claude';
}
