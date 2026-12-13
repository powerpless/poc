// Production tools: registry (admin) and executions. The hub validates and records; the runner executes.
//   run → QUEUED (→ waits for approval for paid tools in manual mode) → runner claims → RUNNING →
//   runner reports COMPLETED / FAILED / CANCELLED / INTERRUPTED → outputs registered as artifacts
//   (unless the stage attempt was superseded) → the requesting agent is woken (no polling by models).
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ARTIFACT_TYPES,
  HUMAN,
  SYSTEM,
  TOOL_PARAM_TYPES,
  TOOL_TERMINAL,
  normalizeProjectRelPath,
  type ArtifactIngestResult,
  type ArtifactRef,
  type ProductionTool,
  type Role,
  type ToolArg,
  type ToolExecution,
  type ToolExecutionStatus,
  type ToolParam,
} from '@agent-hub/shared';
import { BUILTIN_TOOLS, BUILTIN_TOOLS_REV, type ToolDef } from './builtin-tools.ts';
import { HubError, type Store } from './store.ts';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const json = <T>(s: string | null | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};
const ACTIVE: ToolExecutionStatus[] = ['QUEUED', 'RUNNING'];
const LOG_CAP = 256 * 1024;
const PARAM_NAME = /^[a-z][a-z0-9_]{0,40}$/;
const TOOL_ID = /^[a-z][a-z0-9_-]{1,60}$/;

export type ParamValues = Record<string, string | number | boolean>;

// ------------------------------------------------------------- validation

/** Check a tool definition from the admin API. */
export function validateToolDef(d: ToolDef): ToolDef {
  if (!TOOL_ID.test(d.id)) throw new HubError('tool id: lowercase letters, digits, "_" or "-" (2–61 chars)');
  if (d.diagnostic && d.paid) throw new HubError('a paid tool cannot be diagnostic (diagnostic tools may run before the workflow starts)');
  if (d.adapter === 'process') {
    if (!d.command.trim()) throw new HubError('command is required');
    if (/\.(bat|cmd|ps1|vbs)$/i.test(d.command.trim())) throw new HubError('.bat/.cmd/.ps1/.vbs need a shell — point to the interpreter instead (e.g. node, python) and pass the script as an argument');
    if (/[|&;<>`$\n\r]/.test(d.command)) throw new HubError('command must be a plain executable path (no shell syntax)');
  }
  const names = new Set<string>();
  for (const p of d.params) {
    if (!PARAM_NAME.test(p.name)) throw new HubError(`param "${p.name}": lowercase name (a-z, 0-9, _)`);
    if (names.has(p.name)) throw new HubError(`duplicate param "${p.name}"`);
    names.add(p.name);
    if (!(TOOL_PARAM_TYPES as readonly string[]).includes(p.type)) throw new HubError(`param "${p.name}": unknown type ${p.type}`);
    if (p.type === 'enum' && !p.enum?.length) throw new HubError(`param "${p.name}": enum values are required`);
    if (p.pattern) {
      try {
        new RegExp(p.pattern);
      } catch {
        throw new HubError(`param "${p.name}": invalid pattern`);
      }
    }
  }
  const refs = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((n) => !n.startsWith('__'));
  for (const a of d.args) {
    const parts = typeof a === 'string' ? [a] : [a.if, ...a.args.map((x) => `{${x}}`), ...a.args];
    if (typeof a !== 'string' && !names.has(a.if)) throw new HubError(`argument group refers to unknown param "${a.if}"`);
    for (const s of typeof a === 'string' ? parts : a.args) for (const n of refs(s)) if (!names.has(n)) throw new HubError(`argument "${s}" refers to unknown param "${n}"`);
  }
  for (const o of d.outputs) {
    if (!(ARTIFACT_TYPES as readonly string[]).includes(o.type)) throw new HubError(`output ${o.path}: unknown artifact type ${o.type}`);
    for (const n of refs(o.path)) if (!names.has(n)) throw new HubError(`output ${o.path} refers to unknown param "${n}"`);
  }
  if (d.stdoutTo && d.params.find((p) => p.name === d.stdoutTo)?.type !== 'output_path') throw new HubError('stdoutTo must name an output_path param');
  if (d.cwd && !normalizeProjectRelPath(d.cwd)) throw new HubError('cwd must be relative to the project directory');
  if (!d.roles.length) throw new HubError('at least one role must be allowed');
  return { ...d, timeoutSec: Math.max(1, Math.min(24 * 3600, Math.floor(d.timeoutSec))) };
}

/** Validate run parameters against the definition; apply defaults. Paths are checked again on the runner. */
export function validateParams(tool: ProductionTool, raw: Record<string, unknown>): ParamValues {
  const out: ParamValues = {};
  const known = new Set(tool.params.map((p) => p.name));
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new HubError(`unknown parameter "${k}" (allowed: ${[...known].join(', ') || 'none'})`);
  for (const p of tool.params) {
    let v = raw[p.name];
    if (v === undefined || v === null || v === '') {
      if (p.default !== undefined) v = p.default;
      else if (p.required) throw new HubError(`parameter "${p.name}" is required`);
      else continue;
    }
    out[p.name] = coerce(p, v);
  }
  return out;
}

function coerce(p: ToolParam, v: unknown): string | number | boolean {
  const bad = (why: string) => new HubError(`parameter "${p.name}": ${why}`);
  switch (p.type) {
    case 'number':
    case 'integer': {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
      if (!Number.isFinite(n)) throw bad('must be a number');
      if (p.type === 'integer' && !Number.isInteger(n)) throw bad('must be an integer');
      if (p.min !== undefined && n < p.min) throw bad(`must be ≥ ${p.min}`);
      if (p.max !== undefined && n > p.max) throw bad(`must be ≤ ${p.max}`);
      return n;
    }
    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 'false') return v === 'true';
      throw bad('must be true or false');
    case 'enum':
      if (typeof v !== 'string' || !p.enum!.includes(v)) throw bad(`must be one of ${p.enum!.join(', ')}`);
      return v;
    case 'input_path':
    case 'output_path':
    case 'output_dir': {
      if (typeof v !== 'string') throw bad('must be a path');
      const rel = normalizeProjectRelPath(v);
      if (!rel || rel === '.') throw bad('path must be relative to the project directory, without ".."');
      const top = rel.split('/')[0];
      if (top === '.git' || top === '.agent-hub') throw bad('service directories (.git, .agent-hub) are not allowed');
      if (/[\u0000-\u001f]/.test(rel)) throw bad('control characters are not allowed');
      if (p.pattern && !new RegExp(p.pattern, 'i').test(rel)) throw bad(`does not match ${p.pattern}`);
      return rel;
    }
    default: {
      if (typeof v !== 'string' && typeof v !== 'number') throw bad('must be a string');
      const s = String(v);
      if (s.length > 20_000) throw bad('too long');
      if (/[\u0000]/.test(s)) throw bad('NUL is not allowed');
      if (p.pattern && !new RegExp(p.pattern).test(s)) throw bad(`does not match ${p.pattern}`);
      return s;
    }
  }
}

/** Expand the argument template. Each entry stays ONE argv element — no shell, no word splitting. */
export function expandArgs(args: ToolArg[], values: Record<string, string | number | boolean>): string[] {
  const sub = (s: string) => s.replace(/\{(\w+)\}/g, (_, n) => (values[n] === undefined ? '' : String(values[n])));
  const out: string[] = [];
  for (const a of args) {
    if (typeof a === 'string') {
      const missing = [...a.matchAll(/\{(\w+)\}/g)].some((m) => values[m[1]] === undefined);
      if (!missing) out.push(sub(a));
    } else if (values[a.if] !== undefined && values[a.if] !== false) {
      out.push(...a.args.map(sub));
    }
  }
  return out;
}

// ----------------------------------------------------------------- engine

const toTool = (r: Row): ProductionTool => ({
  ...(json<ToolDef>(r.def, {} as ToolDef)),
  builtin: !!r.builtin,
  availability: r.availability,
  availabilityDetail: r.availability_detail,
  checkedAt: r.checked_at ?? null,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toExec = (r: Row): ToolExecution => {
  const tool = json<ProductionTool>(r.tool_snapshot, {} as ProductionTool);
  return {
    id: r.id,
    projectId: r.project_id,
    toolId: r.tool_id,
    toolName: tool.name ?? r.tool_id,
    tool,
    params: json(r.params, {}),
    requestedBy: r.requested_by,
    taskId: r.task_id ?? null,
    stageId: r.stage_id ?? null,
    stageAttempt: r.stage_attempt ?? null,
    status: r.status,
    awaitingApproval: !!r.awaiting_approval,
    cancelRequested: !!r.cancel_requested,
    registerOutputs: !!r.register_outputs,
    progress: r.progress ?? null,
    exitCode: r.exit_code ?? null,
    error: r.error,
    result: r.result,
    outputs: json(r.outputs, []),
    artifacts: json(r.artifacts, []),
    stale: !!r.stale,
    queuedAt: r.queued_at,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
  };
};

export interface RunInput {
  toolId: string;
  params: Record<string, unknown>;
  taskId?: string | null;
  registerOutputs?: boolean;
  requestId?: string | null;
  /** Run again even if an identical execution already completed in this context. */
  rerun?: boolean;
}

export class ToolEngine {
  /** Set by the server: ask the runner to ingest a project file (artifact registry). */
  ingest: ((projectId: string, path: string) => Promise<ArtifactIngestResult>) | null = null;
  private finishing = new Set<string>();

  constructor(
    private db: DatabaseSync,
    private store: Store,
  ) {
    this.ensureBuiltins();
  }

  // --------------------------------------------------------------- registry
  private ensureBuiltins() {
    for (const d of BUILTIN_TOOLS) {
      const r = this.db.prepare('SELECT builtin_rev, user_edited FROM production_tools WHERE id = ?').get(d.id) as Row | undefined;
      if (!r) {
        this.db
          .prepare('INSERT INTO production_tools (id, def, builtin, builtin_rev, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)')
          .run(d.id, JSON.stringify(d), BUILTIN_TOOLS_REV, now(), now());
      } else if (!r.user_edited && r.builtin_rev < BUILTIN_TOOLS_REV) {
        this.db.prepare('UPDATE production_tools SET def = ?, builtin_rev = ?, version = version + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(d), BUILTIN_TOOLS_REV, now(), d.id);
      }
    }
  }

  listTools(): ProductionTool[] {
    return this.db.prepare('SELECT * FROM production_tools ORDER BY builtin DESC, id').all().map(toTool);
  }

  getTool(id: string): ProductionTool {
    const r = this.db.prepare('SELECT * FROM production_tools WHERE id = ?').get(id);
    if (!r) throw new HubError(`production tool "${id}" not found`, 404);
    return toTool(r);
  }

  /** Admin only (REST). */
  createTool(d: ToolDef): ProductionTool {
    const def = validateToolDef(d);
    if (this.db.prepare('SELECT 1 FROM production_tools WHERE id = ?').get(def.id)) throw new HubError(`tool "${def.id}" already exists`, 409);
    this.db.prepare('INSERT INTO production_tools (id, def, created_at, updated_at) VALUES (?, ?, ?, ?)').run(def.id, JSON.stringify(def), now(), now());
    this.toolsChanged();
    return this.getTool(def.id);
  }

  updateTool(id: string, patch: Partial<ToolDef>): ProductionTool {
    const t = this.getTool(id);
    const { builtin, availability, availabilityDetail, checkedAt, version, createdAt, updatedAt, ...cur } = t;
    const def = validateToolDef({ ...cur, ...patch, id, adapter: t.adapter });
    this.db
      .prepare("UPDATE production_tools SET def = ?, user_edited = 1, availability = 'unknown', availability_detail = '', version = version + 1, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(def), now(), id);
    this.toolsChanged();
    return this.getTool(id);
  }

  deleteTool(id: string) {
    const t = this.getTool(id);
    if (t.builtin) throw new HubError('built-in tools cannot be deleted — disable them instead', 409);
    this.db.prepare('DELETE FROM production_tools WHERE id = ?').run(id);
    this.toolsChanged();
  }

  /** Runner: availability report. */
  setAvailability(items: { id: string; status: 'available' | 'unavailable'; detail: string }[]) {
    for (const i of items) {
      this.db.prepare('UPDATE production_tools SET availability = ?, availability_detail = ?, checked_at = ? WHERE id = ?').run(i.status, i.detail.slice(0, 500), now(), i.id);
    }
    this.store.notify({ type: 'tools.updated' });
  }

  private toolsChanged() {
    this.store.notify({ type: 'tools.updated' });
    this.store.notify({ type: 'tools.check' });
  }

  // -------------------------------------------------------------- executions
  getExecution(id: string): ToolExecution {
    const r = this.db.prepare('SELECT * FROM tool_executions WHERE id = ?').get(id);
    if (!r) throw new HubError(`tool execution ${id} not found`, 404);
    return toExec(r);
  }

  getLog(id: string): string {
    const r = this.db.prepare('SELECT log FROM tool_executions WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new HubError(`tool execution ${id} not found`, 404);
    return r.log;
  }

  listExecutions(filter: { projectId?: string; status?: ToolExecutionStatus[]; limit?: number } = {}): ToolExecution[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.projectId) (where.push('project_id = ?'), args.push(filter.projectId));
    if (filter.status?.length) (where.push(`status IN (${filter.status.map(() => '?').join(',')})`), args.push(...filter.status));
    const sql = `SELECT * FROM tool_executions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY queued_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, filter.limit ?? 200).map(toExec);
  }

  private set(id: string, patch: Record<string, unknown>) {
    const keys = Object.keys(patch);
    this.db.prepare(`UPDATE tool_executions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k] as any), id);
  }

  private changed(id: string) {
    const e = this.getExecution(id);
    this.store.notify({ type: 'tool.updated', projectId: e.projectId, execution: e });
    return e;
  }

  /**
   * Queue a run. requestedBy: agent name (role-checked) or HUMAN. Returns the execution and whether an
   * identical one (same tool, params, task and stage attempt — or the same request_id) was reused.
   */
  run(projectId: string, requestedBy: string, input: RunInput): { execution: ToolExecution; duplicate: boolean } {
    const p = this.store.getProject(projectId);
    if (p.kind !== 'production') throw new HubError('production tools work in production projects (shared working directory)', 409);
    const tool = this.getTool(input.toolId);
    if (!tool.enabled) throw new HubError(`tool "${tool.id}" is disabled by the administrator`, 403);
    if (requestedBy !== HUMAN) {
      const role: Role = this.store.getAgent(projectId, requestedBy).role;
      if (!tool.roles.includes(role)) throw new HubError(`tool "${tool.id}" is not allowed for the ${role} role`, 403);
    }
    if (tool.availability === 'unavailable') throw new HubError(`tool "${tool.id}" is unavailable on the runner: ${tool.availabilityDetail || 'not found'}`, 409);
    if (tool.adapter === 'elevenlabs_tts') {
      const el = this.store.getSettingsRaw().elevenlabs;
      if (!el.enabled || !el.apiKey) throw new HubError('ElevenLabs is disabled or has no API key in Settings — the user has not allowed paid generation', 403);
    }
    const params = validateParams(tool, input.params ?? {});
    if (tool.adapter === 'elevenlabs_tts') {
      const max = this.store.getSettingsRaw().elevenlabs.maxCharsPerRequest;
      if (String(params.text).length > max) throw new HubError(`text is longer than the per-request limit from Settings (${max} characters)`);
    }

    // Context: task and the current workflow stage attempt.
    let taskId: string | null = null;
    if (input.taskId) {
      const t = this.store.getTask(projectId, input.taskId);
      if (['done', 'cancelled'].includes(t.status)) throw new HubError(`task ${t.id} is ${t.status}`, 409);
      taskId = t.id;
    }
    let stageId: string | null = null;
    let stageAttempt: number | null = null;
    const wf = this.store.workflow.state(projectId);
    // Diagnostic tools (owner-marked, never paid) may run before the workflow starts: no stage, no tasks, no
    // registered outputs — the workflow state is not touched. Everything else still needs a started workflow.
    const diagnosticBeforeStart = !!wf && wf.run.status === 'PENDING' && requestedBy !== HUMAN && !!tool.diagnostic && !tool.paid;
    if (diagnosticBeforeStart && taskId) throw new HubError('a diagnostic run before the workflow starts belongs to no task — omit task_id', 409);
    if (wf && !diagnosticBeforeStart && ['RUNNING', 'PAUSED', 'PENDING'].includes(wf.run.status)) {
      if (requestedBy !== HUMAN) stageId = this.store.workflow.stageForNewTask(projectId); // throws while waiting / paused
      else {
        const cur = wf.stages[wf.run.currentIndex];
        if (cur && ['RUNNING', 'IN_REVIEW'].includes(cur.status)) stageId = cur.id;
      }
      if (stageId) stageAttempt = this.store.workflow.stageAttempt(stageId);
    }

    const canon = JSON.stringify(Object.keys(params).sort().map((k) => [k, params[k]]));
    const idem = createHash('sha256')
      .update(input.requestId ? `req:${input.requestId}:${stageId}:${stageAttempt}` : `${tool.id}|${canon}|${taskId}|${stageId}|${stageAttempt}`)
      .digest('hex');
    const same = this.db.prepare('SELECT * FROM tool_executions WHERE project_id = ? AND idem_key = ? ORDER BY queued_at DESC').all(projectId, idem).map(toExec);
    const active = same.find((e) => ACTIVE.includes(e.status));
    if (active) return { execution: active, duplicate: true };
    // A status check must reflect the current state: diagnostic runs never reuse an earlier result.
    const done = tool.diagnostic ? undefined : same.find((e) => e.status === 'COMPLETED' && !e.stale);
    if (done && !input.rerun) return { execution: done, duplicate: true };

    const id = `tx_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    // Paid operations: policy and daily limits from Settings, independent of the autonomy mode.
    const approvalReason = tool.paid ? this.paidApprovalReason(tool, params) : '';
    const needsApproval = !!approvalReason;
    const register = diagnosticBeforeStart ? false : (input.registerOutputs ?? true);
    this.db
      .prepare(
        `INSERT INTO tool_executions (id, project_id, tool_id, tool_snapshot, params, requested_by, task_id, stage_id, stage_attempt, idem_key, status, awaiting_approval, register_outputs, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?)`,
      )
      .run(id, projectId, tool.id, JSON.stringify(tool), JSON.stringify(params), requestedBy, taskId, stageId, stageAttempt, idem, needsApproval ? 1 : 0, register ? 1 : 0, now());
    if (needsApproval) {
      const a = this.store.createApproval(
        projectId,
        'tool',
        requestedBy,
        taskId,
        `Paid operation: ${tool.name}`,
        `${requestedBy} wants to run "${tool.name}" (paid). Approval needed: ${approvalReason}.\nParameters:\n${Object.entries(params)
          .map(([k, v]) => `- ${k}: ${String(v).slice(0, 500)}`)
          .join('\n')}`,
      );
      this.db.prepare('UPDATE approvals SET tool_execution_id = ? WHERE id = ?').run(id, a.id);
    } else {
      this.store.notify({ type: 'tool.dispatch', projectId, executionId: id });
    }
    return { execution: this.changed(id), duplicate: false };
  }

  /** Real usage of paid tools today (runs started or approved, ElevenLabs characters actually requested). */
  paidUsage(): { runs: number; chars: number; since: string } {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const since = start.toISOString();
    let runs = 0;
    let chars = 0;
    for (const r of this.db.prepare("SELECT tool_snapshot, params FROM tool_executions WHERE queued_at >= ? AND awaiting_approval = 0 AND status <> 'CANCELLED'").all(since) as Row[]) {
      const t = json<ProductionTool>(r.tool_snapshot, {} as ProductionTool);
      if (!t.paid) continue;
      runs++;
      if (t.adapter === 'elevenlabs_tts') chars += String(json<Record<string, unknown>>(r.params, {}).text ?? '').length;
    }
    return { runs, chars, since };
  }

  /** Why this paid run needs the user's approval ('' = it may run). */
  private paidApprovalReason(tool: ProductionTool, params: ParamValues): string {
    const lim = this.store.getSettingsRaw().limits;
    if (lim.paidApproval === 'always') return 'политика: каждая платная операция согласуется пользователем';
    const u = this.paidUsage();
    if (u.runs + 1 > lim.paidRunsPerDay) return `дневной лимит платных запусков исчерпан (${u.runs} из ${lim.paidRunsPerDay})`;
    const chars = tool.adapter === 'elevenlabs_tts' ? String(params.text ?? '').length : 0;
    if (chars && u.chars + chars > lim.paidCharsPerDay) return `дневной лимит символов ElevenLabs: использовано ${u.chars} из ${lim.paidCharsPerDay}, запрошено ${chars}`;
    return '';
  }

  /** Existing approvals: approve → dispatch, reject → cancelled. */
  onApprovalDecision(executionId: string | null | undefined, ok: boolean, response: string) {
    if (!executionId) return;
    const e = this.getExecution(executionId);
    if (e.status !== 'QUEUED' || !e.awaitingApproval) return;
    if (ok) {
      this.set(e.id, { awaiting_approval: 0 });
      this.changed(e.id);
      this.store.notify({ type: 'tool.dispatch', projectId: e.projectId, executionId: e.id });
    } else {
      this.set(e.id, { awaiting_approval: 0, status: 'CANCELLED', error: `отклонено пользователем${response ? `: ${response}` : ''}`, finished_at: now() });
      this.changed(e.id);
      this.notifyRequester(this.getExecution(e.id));
    }
  }

  /** Same tool, params, task and requester again (interrupted render, transient failure). */
  retry(id: string) {
    const e = this.getExecution(id);
    if (!['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(e.status)) throw new HubError(`only failed, interrupted or cancelled executions can be retried (this one is ${e.status})`, 409);
    return this.run(e.projectId, e.requestedBy, { toolId: e.toolId, params: e.params, taskId: e.taskId, registerOutputs: e.registerOutputs, rerun: true });
  }

  /** Cancel: queued → cancelled at once; running → the runner kills the process tree and reports. */
  cancel(id: string, by: string): ToolExecution {
    const e = this.getExecution(id);
    if (TOOL_TERMINAL.includes(e.status)) throw new HubError(`execution is already ${e.status}`, 409);
    if (by !== HUMAN) {
      const role = this.store.getAgent(e.projectId, by).role;
      if (by !== e.requestedBy && role !== 'architect') throw new HubError('only the requesting agent, the architect or the user can cancel it', 403);
    }
    if (e.status === 'QUEUED') {
      this.set(id, { status: 'CANCELLED', cancel_requested: 1, error: `отменено (${by})`, finished_at: now() });
      for (const r of this.db.prepare("SELECT id FROM approvals WHERE tool_execution_id = ? AND status = 'pending'").all(id) as Row[]) {
        this.db.prepare("UPDATE approvals SET status = 'superseded', response = ? WHERE id = ?").run('execution cancelled', r.id);
        this.store.notify({ type: 'approval.updated', projectId: e.projectId, approval: this.store.getApproval(r.id) });
      }
      this.store.notify({ type: 'tool.cancel', projectId: e.projectId, executionId: id });
      return this.changed(id);
    }
    this.set(id, { cancel_requested: 1 });
    this.store.notify({ type: 'tool.cancel', projectId: e.projectId, executionId: id });
    return this.changed(id);
  }

  // ------------------------------------------------------------- runner side
  /** Runner: what to (re)consider after connecting — queued (not awaiting approval) and running. */
  activeForRunner(): ToolExecution[] {
    return this.listExecutions({ status: ACTIVE, limit: 1000 }).reverse();
  }

  /** Runner claims a queued execution (atomic: protects against duplicate starts). */
  claim(id: string): ToolExecution {
    const r = this.db.prepare("UPDATE tool_executions SET status = 'RUNNING', started_at = ? WHERE id = ? AND status = 'QUEUED' AND awaiting_approval = 0 AND cancel_requested = 0").run(now(), id);
    if (!Number(r.changes)) throw new HubError('execution is not claimable (already started, cancelled or waiting for approval)', 409);
    return this.changed(id);
  }

  appendLog(id: string, chunk: string, progress?: number | null) {
    const e = this.getExecution(id);
    if (TOOL_TERMINAL.includes(e.status)) return;
    const cur = this.getLog(id);
    let log = cur + chunk + (chunk.endsWith('\n') ? '' : '\n');
    if (log.length > LOG_CAP) log = '…(начало лога обрезано)\n' + log.slice(log.length - LOG_CAP);
    this.set(id, { log, ...(progress != null ? { progress: Math.max(0, Math.min(1, progress)) } : {}) });
    this.changed(id);
  }

  /** Runner reports the end. Idempotent: a terminal execution is not changed again. */
  async finish(id: string, r: { status: ToolExecutionStatus; exitCode?: number | null; error?: string; result?: string; outputs?: { path: string; size: number }[] }) {
    const e = this.getExecution(id);
    if (TOOL_TERMINAL.includes(e.status)) return e;
    if (!TOOL_TERMINAL.includes(r.status)) throw new HubError('finish needs a terminal status');
    const status: ToolExecutionStatus = e.cancelRequested && r.status !== 'COMPLETED' ? 'CANCELLED' : r.status;
    if (this.finishing.has(id)) return e; // duplicate report while registering
    this.finishing.add(id);
    try {
      const stale = this.isStale(e);
      const outputs = (r.outputs ?? []).slice(0, 2000);
      // Artifacts are registered BEFORE the terminal status is published, so COMPLETED always carries them.
      let refs: ArtifactRef[] = [];
      if (status === 'COMPLETED' && e.registerOutputs && !stale) {
        refs = await this.registerOutputs({ ...e, outputs }).catch((err) => {
          this.appendLogForce(id, `⚠ регистрация артефактов: ${(err as Error).message}`);
          return [] as ArtifactRef[];
        });
      }
      this.set(id, {
        status,
        exit_code: r.exitCode ?? null,
        error: (r.error ?? '').slice(0, 4000),
        result: (r.result ?? '').slice(0, 64 * 1024),
        outputs: JSON.stringify(outputs),
        artifacts: JSON.stringify(refs),
        progress: status === 'COMPLETED' ? 1 : e.progress,
        stale: stale ? 1 : 0,
        finished_at: now(),
      });
      const done = this.changed(id);
      this.notifyRequester(done);
      return done;
    } finally {
      this.finishing.delete(id);
    }
  }

  private appendLogForce(id: string, line: string) {
    this.set(id, { log: (this.getLog(id) + line + '\n').slice(-LOG_CAP) });
  }

  /** The stage attempt the run belonged to was superseded (restart / changes / stale / completed). */
  private isStale(e: ToolExecution): boolean {
    if (!e.stageId) return false;
    try {
      const st = this.store.workflow.getStage(e.stageId);
      return st.attempt !== e.stageAttempt || !['RUNNING', 'IN_REVIEW'].includes(st.status);
    } catch {
      return true;
    }
  }

  /** Register output files as artifacts (new artifact or new version) — NOT approved: review stays as is. */
  private async registerOutputs(e: ToolExecution): Promise<ArtifactRef[]> {
    if (!this.ingest) return [];
    const refs: ArtifactRef[] = [];
    const specs = e.tool.outputs.filter((o) => o.register);
    for (const out of e.outputs) {
      const spec = specs.find((s) => matchesSpec(s.path, e.params, out.path));
      if (!spec) continue;
      const author = e.requestedBy === HUMAN ? HUMAN : e.requestedBy;
      const file = await this.ingestWithRetry(e.projectId, out.path);
      const existing = this.store.artifacts.findByPath(e.projectId, file.path);
      const note = `${e.toolName} (${e.id})`;
      if (existing) {
        this.store.assertArtifactEditable(e.projectId, existing.id);
        const r = this.store.artifacts.addVersion(existing.id, { author, taskId: e.taskId, note }, file);
        if (!r.unchanged) this.store.onArtifactVersionCreated(e.projectId, existing.id, r.version.version);
        refs.push(this.store.artifacts.ref(r.artifact, r.version));
      } else {
        const r = this.store.artifacts.register(e.projectId, { name: file.path.split('/').pop()!, type: spec.type, author, taskId: e.taskId, note, description: `Результат инструмента ${e.toolName}` }, file);
        refs.push(this.store.artifacts.ref(r.artifact, r.version));
      }
    }
    return refs;
  }

  /** The runner may report over HTTP before its socket is back (e.g. right after a hub restart): wait for it. */
  private async ingestWithRetry(projectId: string, path: string): Promise<ArtifactIngestResult> {
    for (let i = 0; ; i++) {
      try {
        return await this.ingest!(projectId, path);
      } catch (err) {
        const offline = err instanceof HubError && (err.status === 409 || err.status === 503) && /runner/i.test(err.message);
        if (!offline || i >= 60) throw err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  /** Event-driven: a message to the requester and a wake-up (only for current, non-stale runs). */
  /**
   * Agents waiting for a result inside their own MCP call (run_production_tool with wait_timeout_seconds).
   * Node runs one callback at a time, so a result is handed either to the waiter or to the normal notification
   * (chat message + wake) — never both, never neither.
   */
  private syncWaiters = new Map<string, (e: ToolExecution) => void>();

  /**
   * Wait up to `timeoutMs` for an execution to finish. `delivered` — the result goes back in the caller's MCP
   * call and no message / wake is created for it. Otherwise (timeout, client gone, already finished, waiting for
   * a paid-operation permission) the existing asynchronous path applies; the tool is never started again.
   */
  waitForResult(id: string, timeoutMs: number, signal?: AbortSignal): Promise<{ execution: ToolExecution; delivered: boolean }> {
    const cur = this.getExecution(id);
    if (!ACTIVE.includes(cur.status) || cur.awaitingApproval || this.syncWaiters.has(id) || timeoutMs <= 0) return Promise.resolve({ execution: cur, delivered: false });
    return new Promise((resolve) => {
      let finished = false;
      const giveUp = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (this.syncWaiters.get(id) === deliver) this.syncWaiters.delete(id);
        resolve({ execution: this.getExecution(id), delivered: false });
      };
      const deliver = (e: ToolExecution) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ execution: e, delivered: true });
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.syncWaiters.set(id, deliver);
    });
  }

  private notifyRequester(e: ToolExecution) {
    const waiter = this.syncWaiters.get(e.id);
    if (waiter) {
      this.syncWaiters.delete(e.id);
      // Delivered in the agent's own call — only while that agent's turn is still running (otherwise the call is gone).
      const live = e.requestedBy !== HUMAN && (() => {
        try {
          return this.store.getAgent(e.projectId, e.requestedBy).state === 'running';
        } catch {
          return false;
        }
      })();
      if (live) {
        this.appendLogForce(e.id, '— result delivered in the requesting agent’s MCP call (no wake-up)');
        waiter(e);
        return;
      }
    }
    const summary =
      `Tool execution ${e.id} (${e.toolName}) finished: ${e.status}` +
      (e.error ? ` — ${e.error}` : '') +
      (e.artifacts.length ? `\nArtifacts: ${e.artifacts.map((a) => `${a.path} (${a.artifactId} v${a.version})`).join(', ')}` : e.outputs.length ? `\nOutputs: ${e.outputs.slice(0, 20).map((o) => o.path).join(', ')}${e.outputs.length > 20 ? ' …' : ''}` : '') +
      (e.stale ? '\n(stale: the stage attempt it was started for has been superseded — outputs were not registered)' : '') +
      (e.status === 'COMPLETED' && !e.stale ? '\nThe result is not approved automatically — review / submit it as usual.' : '');
    const to = e.requestedBy === HUMAN ? HUMAN : e.requestedBy;
    this.store.postMessage(e.projectId, SYSTEM, to, summary, e.taskId, false);
    if (e.requestedBy !== HUMAN && !e.stale) {
      const p = this.store.getProject(e.projectId);
      // A diagnostic run before the workflow starts has no stage: its own wake reason (allowed while the workflow is PENDING).
      const prefix = e.tool.diagnostic && !e.stageId ? 'diagnostic tool execution' : 'tool execution';
      if (p.status === 'running') this.store.wake(e.projectId, e.requestedBy, `${prefix} ${e.id} (${e.toolName}) finished: ${e.status} — see get_tool_execution`);
    }
  }
}

/** Does an output file match an output spec template ("{out_dir}/frame_*.{format}")? */
export function matchesSpec(template: string, params: Record<string, unknown>, path: string): boolean {
  const filled = template.replace(/\{(\w+)\}/g, (_, n) => (params[n] === undefined ? '\u0000' : String(params[n])));
  if (filled.includes('\u0000')) return false;
  const re = new RegExp('^' + filled.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
  return re.test(path);
}
