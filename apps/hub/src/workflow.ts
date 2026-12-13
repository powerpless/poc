// Workflow engine: sequential stages on top of the existing tasks, review cycle, artifacts and approvals.
// All transitions are made here (backend), never by plain agent messages:
//   stage RUNNING → (tasks via the normal task/review cycle) → architect calls complete_stage, which is
//   accepted only when the stage's criteria are met → WAITING_APPROVAL (gate) or COMPLETED → next stage.
// A run keeps a frozen copy of its template, so editing the template never changes a running workflow.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  HUMAN,
  SYSTEM,
  type ArtifactRef,
  type Autonomy,
  type Role,
  type StageOption,
  type StageStatus,
  type Task,
  type WorkflowContext,
  type WorkflowRun,
  type WorkflowStage,
  type WorkflowStageDef,
  type WorkflowState,
  type WorkflowTemplate,
 type StageReturnPreview,
} from '@agent-hub/shared';
import { MEDIA_PRODUCTION } from './builtin-templates.ts';
import { ARTIFACT_TYPES } from '@agent-hub/shared';

const ARTIFACT_TYPE_SET = new Set<string>(ARTIFACT_TYPES);
import { HubError, type Store } from './store.ts';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
/** Automatic returns to an earlier stage per workflow run (loop guard for the AUTOMATIC policy). */
const MAX_AUTO_RETURNS = 2;
const newId = (p: string) => `${p}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const json = <T>(v: unknown, fallback: T): T => {
  try {
    const x = JSON.parse(String(v ?? ''));
    return (x ?? fallback) as T;
  } catch {
    return fallback;
  }
};

const OPEN_TASK: Task['status'][] = ['proposed', 'todo', 'in_progress', 'review', 'merge_pending', 'paused'];
const ACTIVE_STAGE: StageStatus[] = ['RUNNING', 'IN_REVIEW'];
/** Stages that hold an accepted (or to-be-accepted) result other stages may depend on. */
const HAS_RESULT: StageStatus[] = ['COMPLETED', 'WAITING_APPROVAL'];

const toTemplate = (r: Row): WorkflowTemplate => ({
  id: r.id,
  name: r.name,
  description: r.description,
  stages: json<WorkflowStageDef[]>(r.stages, []),
  version: r.version,
  builtinKey: r.builtin_key ?? null,
  autoRecoverStale: !!r.auto_recover,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toRun = (r: Row): WorkflowRun => ({
  id: r.id,
  projectId: r.project_id,
  templateId: r.template_id,
  templateName: r.template_name,
  templateVersion: r.template_version,
  stages: json<WorkflowStageDef[]>(r.stages_snapshot, []),
  status: r.status,
  currentIndex: r.current_index,
  autoRecoverStale: !!r.auto_recover,
  reason: r.reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toStage = (r: Row): WorkflowStage => ({
  id: r.id,
  runId: r.run_id,
  projectId: r.project_id,
  index: r.idx,
  key: r.key,
  name: r.name,
  status: r.status,
  attempt: r.attempt,
  reason: r.reason,
  resultText: r.result_text,
  outputVersions: json<ArtifactRef[]>(r.output_versions, []),
  approvedVersions: json<ArtifactRef[]>(r.approved_versions, []),
  options: json<StageOption[]>(r.options, []),
  chosenOption: r.chosen_option ?? null,
  comment: r.comment,
  startedAt: r.started_at ?? null,
  completedAt: r.completed_at ?? null,
  updatedAt: r.updated_at,
});

/** Normalize/validate template stages: unique keys, dependencies only on earlier stages (default: previous). */
export function normalizeStages(stages: WorkflowStageDef[]): WorkflowStageDef[] {
  if (!stages.length) throw new HubError('a workflow needs at least one stage');
  const seen = new Set<string>();
  return stages.map((s, i) => {
    const key = (s.key || `stage-${i + 1}`).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    if (seen.has(key)) throw new HubError(`duplicate stage key "${key}"`);
    const earlier = new Set(seen);
    seen.add(key);
    const inputs = (s.inputStages ?? []).filter((k) => k !== key);
    for (const k of inputs) if (!earlier.has(k)) throw new HubError(`stage "${key}" depends on "${k}", which is not an earlier stage`);
    return {
      key,
      name: s.name?.trim() || key,
      description: s.description ?? '',
      role: s.role === 'architect' ? 'architect' : 'executor',
      instructions: s.instructions ?? '',
      inputStages: inputs.length || i === 0 ? inputs : [...earlier].slice(-1),
      outputs: (s.outputs ?? []).map((o) => o.trim()).filter(Boolean),
      acceptanceCriteria: s.acceptanceCriteria ?? '',
      requiresReview: s.role === 'architect' ? false : s.requiresReview !== false,
      requiresApproval: !!s.requiresApproval,
    };
  });
}

export class WorkflowEngine {
  constructor(
    private db: DatabaseSync,
    private store: Store,
  ) {
    this.ensureBuiltins();
  }

  private changed(projectId: string) {
    this.store.notify({ type: 'workflow.updated', projectId });
  }

  // ------------------------------------------------------------- templates
  /** Seed the built-in template; upgrade it to a newer built-in revision unless the user has edited it. */
  private ensureBuiltins() {
    const M = MEDIA_PRODUCTION;
    const stages = JSON.stringify(normalizeStages(M.stages));
    const row = this.db.prepare('SELECT id, builtin_rev, user_edited FROM workflow_templates WHERE builtin_key = ?').get(M.key) as
      | { id: string; builtin_rev: number; user_edited: number }
      | undefined;
    if (!row) {
      this.db
        .prepare(
          'INSERT INTO workflow_templates (id, name, description, stages, version, builtin_key, builtin_rev, auto_recover, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
        )
        .run(newId('wft'), M.name, M.description, stages, M.key, M.revision, M.autoRecoverStale ? 1 : 0, now(), now());
      return;
    }
    if (!row.user_edited && row.builtin_rev < M.revision) {
      // Runs keep their frozen copies; only new workflows get the new definition (as a new template version).
      this.db
        .prepare('UPDATE workflow_templates SET description = ?, stages = ?, auto_recover = ?, builtin_rev = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(M.description, stages, M.autoRecoverStale ? 1 : 0, M.revision, now(), row.id);
    }
  }

  listTemplates(): WorkflowTemplate[] {
    return this.db.prepare('SELECT * FROM workflow_templates ORDER BY builtin_key IS NULL, name').all().map(toTemplate);
  }

  getTemplate(id: string): WorkflowTemplate {
    const r = this.db.prepare('SELECT * FROM workflow_templates WHERE id = ?').get(id);
    if (!r) throw new HubError('workflow template not found', 404);
    return toTemplate(r);
  }

  createTemplate(input: { name: string; description?: string; stages: WorkflowStageDef[]; autoRecoverStale?: boolean }): WorkflowTemplate {
    const id = newId('wft');
    this.db
      .prepare('INSERT INTO workflow_templates (id, name, description, stages, version, auto_recover, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
      .run(id, input.name, input.description ?? '', JSON.stringify(normalizeStages(input.stages)), input.autoRecoverStale ? 1 : 0, now(), now());
    this.store.notify({ type: 'templates.updated' });
    return this.getTemplate(id);
  }

  /** Every edit bumps the version. Running workflows keep their frozen copy. */
  updateTemplate(id: string, patch: { name?: string; description?: string; stages?: WorkflowStageDef[]; autoRecoverStale?: boolean }): WorkflowTemplate {
    const t = this.getTemplate(id);
    const stages = patch.stages ? normalizeStages(patch.stages) : t.stages;
    this.db
      .prepare('UPDATE workflow_templates SET name = ?, description = ?, stages = ?, auto_recover = ?, user_edited = 1, version = version + 1, updated_at = ? WHERE id = ?')
      .run(patch.name ?? t.name, patch.description ?? t.description, JSON.stringify(stages), (patch.autoRecoverStale ?? t.autoRecoverStale) ? 1 : 0, now(), id);
    this.store.notify({ type: 'templates.updated' });
    return this.getTemplate(id);
  }

  deleteTemplate(id: string) {
    this.getTemplate(id);
    this.db.prepare('DELETE FROM workflow_templates WHERE id = ?').run(id);
    this.store.notify({ type: 'templates.updated' });
  }

  // ------------------------------------------------------------------ runs
  /** The project's latest run (one active run per project). */
  state(projectId: string): WorkflowState | null {
    const r = this.db.prepare('SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1').get(projectId);
    if (!r) return null;
    const run = toRun(r);
    const latest = this.db.prepare('SELECT version FROM workflow_templates WHERE id = ?').get(run.templateId) as { version: number } | undefined;
    return { run, stages: this.db.prepare('SELECT * FROM workflow_stages WHERE run_id = ? ORDER BY idx').all(run.id).map(toStage), latestTemplateVersion: latest?.version ?? null };
  }

  private activeState(projectId: string): WorkflowState | null {
    const s = this.state(projectId);
    return s && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(s.run.status) ? s : null;
  }

  getStage(id: string): WorkflowStage {
    const r = this.db.prepare('SELECT * FROM workflow_stages WHERE id = ?').get(id);
    if (!r) throw new HubError('workflow stage not found', 404);
    return toStage(r);
  }

  private runOf(stage: WorkflowStage): WorkflowRun {
    return toRun(this.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(stage.runId)!);
  }

  private defOf(stage: WorkflowStage): WorkflowStageDef {
    return this.runOf(stage).stages[stage.index];
  }

  private setStage(id: string, patch: Partial<Record<'status' | 'attempt' | 'reason' | 'result_text' | 'output_versions' | 'approved_versions' | 'options' | 'chosen_option' | 'comment' | 'started_at' | 'completed_at', unknown>>) {
    for (const [k, v] of Object.entries(patch)) {
      this.db.prepare(`UPDATE workflow_stages SET ${k} = ?, updated_at = ? WHERE id = ?`).run((typeof v === 'object' && v !== null ? JSON.stringify(v) : v) as any, now(), id);
    }
  }

  private setRun(id: string, patch: Partial<Record<'status' | 'current_index' | 'reason', unknown>>) {
    for (const [k, v] of Object.entries(patch)) this.db.prepare(`UPDATE workflow_runs SET ${k} = ?, updated_at = ? WHERE id = ?`).run(v as any, now(), id);
  }

  /** Attach a workflow to a project: frozen copy of the template, all stages PENDING. */
  createRun(projectId: string, templateId: string): WorkflowState {
    this.store.getProject(projectId);
    if (this.activeState(projectId)) throw new HubError('the project already has an active workflow', 409);
    const t = this.getTemplate(templateId);
    const id = newId('wfr');
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO workflow_runs (id, project_id, template_id, template_name, template_version, stages_snapshot, status, current_index, auto_recover, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?)`,
        )
        .run(id, projectId, t.id, t.name, t.version, JSON.stringify(t.stages), t.autoRecoverStale ? 1 : 0, now(), now());
      t.stages.forEach((s, i) =>
        this.db
          .prepare("INSERT INTO workflow_stages (id, run_id, project_id, idx, key, name, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)")
          .run(newId('wfs'), id, projectId, i, s.key, s.name, now()),
      );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.changed(projectId);
    return this.state(projectId)!;
  }

  /**
   * Owner: move a workflow that has not started yet to the latest version of its template — the frozen stage
   * definitions (instructions, dependencies, expected outputs, acceptance criteria) are replaced, the stage rows
   * re-created. Only while nothing depends on the old definitions: run PENDING, no tasks, no artifacts.
   * Project settings, working directory, profile, chat, agents, approval policy and autonomy are not touched;
   * no files are written. Running workflows are not migrated.
   */
  upgrade(projectId: string): WorkflowState {
    const s = this.state(projectId);
    if (!s) throw new HubError('the project has no workflow', 404);
    if (s.run.status !== 'PENDING') throw new HubError(`workflow is ${s.run.status} — only a workflow that has not been started can be updated`, 409);
    const t = this.getTemplate(s.run.templateId);
    if (t.version <= s.run.templateVersion) throw new HubError(`the workflow already uses the latest template version (v${t.version})`, 409);
    const tasks = this.store.listTasks(projectId).length;
    if (tasks) throw new HubError(`the project already has tasks (${tasks}) — the workflow cannot be updated`, 409);
    const artifacts = Number((this.db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE project_id = ?').get(projectId) as { n: number }).n);
    if (artifacts) throw new HubError(`the project already has registered artifacts (${artifacts}) — the workflow cannot be updated`, 409);
    const from = s.run.templateVersion;
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE workflow_runs SET template_name = ?, template_version = ?, stages_snapshot = ?, auto_recover = ?, current_index = 0, reason = ?, updated_at = ? WHERE id = ?')
        .run(t.name, t.version, JSON.stringify(t.stages), t.autoRecoverStale ? 1 : 0, '', now(), s.run.id);
      this.db.prepare('DELETE FROM workflow_stages WHERE run_id = ?').run(s.run.id);
      t.stages.forEach((st, i) =>
        this.db
          .prepare("INSERT INTO workflow_stages (id, run_id, project_id, idx, key, name, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)")
          .run(newId('wfs'), s.run.id, projectId, i, st.key, st.name, now()),
      );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.store.postMessage(projectId, SYSTEM, HUMAN, `Workflow «${t.name}» обновлён владельцем: v${from} → v${t.version} (этапов: ${t.stages.length}). Файлы в рабочей папке не менялись.`, null, false);
    this.changed(projectId);
    return this.state(projectId)!;
  }

  /**
   * Owner: change the expected outputs of a stage that is not finished yet, in the run's frozen copy only (the
   * template is edited separately). Nothing is reset: completed stages, tasks, artifacts, versions, approvals and
   * runs stay; the stage keeps its status and attempt. The completion checks (review, required outputs, current
   * versions) apply to the new list exactly as before. A stage waiting at its approval gate cannot be changed —
   * the gate is bound to the result it shows.
   */
  editStageOutputs(stageId: string, outputs: string[]): WorkflowState {
    const st = this.getStage(stageId);
    if (['COMPLETED', 'CANCELLED'].includes(st.status)) throw new HubError(`stage "${st.name}" is ${st.status} — expected outputs can only be changed for unfinished stages`, 409);
    if (st.status === 'WAITING_APPROVAL') throw new HubError(`stage "${st.name}" is waiting for the approval of its result — decide the gate (e.g. request changes) first`, 409);
    const run = this.runOf(st);
    const clean = outputs.map((o) => o.trim()).filter(Boolean);
    const before = run.stages[st.index].outputs;
    if (JSON.stringify(before) === JSON.stringify(clean)) return this.state(st.projectId)!;
    const stages = run.stages.map((d, i) => (i === st.index ? { ...d, outputs: clean } : d));
    this.db.prepare('UPDATE workflow_runs SET stages_snapshot = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(stages), now(), run.id);
    const fmt = (l: string[]) => (l.length ? l.map((x) => `  - ${x}`).join('\n') : '  (нет)');
    this.store.postMessage(
      st.projectId,
      SYSTEM,
      null,
      `Владелец изменил ожидаемые выходы этапа «${st.name}» (${st.index + 1}/${run.stages.length}) активного workflow; workflow не перезапускался, шаблон не изменён.\nБыло:\n${fmt(before)}\nСтало:\n${fmt(clean)}`,
      null,
      false,
    );
    this.changed(st.projectId);
    return this.state(st.projectId)!;
  }

  // ------------------------------------------------------------ return to an earlier stage

  /**
   * What returning to `targetStageId` would touch, and what blocks it now. `except` — an agent whose own running
   * turn does not count as a conflict (the architect asking from its turn).
   */
  returnPreview(projectId: string, targetStageId: string, except?: string): StageReturnPreview {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    const target = s.stages.find((x) => x.id === targetStageId);
    if (!target) throw new HubError('stage not found in the current workflow', 404);
    if (!['RUNNING', 'PAUSED'].includes(s.run.status)) throw new HubError(`workflow is ${s.run.status}`, 409);
    if (target.status !== 'COMPLETED') throw new HubError(`stage "${target.name}" is ${target.status} — only a completed earlier stage can be returned to`, 409);
    if (target.index >= s.run.currentIndex) throw new HubError(`stage "${target.name}" is not before the current stage — nothing to return to`, 409);
    const stages = s.stages.filter((x) => x.index >= target.index && !['PENDING', 'CANCELLED'].includes(x.status));
    const ids = new Set(stages.map((x) => x.id));
    const allTasks = this.store.listTasks(projectId).filter((t) => t.stageId && ids.has(t.stageId));
    const tasks = allTasks.filter((t) => OPEN_TASK.includes(t.status) || t.status === 'paused');
    const taskIds = new Set(tasks.map((t) => t.id));
    const approvals = this.store
      .getState(projectId)
      .approvals.filter((a) => a.status === 'pending' && ((a.stageId && ids.has(a.stageId)) || (a.taskId && taskIds.has(a.taskId))));
    const seen = new Map<string, ArtifactRef>();
    for (const st of stages) for (const r of [...st.approvedVersions, ...st.outputVersions]) seen.set(`${r.artifactId}@${r.version}`, r);
    for (const t of allTasks) for (const r of t.artifactVersions) seen.set(`${r.artifactId}@${r.version}`, r);
    const blockers: string[] = [];
    const busy = this.store.listAgents(projectId).filter((a) => a.name !== except && (a.state === 'running' || a.state === 'queued'));
    if (busy.length) blockers.push(`агенты работают: ${busy.map((a) => `${a.name} (${a.state})`).join(', ')} — дождитесь окончания хода или поставьте проект на паузу`);
    const active = Number((this.db.prepare("SELECT COUNT(*) AS n FROM tool_executions WHERE project_id = ? AND status IN ('QUEUED', 'RUNNING')").get(projectId) as { n: number }).n);
    if (active) blockers.push(`выполняются инструменты: ${active} — дождитесь завершения или отмените их`);
    return {
      target: { id: target.id, index: target.index, name: target.name },
      stages: stages.map((x) => ({ id: x.id, index: x.index, name: x.name, status: x.status })),
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee })),
      approvals: approvals.map((a) => ({ id: a.id, kind: a.kind, title: a.title })),
      artifacts: [...seen.values()].map((r) => ({ artifactId: r.artifactId, version: r.version, path: r.path, sha256: r.sha256 })),
      blockers,
    };
  }

  /**
   * Return the workflow to an earlier completed stage: the target is re-run (next attempt), every later stage
   * that already started becomes STALE (re-checked in order after the target — automatically when automatic
   * recovery is on, otherwise the run pauses there as with any STALE stage). Open tasks of those stages are
   * cancelled and their pending approvals superseded. Nothing is deleted: files, artifact versions with SHA-256,
   * tasks, reviews, approvals and paid tool history stay; existing files can be reused.
   */
  returnToStage(projectId: string, targetStageId: string, reason: string, by: string, except?: string): WorkflowState {
    const why = reason.trim();
    if (why.length < 3) throw new HubError('state the reason for the return');
    const p = this.returnPreview(projectId, targetStageId, except);
    if (p.blockers.length) throw new HubError(`return is not possible right now: ${p.blockers.join('; ')}`, 409);
    const s = this.activeState(projectId)!;
    const note = `возврат к этапу «${p.target.name}»: ${why}`;
    for (const t of p.tasks) {
      this.store.supersedeTaskApprovals(projectId, t.id, note);
      this.store.cancelTask(projectId, t.id);
    }
    for (const x of p.stages) {
      const st = this.getStage(x.id);
      this.closeStageApprovals(st, 'superseded', note, 'system');
      if (st.id !== p.target.id) this.setStage(st.id, { status: 'STALE', reason: note });
    }
    this.setStage(p.target.id, { status: 'PENDING', reason: '' });
    this.setRun(s.run.id, { status: 'RUNNING', reason: '' });
    const kept = p.artifacts.map((a) => `${a.path ?? a.artifactId} v${a.version}`);
    this.store.postMessage(
      projectId,
      SYSTEM,
      null,
      `↩ Workflow возвращён к этапу ${p.target.index + 1} «${p.target.name}» (${by}). Причина: ${why}.` +
        (p.stages.length > 1 ? `\nПерепроверяются после него (STALE): ${p.stages.filter((x) => x.id !== p.target.id).map((x) => `«${x.name}»`).join(', ')}.` : '') +
        (p.tasks.length ? `\nОтменены открытые задачи: ${p.tasks.map((t) => `«${t.title}»`).join(', ')}.` : '') +
        (kept.length ? `\nФайлы и версии сохранены и могут быть использованы повторно (платные операции не повторять без необходимости): ${kept.join(', ')}.` : ''),
      null,
      false,
    );
    this.startStage(this.getStage(p.target.id), `returned: ${why}`, why);
    return this.state(projectId)!;
  }

  /**
   * Architect (MCP): ask to return to an earlier stage. MANUAL → an approval for the owner. AUTOMATIC → performed
   * at once only when it is safe: nothing else is running, no owner decision is waiting in the affected stages, no
   * stage in that range was approved by the owner by hand, and fewer than MAX_AUTO_RETURNS automatic returns were
   * made in this run. Otherwise it also goes to the owner.
   */
  requestReturn(projectId: string, architect: string, stageRef: string, reason: string): { done: boolean; message: string } {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    const ref = stageRef.trim().toLowerCase();
    const target = s.stages.find((x) => x.key.toLowerCase() === ref || x.name.toLowerCase() === ref || String(x.index + 1) === ref);
    if (!target) throw new HubError(`stage "${stageRef}" not found — use its number, key or name`, 404);
    if (reason.trim().length < 10) throw new HubError('explain the reason (what is wrong in that stage and why it must be redone)');
    const p = this.returnPreview(projectId, target.id, architect);
    if (this.db.prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'rollback' AND status = 'pending'").get(projectId)) {
      throw new HubError('a return request is already waiting for the owner', 409);
    }
    const auto = this.store.getProject(projectId).approvalPolicy === 'AUTOMATIC';
    const ids = new Set(p.stages.map((x) => x.id));
    const ownerDecided = this.store.getState(projectId).approvals.some((a) => a.kind === 'stage' && a.status === 'approved' && a.decidedBy === 'human' && a.stageId && ids.has(a.stageId));
    const autoUsed = Number((this.db.prepare('SELECT auto_returns AS n FROM workflow_runs WHERE id = ?').get(s.run.id) as { n: number }).n);
    const why: string[] = [];
    if (!auto) why.push('политика согласований MANUAL');
    if (p.blockers.length) why.push(...p.blockers);
    // Any owner decision still open (a gate or task acceptance in the range, a question, an escalation, a paid
    // operation) means the owner is involved right now — an automatic return could overtake that decision.
    const ownerPending = p.approvals.length > 0 || this.store.getState(projectId).approvals.some((a) => a.status === 'pending' && ['question', 'escalation', 'tool', 'stage'].includes(a.kind));
    if (ownerPending) why.push('ждут решения владельца (согласования / вопросы)');
    if (ownerDecided) why.push('этап в этом диапазоне согласован владельцем вручную');
    if (autoUsed >= MAX_AUTO_RETURNS) why.push(`лимит автоматических возвратов (${MAX_AUTO_RETURNS}) исчерпан`);
    if (!why.length) {
      this.db.prepare('UPDATE workflow_runs SET auto_returns = auto_returns + 1 WHERE id = ?').run(s.run.id);
      this.returnToStage(projectId, target.id, reason, `автоматически (политика AUTOMATIC), запрос ${architect}`, architect);
      return { done: true, message: `Returned to stage ${target.index + 1} "${target.name}" automatically (policy AUTOMATIC, ${autoUsed + 1}/${MAX_AUTO_RETURNS}). It is running again — plan it now; later stages are STALE and are re-checked after it. Reuse existing files (no repeated paid operations).` };
    }
    this.store.createApproval(
      projectId,
      'rollback',
      architect,
      null,
      `Return the workflow to stage ${target.index + 1} "${target.name}"`,
      `Reason: ${reason.trim().replace(/\n/g, ' ')}\nRequested by: ${architect}\nNeeds the owner because: ${why.join('; ')}\n\nRe-run: ${p.stages.map((x) => `${x.index + 1}. ${x.name} [${x.status}]`).join(', ')}\nOpen tasks to cancel: ${p.tasks.map((t) => t.title).join(', ') || '—'}\nPending approvals to supersede: ${p.approvals.map((a) => a.title).join(', ') || '—'}\nKept (files and versions): ${p.artifacts.map((a) => `${a.path ?? a.artifactId} v${a.version}`).join(', ') || '—'}`,
      [],
      null,
      target.id,
    );
    this.store.postMessage(projectId, SYSTEM, HUMAN, `↩ ${architect} просит вернуть workflow к этапу «${target.name}»: ${reason.trim()}. Нужно ваше решение.`, null, false);
    return { done: false, message: `Return to stage ${target.index + 1} "${target.name}" requested — waiting for the owner (${why.join('; ')}). End your turn; you will be woken when the owner decides.` };
  }

  /** Start a PENDING run: first stage RUNNING, project running, architect woken. */
  start(projectId: string): WorkflowState {
    const s = this.state(projectId);
    if (!s) throw new HubError('the project has no workflow', 404);
    if (s.run.status !== 'PENDING') throw new HubError(`workflow is ${s.run.status}`, 409);
    this.setRun(s.run.id, { status: 'RUNNING', reason: '' });
    if (this.store.getProject(projectId).status !== 'running') this.store.updateProject(projectId, { status: 'running' });
    this.startStage(this.state(projectId)!.stages[0], 'workflow started');
    return this.state(projectId)!;
  }

  pause(projectId: string, reason = 'приостановлено пользователем'): WorkflowState {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    this.setRun(s.run.id, { status: 'PAUSED', reason });
    if (this.store.getProject(projectId).status === 'running') this.store.updateProject(projectId, { status: 'paused' });
    this.changed(projectId);
    return this.state(projectId)!;
  }

  resume(projectId: string): WorkflowState {
    const s = this.activeState(projectId);
    if (!s || s.run.status !== 'PAUSED') throw new HubError('workflow is not paused', 409);
    const blocked = s.stages.find((x) => ['STALE', 'FAILED'].includes(x.status));
    if (blocked && !(blocked.status === 'STALE' && s.run.autoRecoverStale)) throw new HubError(`этап «${blocked.name}» в состоянии ${blocked.status} — перезапустите его`, 409);
    this.setRun(s.run.id, { status: 'RUNNING', reason: '' });
    if (blocked && !s.stages.some((x) => ACTIVE_STAGE.includes(x.status) || x.status === 'PAUSED' || x.status === 'WAITING_APPROVAL')) {
      // Auto-recovery: continue with the earliest STALE stage.
      if (this.store.getProject(projectId).status !== 'running') this.store.updateProject(projectId, { status: 'running' });
      this.advance(projectId);
      return this.state(projectId)!;
    }
    for (const st of s.stages.filter((x) => x.status === 'PAUSED')) this.setStage(st.id, { status: 'RUNNING', reason: '' });
    this.changed(projectId);
    if (this.store.getProject(projectId).status !== 'running') this.store.updateProject(projectId, { status: 'running' });
    else this.kick(projectId);
    return this.state(projectId)!;
  }

  cancel(projectId: string, reason = 'отменено пользователем'): WorkflowState {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    for (const st of s.stages) {
      if (st.status === 'COMPLETED') continue;
      this.setStage(st.id, { status: 'CANCELLED', reason });
      for (const t of this.stageTasks(st)) if (OPEN_TASK.includes(t.status)) this.store.cancelTask(projectId, t.id);
      this.closeStageApprovals(st, 'rejected', reason);
    }
    this.setRun(s.run.id, { status: 'CANCELLED', reason });
    this.changed(projectId);
    return this.state(projectId)!;
  }

  /** Start (or re-start) a stage. A COMPLETED stage is never re-run unless it became STALE. */
  private startStage(stage: WorkflowStage, why: string, comment = '') {
    if (stage.status === 'COMPLETED' || stage.status === 'CANCELLED') throw new HubError(`stage "${stage.name}" is ${stage.status} and cannot be started again`, 409);
    if (ACTIVE_STAGE.includes(stage.status)) return; // already running (idempotent)
    const run = this.runOf(stage);
    this.setStage(stage.id, { status: 'RUNNING', attempt: stage.attempt + 1, reason: '', started_at: now(), completed_at: null, ...(comment ? { comment } : {}) });
    this.setRun(run.id, { current_index: stage.index, status: 'RUNNING', reason: '' });
    this.changed(stage.projectId);
    const def = run.stages[stage.index];
    this.store.wake(
      stage.projectId,
      this.store.architectName(stage.projectId),
      `workflow stage ${stage.index + 1}/${run.stages.length} "${def.name}" ${stage.attempt ? 're-started' : 'started'} (${why})${comment ? ` — user comment: ${comment}` : ''} — ${def.role === 'architect' ? 'produce the stage result and call complete_stage' : 'plan its tasks'}`,
    );
  }

  /** User: re-run a STALE / FAILED / PAUSED stage (e.g. after its inputs changed). */
  restartStage(stageId: string, comment = ''): WorkflowState {
    const st = this.getStage(stageId);
    if (!['STALE', 'FAILED', 'PAUSED'].includes(st.status)) throw new HubError(`stage is ${st.status} — only STALE, FAILED or PAUSED stages can be restarted`, 409);
    const run = this.runOf(st);
    if (['COMPLETED', 'CANCELLED'].includes(run.status)) throw new HubError(`workflow is ${run.status}`, 409);
    const earlierBlocked = this.state(st.projectId)!.stages.find((x) => x.index < st.index && ['STALE', 'FAILED'].includes(x.status));
    if (earlierBlocked) throw new HubError(`сначала перезапустите более ранний этап «${earlierBlocked.name}»`, 409);
    this.setStage(st.id, { status: 'PENDING' });
    if (this.store.getProject(st.projectId).status !== 'running') this.store.updateProject(st.projectId, { status: 'running' });
    this.startStage(this.getStage(st.id), 'restarted by the user', comment);
    return this.state(st.projectId)!;
  }

  // --------------------------------------------------------- stage helpers
  private stageTasks(stage: WorkflowStage): Task[] {
    return this.store.listTasks(stage.projectId).filter((t) => t.stageId === stage.id);
  }

  /** The refs with their SHA-256 filled in from the registry (approvals are bound to exact bytes). */
  private withSha(refs: ArtifactRef[]): ArtifactRef[] {
    return refs.map((r) => {
      if (r.sha256) return r;
      const row = this.db.prepare('SELECT sha256, path FROM artifact_versions WHERE artifact_id = ? AND version = ?').get(r.artifactId, r.version) as { sha256: string; path: string } | undefined;
      if (!row) throw new HubError(`artifact ${r.artifactId} v${r.version} not found — cannot bind the approval`, 409);
      return { ...r, sha256: row.sha256, path: r.path ?? row.path };
    });
  }

  private versionCreatedAt(r: ArtifactRef): string {
    const row = this.db.prepare('SELECT created_at FROM artifact_versions WHERE artifact_id = ? AND version = ?').get(r.artifactId, r.version) as { created_at: string } | undefined;
    return row?.created_at ?? '';
  }

  /**
   * The current stage if the architect itself produces it (role: architect) and it is in progress — the only
   * time the architect may register artifacts (they become the stage outputs). Otherwise null.
   */
  architectStage(projectId: string): { stage: WorkflowStage; def: WorkflowStageDef } | null {
    const s = this.activeState(projectId);
    if (!s || s.run.status !== 'RUNNING') return null;
    const cur = s.stages[s.run.currentIndex];
    if (!cur || !ACTIVE_STAGE.includes(cur.status)) return null;
    const def = s.run.stages[cur.index];
    return def.role === 'architect' ? { stage: cur, def } : null;
  }

  /** The current stage new tasks belong to; throws while the workflow waits / is paused. */
  stageForNewTask(projectId: string): string | null {
    const s = this.activeState(projectId);
    if (!s) return null;
    const cur = s.stages[s.run.currentIndex];
    if (s.run.status === 'PENDING') throw new HubError('the workflow has not been started yet', 409);
    if (s.run.status !== 'RUNNING' || !cur || !ACTIVE_STAGE.includes(cur.status)) {
      throw new HubError(`no stage is running right now (workflow ${s.run.status}, stage "${cur?.name}" ${cur?.status}) — do not create tasks now`, 409);
    }
    return cur.id;
  }

  /** Current attempt of a stage (tasks record it; idempotency is scoped to it). */
  stageAttempt(stageId: string): number {
    return this.getStage(stageId).attempt;
  }

  /**
   * Idempotency of create_task, scoped to the execution context (stage + attempt):
   * - the same request_id within the same attempt returns the task it created (retried call);
   * - without request_id, an identical title returns the still-open task of the same attempt.
   * A new attempt (changes requested / stale re-run) or a finished task never blocks a new task.
   */
  duplicateTask(stageId: string, title: string, requestId?: string | null): Task | null {
    const st = this.getStage(stageId);
    const inAttempt = this.stageTasks(st).filter((t) => t.stageAttempt === st.attempt);
    if (requestId) {
      const same = this.db.prepare('SELECT id FROM tasks WHERE stage_id = ? AND stage_attempt = ? AND request_id = ?').get(st.id, st.attempt, requestId) as { id: string } | undefined;
      return same ? (inAttempt.find((t) => t.id === same.id) ?? null) : null;
    }
    const norm = title.trim().toLowerCase();
    return inAttempt.find((t) => !['cancelled', 'done'].includes(t.status) && t.title.trim().toLowerCase() === norm) ?? null;
  }

  /**
   * Autonomy × workflow. Returns null for tasks outside a workflow (global rules apply). Inside a workflow
   * the human checkpoints are the stage gates, so no autonomy mode adds or removes them:
   * - stage with a user gate → no per-task human acceptance (the gate covers the same versions);
   * - stage without a gate → per-task human acceptance only in "manual"; review/auto/bypass leave
   *   the check to the agents, as configured in the template.
   * Gates themselves are never auto-resolved (in any mode) and cannot be resolved by agents.
   */
  humanAcceptsTask(task: Task, autonomy: Autonomy): boolean | null {
    if (!task.stageId) return null;
    let def: WorkflowStageDef;
    try {
      def = this.stageDef(task.stageId);
    } catch {
      return null;
    }
    return !def.requiresApproval && autonomy === 'manual';
  }

  /** Per-run toggle of automatic recovery of STALE dependents. */
  setAutoRecover(projectId: string, on: boolean): WorkflowState {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    this.db.prepare('UPDATE workflow_runs SET auto_recover = ?, updated_at = ? WHERE id = ?').run(on ? 1 : 0, now(), s.run.id);
    this.changed(projectId);
    if (on && s.run.status === 'PAUSED') {
      const blocked = s.stages.find((x) => ['STALE', 'FAILED'].includes(x.status));
      if (blocked?.status === 'STALE') return this.resume(projectId);
    }
    return this.state(projectId)!;
  }

  stageDef(stageId: string): WorkflowStageDef {
    return this.defOf(this.getStage(stageId));
  }

  /** Keep RUNNING / IN_REVIEW in sync with the stage's tasks. */
  onTaskChanged(task: Task) {
    if (!task.stageId) return;
    let st: WorkflowStage;
    try {
      st = this.getStage(task.stageId);
    } catch {
      return;
    }
    if (!ACTIVE_STAGE.includes(st.status)) return;
    const inReview = this.stageTasks(st).some((t) => t.status === 'review' || t.status === 'merge_pending');
    const next: StageStatus = inReview ? 'IN_REVIEW' : 'RUNNING';
    if (next !== st.status) {
      this.setStage(st.id, { status: next });
      this.changed(st.projectId);
    }
  }

  /**
   * Is the stage's work done according to the backend rules? Returns the problem, or null.
   * Finished tasks alone are not enough: the inputs must be approved and current, every required output
   * of the stage configuration must be present as a reviewed artifact at its latest version.
   */
  private readiness(stage: WorkflowStage, def: WorkflowStageDef, resultText = ''): string | null {
    const inputProblem = this.inputsProblem(stage, def);
    if (inputProblem) return inputProblem;
    if (def.role === 'architect') {
      // Architect-owned stage: no tasks and no agent review (nobody reviews their own result) — the outputs are
      // the artifact versions the architect registered for this stage; the user gate (if any) checks them.
      const outputs = this.stageOutputs(stage);
      for (const r of outputs) {
        let latest = 0;
        try {
          latest = this.store.artifacts.get(r.artifactId).latestVersion;
        } catch {
          return `output artifact ${r.artifactId} no longer exists`;
        }
        if (latest !== r.version) return `output ${r.path ?? r.artifactId}: v${r.version} was registered for this stage, but v${latest} exists — register the current file for this stage with create_artifact_version`;
      }
      const missing = this.missingOutputs(def, outputs, resultText);
      if (missing.length) return `required outputs missing (from the stage configuration): ${missing.join('; ')} — create the files in the working directory and register them with register_artifact`;
      return null;
    }
    const tasks = this.stageTasks(stage);
    const open = tasks.filter((t) => OPEN_TASK.includes(t.status));
    if (open.length) return `open tasks: ${open.map((t) => `${t.id} [${t.status}]`).join(', ')}`;
    const done = tasks.filter((t) => t.status === 'done');
    if (!done.length) return 'no accepted task results for this stage yet — create and complete tasks first';
    // After a restart (changes requested / stale inputs) old results alone are not enough.
    if (stage.attempt > 1 && stage.startedAt && !done.some((t) => t.updatedAt >= stage.startedAt!)) {
      return `the stage was restarted (attempt ${stage.attempt}${stage.comment ? `, user comment: ${stage.comment}` : ''}) — complete at least one task addressing it first`;
    }
    if (def.requiresReview) {
      const reviews = this.store.listReviews(stage.projectId);
      const unreviewed = done.filter((t) => !reviews.some((r) => r.taskId === t.id && r.decision === 'APPROVED'));
      if (unreviewed.length) return `results without an approving review: ${unreviewed.map((t) => t.id).join(', ')}`;
    }
    const outputs = this.stageOutputs(stage);
    // Outputs must be current: a newer (unreviewed) version means the accepted one is outdated.
    for (const r of outputs) {
      let latest = 0;
      try {
        latest = this.store.artifacts.get(r.artifactId).latestVersion;
      } catch {
        return `output artifact ${r.artifactId} no longer exists`;
      }
      if (latest !== r.version) return `output ${r.path ?? r.artifactId}: accepted v${r.version}, but v${latest} exists and was not reviewed — submit it for review first`;
    }
    const missing = this.missingOutputs(def, outputs);
    if (missing.length) return `required outputs missing (from the stage configuration): ${missing.join('; ')}`;
    return null;
  }

  /** Inputs must come from COMPLETED stages whose approved versions are still current. */
  private inputsProblem(stage: WorkflowStage, def: WorkflowStageDef): string | null {
    const all = this.state(stage.projectId)!.stages;
    for (const key of def.inputStages) {
      const src = all.find((x) => x.key === key);
      if (!src) continue;
      if (src.status !== 'COMPLETED') return `input stage "${src.name}" is ${src.status}, not approved`;
      for (const r of src.approvedVersions) {
        let latest = 0;
        try {
          latest = this.store.artifacts.get(r.artifactId).latestVersion;
        } catch {
          continue;
        }
        if (latest !== r.version) return `input ${r.path ?? r.artifactId} from "${src.name}" changed (approved v${r.version}, now v${latest})`;
      }
    }
    return null;
  }

  /**
   * Required outputs from the stage configuration. Each output line may name an artifact type and/or a
   * path — "SCRIPT: script/script.md — …", "IMAGE / OTHER: assets/… — …", "VIDEO: render/final.*".
   * A path must match an accepted output (… or * = any suffix); a type-only line needs an output of
   * one of the types. Lines marked "(optional)" / "(необязательно)" and free-text lines are not enforced.
   */
  private missingOutputs(def: WorkflowStageDef, outputs: ArtifactRef[], resultText = ''): string[] {
    const missing: string[] = [];
    const typed = outputs.map((r) => {
      let type = '';
      try {
        type = this.store.artifacts.get(r.artifactId).type;
      } catch {}
      return { path: (r.path ?? '').toLowerCase(), type };
    });
    for (const line of def.outputs) {
      if (/\((optional|необязательно)\)/i.test(line)) continue;
      // Architect stages: an output declared as "(stage result text)" is the result_text itself (older templates).
      if (def.role === 'architect' && /\((текст результата этапа|stage result text)\)/i.test(line) && resultText.trim()) continue;
      const m = line.match(/^\s*([A-Z_]+(?:\s*\/\s*[A-Z_]+)*)\s*:\s*(.*)$/);
      if (!m) continue; // free text — informational
      const types = m[1].split('/').map((x) => x.trim()).filter((x) => (ARTIFACT_TYPE_SET as Set<string>).has(x));
      if (!types.length) continue;
      const token = m[2].trim().split(/\s+/)[0] ?? '';
      const isPath = /[\/.]/.test(token) && !/^\(/.test(token);
      if (isPath) {
        const pat = token.toLowerCase().replace(/[.+^${}()|[\]\\]/g, (c) => (c === '.' ? '\\.' : '\\' + c)).replace(/(…|\\\.\\\.\\\.|\*)/g, '.*');
        const re = new RegExp(`^${pat}$`);
        if (!typed.some((o) => re.test(o.path))) missing.push(`${token} (${types.join('/')})`);
      } else if (!typed.some((o) => types.includes(o.type))) {
        missing.push(`an artifact of type ${types.join(' or ')}`);
      }
    }
    return missing;
  }

  /**
   * Latest accepted version per artifact across the stage's done tasks. After a restart only the current
   * attempt counts: the result of a re-run stage is what this attempt produced and got reviewed.
   */
  private stageOutputs(stage: WorkflowStage): ArtifactRef[] {
    const best = new Map<string, ArtifactRef>();
    if (this.defOf(stage).role === 'architect') {
      // Versions the architect registered directly for this stage (any attempt; the latest per artifact).
      const rows = this.db
        .prepare('SELECT v.artifact_id, v.version, v.path, v.sha256, a.name FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id WHERE v.stage_id = ? ORDER BY v.version')
        .all(stage.id) as { artifact_id: string; version: number; path: string; sha256: string; name: string }[];
      for (const r of rows) best.set(r.artifact_id, { artifactId: r.artifact_id, version: r.version, name: r.name, path: r.path, sha256: r.sha256 });
      return [...best.values()];
    }
    for (const t of this.stageTasks(stage)) {
      if (t.status !== 'done') continue;
      if (stage.attempt > 1 && stage.startedAt && t.updatedAt < stage.startedAt) continue;
      for (const r of t.artifactVersions) if ((best.get(r.artifactId)?.version ?? 0) < r.version) best.set(r.artifactId, r);
    }
    return [...best.values()];
  }

  /**
   * Architect: finish the current stage. Accepted only when the backend rules hold; then the stage
   * either waits at its approval gate (bound to the output versions) or completes and the next starts.
   */
  completeStage(projectId: string, agent: string, input: { summary: string; resultText?: string; options?: { label: string; description?: string; artifactIds?: string[] }[] }): WorkflowState {
    const s = this.activeState(projectId);
    if (!s) throw new HubError('no active workflow', 404);
    if (s.run.status !== 'RUNNING') throw new HubError(`workflow is ${s.run.status}`, 409);
    if (this.store.getAgent(projectId, agent).role !== 'architect') throw new HubError('only the architect completes stages', 403);
    const st = s.stages[s.run.currentIndex];
    if (!st || !ACTIVE_STAGE.includes(st.status)) throw new HubError(`the current stage is ${st?.status} — nothing to complete (already completed or waiting)`, 409);
    const def = s.run.stages[st.index];
    if (def.role === 'architect' && !this.stageOutputs(st).length && (input.resultText ?? '').trim().length < 20) {
      throw new HubError('this stage is produced by the architect: register the result files with register_artifact, or pass the stage result in result_text');
    }
    if (def.role === 'architect' && st.attempt > 1 && st.startedAt && !(input.resultText ?? '').trim() && !this.stageOutputs(st).some((r) => this.versionCreatedAt(r) >= st.startedAt!)) {
      throw new HubError(`the stage was restarted (attempt ${st.attempt}${st.comment ? `, user comment: ${st.comment}` : ''}) — register updated files (create_artifact_version) or describe the changes in result_text`);
    }
    const problem = this.readiness(st, def, input.resultText ?? '');
    if (problem) throw new HubError(`stage "${def.name}" is not ready: ${problem}`, 409);
    const outputs = this.stageOutputs(st);
    const options: StageOption[] = (input.options ?? []).map((o, i) => {
      for (const id of o.artifactIds ?? []) if (!outputs.some((r) => r.artifactId === id)) throw new HubError(`option "${o.label}": artifact ${id} is not an output of this stage`);
      return { key: `opt${i + 1}`, label: o.label, description: o.description ?? '', artifactIds: o.artifactIds ?? [] };
    });
    const resultText = [input.resultText?.trim(), input.summary.trim()].filter(Boolean).join('\n\n');
    this.setStage(st.id, { result_text: resultText, output_versions: outputs, options, chosen_option: null });

    // AUTOMATIC approval policy: the gate is closed by the hub — only here, after every rule above passed (inputs,
    // tasks accepted, required reviews approved, required outputs registered and current). Variants to choose
    // from are a decision for the owner, so a stage that offers options still waits for the owner.
    if (def.requiresApproval && this.store.getProject(projectId).approvalPolicy === 'AUTOMATIC' && !options.length) {
      const bound = this.withSha(outputs);
      const files = bound.map((r) => `- ${r.path ?? r.name ?? r.artifactId}: ${r.artifactId} v${r.version} sha256 ${r.sha256}`).join('\n');
      this.store.recordAutomaticApproval(
        projectId,
        agent,
        `Stage ${st.index + 1}/${s.run.stages.length} "${def.name}": approved automatically (policy AUTOMATIC)`,
        `${resultText}${files ? `\n\nOutputs:\n${files}` : ''}\n\nAcceptance criteria:\n${def.acceptanceCriteria || '(none)'}`,
        bound,
        st.id,
      );
      this.store.postMessage(
        projectId,
        SYSTEM,
        HUMAN,
        `✓ Этап «${def.name}» согласован автоматически (политика AUTOMATIC): все правила этапа выполнены${bound.length ? `; версии: ${bound.map((r) => `${r.path ?? r.artifactId} v${r.version}`).join(', ')}` : ''}.`,
        null,
        false,
      );
      this.finishStage(st, bound, null);
      return this.state(projectId)!;
    }

    if (def.requiresApproval) {
      this.setStage(st.id, { status: 'WAITING_APPROVAL', reason: 'ожидает согласования пользователя' });
      const boundOutputs = this.withSha(outputs);
      const files = boundOutputs.map((r) => `- ${r.path ?? r.name ?? r.artifactId}: ${r.artifactId} v${r.version}`).join('\n');
      this.store.createApproval(
        projectId,
        'stage',
        agent,
        null,
        `Stage ${st.index + 1}/${s.run.stages.length} "${def.name}": approve the result`,
        `${resultText}${files ? `\n\nOutputs:\n${files}` : ''}${options.length ? `\n\nOptions:\n${options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ''}`).join('\n')}` : ''}\n\nAcceptance criteria:\n${def.acceptanceCriteria || '(none)'}`,
        boundOutputs,
        null,
        st.id,
      );
      this.store.postMessage(projectId, SYSTEM, HUMAN, `⏸ Этап «${def.name}» ждёт вашего согласования.`, null, false);
        this.changed(projectId);
    } else {
      this.finishStage(st, outputs, null);
    }
    return this.state(projectId)!;
  }

  private finishStage(st: WorkflowStage, approved: ArtifactRef[], chosen: string | null) {
    this.setStage(st.id, { status: 'COMPLETED', approved_versions: approved, chosen_option: chosen, reason: '', completed_at: now() });
    this.changed(st.projectId);
    this.advance(st.projectId);
  }

  /** Move to the next stage that is not completed; finish the run when there is none. */
  private advance(projectId: string) {
    const s = this.activeState(projectId);
    if (!s || s.run.status !== 'RUNNING') return;
    const blocked = s.stages.find((x) => ['STALE', 'FAILED'].includes(x.status));
    if (blocked && blocked.status === 'STALE' && s.run.autoRecoverStale) {
      // Automatic recovery: re-run STALE stages one by one, in order. Each re-run goes through the normal
      // tasks, review and (if configured) the user gate; independent (non-STALE) stages are not touched.
      const why = `automatic recovery — ${blocked.reason || 'inputs changed'}`;
      this.setStage(blocked.id, { status: 'PENDING' });
      this.store.postMessage(projectId, SYSTEM, HUMAN, `↻ Автовосстановление: перезапуск устаревшего этапа «${blocked.name}» (${blocked.reason || 'изменились входные материалы'}).`, null, false);
      this.startStage(this.getStage(blocked.id), why);
      return;
    }
    if (blocked) {
      this.setRun(s.run.id, { status: 'PAUSED', current_index: blocked.index, reason: `этап «${blocked.name}» требует перезапуска (${blocked.status})` });
      this.changed(projectId);
      return;
    }
    const next = s.stages.find((x) => x.status !== 'COMPLETED' && x.status !== 'CANCELLED');
    if (!next) {
      this.setRun(s.run.id, { status: 'COMPLETED', reason: '' });
      this.store.postMessage(projectId, SYSTEM, HUMAN, `✅ Workflow «${s.run.templateName}» завершён: все ${s.stages.length} этапов выполнены.`, null, false);
      this.changed(projectId);
      return;
    }
    if (ACTIVE_STAGE.includes(next.status) || next.status === 'WAITING_APPROVAL') return;
    this.startStage(next, 'previous stage completed');
  }

  /** User decision at a stage gate. */
  decide(stageId: string, decision: 'approve' | 'changes' | 'reject', comment = '', option?: string, approvalAlreadyResolved = false): WorkflowState {
    const st = this.getStage(stageId);
    if (st.status !== 'WAITING_APPROVAL') throw new HubError(`stage is ${st.status}, not waiting for approval (already decided?)`, 409);
    const run = this.runOf(st);
    const def = run.stages[st.index];
    // The approval covers exactly the output versions: if they changed, it no longer applies.
    const stale = st.outputVersions.filter((r) => {
      try {
        return this.store.artifacts.get(r.artifactId).latestVersion !== r.version;
      } catch {
        return true;
      }
    });
    if (stale.length && decision === 'approve') {
      this.markStale(st, `материалы изменились после отправки на согласование: ${stale.map((r) => r.path ?? r.artifactId).join(', ')}`);
      throw new HubError('the stage outputs changed after submission — the approval no longer applies; the stage is STALE', 409);
    }
    if (!approvalAlreadyResolved) this.closeStageApprovals(st, decision === 'approve' ? 'approved' : 'rejected', comment || decision);
    if (decision === 'approve') {
      let approved = st.outputVersions;
      if (option) {
        const o = st.options.find((x) => x.key === option);
        if (!o) throw new HubError(`unknown option ${option}`);
        if (o.artifactIds.length) approved = st.outputVersions.filter((r) => o.artifactIds.includes(r.artifactId));
      } else if (st.options.length > 1) {
        throw new HubError('choose one of the offered options');
      }
      this.setStage(st.id, { comment });
      this.store.postMessage(st.projectId, HUMAN, this.store.architectName(st.projectId), `Stage "${def.name}" approved${option ? ` (option: ${st.options.find((o) => o.key === option)?.label})` : ''}.${comment ? `\n${comment}` : ''}`, null, false);
      this.finishStage(st, approved, option ?? null);
    } else if (decision === 'changes') {
      this.setStage(st.id, { status: 'PENDING' });
      this.startStage(this.getStage(st.id), 'the user requested changes', comment || 'changes requested');
    } else {
      this.setStage(st.id, { status: 'FAILED', reason: `отклонено пользователем${comment ? `: ${comment}` : ''}`, comment });
      this.setRun(run.id, { status: 'PAUSED', reason: `результат этапа «${def.name}» отклонён — перезапустите этап или отмените workflow` });
      this.changed(st.projectId);
    }
    return this.state(st.projectId)!;
  }

  private closeStageApprovals(st: WorkflowStage, status: 'approved' | 'rejected' | 'superseded', response: string, decidedBy: 'human' | 'system' = 'human') {
    const rows = this.db.prepare("SELECT id FROM approvals WHERE stage_id = ? AND status = 'pending'").all(st.id) as { id: string }[];
    for (const r of rows) {
      this.db.prepare('UPDATE approvals SET status = ?, response = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, response, decidedBy, now(), r.id);
      this.store.notify({ type: 'approval.updated', projectId: st.projectId, approval: this.store.getApproval(r.id) });
    }
  }

  // ---------------------------------------------------------- staleness
  private markStale(st: WorkflowStage, reason: string) {
    if (st.status === 'WAITING_APPROVAL') this.closeStageApprovals(st, 'superseded', reason, 'system');
    this.setStage(st.id, { status: 'STALE', reason });
  }

  /**
   * An artifact got a new version. If it is part of an approved / submitted stage result, that stage and
   * every stage depending on it (directly or transitively) become STALE, and the run pauses for the user.
   */
  onArtifactChanged(projectId: string, artifactId: string, version: number) {
    const s = this.activeState(projectId);
    if (!s) return;
    const sources = s.stages.filter(
      (st) => HAS_RESULT.includes(st.status) && [...st.approvedVersions, ...st.outputVersions].some((r) => r.artifactId === artifactId && r.version < version),
    );
    if (!sources.length) return;
    const staleKeys = new Set(sources.map((x) => x.key));
    // Dependents: any later stage whose inputs include a stale stage (transitively).
    for (const st of s.stages) {
      const def = s.run.stages[st.index];
      if (def.inputStages.some((k) => staleKeys.has(k))) staleKeys.add(st.key);
    }
    const ref = sources[0].approvedVersions.concat(sources[0].outputVersions).find((r) => r.artifactId === artifactId);
    let first: WorkflowStage | null = null;
    for (const st of s.stages) {
      if (!staleKeys.has(st.key) || ['PENDING', 'CANCELLED', 'STALE'].includes(st.status)) continue;
      const own = sources.some((x) => x.id === st.id);
      this.markStale(st, own ? `утверждённый материал изменён: ${ref?.path ?? artifactId} → v${version}` : `изменились входные материалы (этап «${sources[0].name}»)`);
      for (const t of this.stageTasks(st)) if (['todo', 'in_progress'].includes(t.status) && !own) this.store.cancelTask(projectId, t.id);
      first ??= st;
    }
    if (first && s.run.autoRecoverStale) {
      // Automatic recovery: the changed input is re-checked first (review + its gate, if any); dependents
      // follow automatically once it is approved. A still-active independent stage finishes first.
      const now2 = this.state(projectId)!;
      const busy = now2.stages.some((x) => ACTIVE_STAGE.includes(x.status) || x.status === 'WAITING_APPROVAL');
      this.store.postMessage(
        projectId,
        SYSTEM,
        HUMAN,
        `⚠ Изменён утверждённый материал (${ref?.path ?? artifactId} v${version}). Этапы «${now2.stages.filter((x) => x.status === 'STALE').map((x) => x.name).join('», «')}» помечены STALE и будут перепроверены автоматически по порядку (с ревью и согласованиями).`,
        null,
        false,
      );
      if (now2.run.status === 'RUNNING' && !busy) this.advance(projectId);
      else this.changed(projectId);
      return;
    }
    if (first) {
      this.setRun(s.run.id, { status: 'PAUSED', current_index: first.index, reason: `изменены утверждённые материалы — этап «${first.name}» и зависимые требуют повторной проверки` });
      this.store.postMessage(projectId, SYSTEM, HUMAN, `⚠ Изменён утверждённый материал (${ref?.path ?? artifactId} v${version}). Этапы помечены STALE, workflow приостановлен — перезапустите этап «${first.name}».`, null, false);
      this.changed(projectId);
    }
  }

  // ------------------------------------------------------ agents & wakes
  /** While the workflow waits (gate / paused / stale) agents are not started — except to answer the human. */
  allowWake(projectId: string, agentRole: Role, reason: string): boolean {
    const s = this.activeState(projectId);
    if (!s) return true;
    if (reason.startsWith('new message from human') || reason.startsWith('manual wake')) return true;
    // The result of a diagnostic tool run made before the workflow started (it touches no stage).
    if (s.run.status === 'PENDING' && reason.startsWith('diagnostic tool execution')) return true;
    if (s.run.status === 'PENDING' || s.run.status === 'PAUSED') return false;
    const cur = s.stages[s.run.currentIndex];
    if (!cur || !ACTIVE_STAGE.includes(cur.status)) return false;
    void agentRole;
    return true;
  }

  /** Project (re)started: wake the architect for the current stage instead of generic planning. Returns true if handled. */
  kick(projectId: string): boolean {
    const s = this.activeState(projectId);
    if (!s) return false;
    if (s.run.status !== 'RUNNING') return true;
    const cur = s.stages[s.run.currentIndex];
    if (cur && ACTIVE_STAGE.includes(cur.status)) {
      const def = s.run.stages[cur.index];
      const tasks = this.stageTasks(cur);
      if (!tasks.some((t) => ['todo', 'in_progress'].includes(t.status))) {
        this.store.wake(projectId, this.store.architectName(projectId), `workflow resumed: stage "${def.name}" — continue (plan tasks, review, or complete_stage)`);
      }
    }
    return true;
  }

  /**
   * After any agent turn: if the current stage's work is finished but the architect has not completed it,
   * nudge the architect (at most twice per attempt); then pause the run so a human can look.
   */
  afterTurn(projectId: string, agent: string) {
    const s = this.activeState(projectId);
    if (!s || s.run.status !== 'RUNNING') return;
    const cur = s.stages[s.run.currentIndex];
    if (!cur || !ACTIVE_STAGE.includes(cur.status)) return;
    const def = s.run.stages[cur.index];
    if (def.role === 'architect') return this.afterArchitectTurn(projectId, agent, s.run, cur, def);
    if (this.readiness(cur, def)) return;
    const arch = this.store.architectName(projectId);
    const nudges = Number(this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND agent = ? AND reason LIKE ? AND started_at >= ?").get(projectId, arch, `%stage "${def.name}": all tasks accepted%`, cur.startedAt ?? '')!.n);
    if (nudges >= 2) {
      this.setStage(cur.id, { status: 'PAUSED', reason: 'задачи этапа выполнены, но архитектор не завершил этап — проверьте и возобновите' });
      this.setRun(s.run.id, { status: 'PAUSED', reason: `этап «${def.name}» не завершён архитектором` });
      this.changed(projectId);
      return;
    }
    this.store.wake(projectId, arch, `workflow stage "${def.name}": all tasks accepted — check the acceptance criteria, then call complete_stage (or create the missing tasks)`);
  }

  /**
   * The architect finished a normal turn but its own stage is still open (no complete_stage): without this the
   * stage would silently stand still. Wake it with what is missing, at most twice per attempt; then pause the
   * stage so the human sees why. Failed turns are handled by the reliability rules (retries / pauses).
   */
  private afterArchitectTurn(projectId: string, agent: string, run: WorkflowRun, cur: WorkflowStage, def: WorkflowStageDef) {
    const arch = this.store.architectName(projectId);
    if (agent !== arch || this.store.getAgent(projectId, arch).state !== 'idle') return;
    const marker = `workflow stage "${def.name}" is yours and still open`;
    const nudges = Number(this.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND agent = ? AND reason LIKE ? AND started_at >= ?').get(projectId, arch, `%${marker}%`, cur.startedAt ?? '')!.n);
    if (nudges >= 2) {
      this.setStage(cur.id, { status: 'PAUSED', reason: 'архитектор несколько раз закончил ход, не завершив свой этап — посмотрите журнал хода (вкладка «Запуски») и возобновите' });
      this.setRun(run.id, { status: 'PAUSED', reason: `этап «${def.name}» не завершён архитектором` });
      this.store.postMessage(projectId, SYSTEM, HUMAN, `⏸ Этап «${def.name}»: архитектор закончил ход, но этап не завершил. Workflow на паузе — посмотрите журнал последнего хода.`, null, false);
      this.changed(projectId);
      return;
    }
    const problem = this.readiness(cur, def) ?? 'ready — call complete_stage';
    this.store.wake(projectId, arch, `${marker} (${problem}). Produce the result files, register them with register_artifact, then call complete_stage; if something blocks you, explain it with ask_human instead of ending the turn silently.`);
  }

  /** Workflow part of an agent's context (the current stage, its inputs and progress). */
  contextFor(projectId: string): WorkflowContext | null {
    const s = this.activeState(projectId) ?? this.state(projectId);
    if (!s) return null;
    const cur = s.stages[Math.min(s.run.currentIndex, s.stages.length - 1)];
    const def = s.run.stages[cur.index];
    const byKey = new Map(s.stages.map((x) => [x.key, x]));
    return {
      templateName: s.run.templateName,
      runStatus: s.run.status,
      index: cur.index,
      total: s.stages.length,
      stage: { ...def, id: cur.id, status: cur.status, attempt: cur.attempt, comment: cur.comment },
      inputs: def.inputStages
        .map((k) => byKey.get(k))
        .filter((x): x is WorkflowStage => !!x)
        .map((x) => ({ stage: x.name, resultText: x.resultText, versions: x.approvedVersions })),
      completed: s.stages.filter((x) => x.status === 'COMPLETED').map((x) => x.name),
    };
  }
}
