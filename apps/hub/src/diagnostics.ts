// One place to see whether the installation is healthy: hub, runner, CLIs, tools, operations, pauses, errors,
// resources, storage, backups, limits. The exported report has tokens, keys and secrets removed.
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './store.ts';
import type { Auth } from './auth.ts';
import type { BackupScheduler } from './backup.ts';
import type { StorageManager } from './storage.ts';

type Row = Record<string, any>;
const json = <T>(s: string | null | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};

/** Recent server errors (500s and watchdog problems), kept in memory. */
export class ErrorLog {
  private items: { at: string; source: string; message: string }[] = [];
  push(source: string, message: string) {
    this.items.unshift({ at: new Date().toISOString(), source, message: message.slice(0, 1000) });
    this.items.length = Math.min(this.items.length, 100);
  }
  list() {
    return this.items;
  }
}

export interface DiagnosticsDeps {
  db: DatabaseSync;
  store: Store;
  auth: Auth;
  backups: BackupScheduler;
  storage: StorageManager;
  errors: ErrorLog;
  paths: { db: string; data: string; artifacts: string; profiles: string; backups: string };
  startedAt: number;
  version: string;
}

export function diagnostics(d: DiagnosticsDeps) {
  const { db, store } = d;
  const runner = store.getRunnerStatus();
  const hbAge = runner.heartbeatAt ? Math.round((Date.now() - Date.parse(runner.heartbeatAt)) / 1000) : null;
  const projects = store.listProjects();
  const pname = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  let dbBytes = 0;
  try {
    dbBytes = statSync(d.paths.db).size + (statSync(`${d.paths.db}-wal`, { throwIfNoEntry: false })?.size ?? 0);
  } catch {}
  const storage = store.reliability.storage();
  const last = d.backups.last();
  const paid = store.tools.paidUsage();
  const limits = store.getSettingsRaw().limits;
  const agents = db.prepare('SELECT project_id, name, provider, role, state, paused_reason, pause_kind, paused_until, retry_at, fail_count, run_count, max_runs FROM agents').all() as Row[];
  const problems: string[] = [...d.auth.cfg.problems];
  if (!d.auth.runnerCredentialsConfigured()) problems.push('Нет токена runner’а — runner не сможет подключиться (npm run runner:token).');
  if (!runner.online) problems.push('Runner не подключён.');
  else if (hbAge != null && hbAge > 60) problems.push(`Нет heartbeat от runner’а ${hbAge} с.`);
  if (runner.metrics?.session === 'service') problems.push('Runner работает в служебной сессии Windows — входы CLI пользователя недоступны.');
  if (storage.level !== 'ok') problems.push(...storage.reasons);
  if (!last) problems.push('Резервных копий ещё нет.');
  else if (Date.now() - Date.parse(last.createdAt) > 3 * 24 * 3600_000) problems.push(`Последняя резервная копия старше 3 дней (${last.createdAt}).`);
  if (d.backups.lastError) problems.push(`Ошибка резервного копирования: ${d.backups.lastError}`);
  for (const [p, s] of Object.entries(runner.providers ?? {})) {
    if (s && (s as any).installed === false) problems.push(`${p}: CLI не найден на runner’е.`);
    if (s && (s as any).warning) problems.push(`${p}: ${(s as any).warning}`);
  }
  for (const a of agents.filter((x) => x.state === 'paused')) problems.push(`Агент ${a.name} (${pname(a.project_id)}) приостановлен: ${a.paused_reason}`);

  return {
    generatedAt: new Date().toISOString(),
    ok: problems.length === 0,
    problems,
    hub: {
      version: d.version,
      uptimeSec: Math.round((Date.now() - d.startedAt) / 1000),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      paths: d.paths,
      dbBytes,
      runnerCredentials: d.auth.runnerCredentialsConfigured(),
      cloudflareAccess: !!d.auth.cf,
      remoteRunner: d.auth.cfg.remoteRunner,
    },
    runner: {
      online: runner.online,
      host: runner.host,
      platform: runner.platform,
      heartbeatAt: runner.heartbeatAt ?? null,
      heartbeatAgeSec: hbAge,
      metrics: runner.metrics ?? null,
    },
    cli: Object.fromEntries(Object.entries(runner.providers ?? {}).map(([k, v]) => [k, v])),
    tools: store.tools.listTools().map((t) => ({ id: t.id, name: t.name, enabled: t.enabled, availability: t.availability, detail: t.availabilityDetail, checkedAt: t.checkedAt })),
    operations: {
      runningTurns: (db.prepare("SELECT project_id, agent, reason, started_at FROM runs WHERE status = 'running'").all() as Row[]).map((r) => ({ project: pname(r.project_id), agent: r.agent, reason: r.reason, startedAt: r.started_at })),
      queuedAgents: agents.filter((a) => a.state === 'queued').map((a) => ({ project: pname(a.project_id), agent: a.name })),
      retrying: agents.filter((a) => a.retry_at).map((a) => ({ project: pname(a.project_id), agent: a.name, retryAt: a.retry_at, failures: a.fail_count })),
      toolExecutions: store.tools.listExecutions({ status: ['QUEUED', 'RUNNING'], limit: 100 }).map((e) => ({ id: e.id, project: pname(e.projectId), tool: e.toolId, status: e.status, awaitingApproval: e.awaitingApproval, startedAt: e.startedAt })),
    },
    paused: {
      projects: projects.filter((p) => p.status === 'paused').map((p) => ({ id: p.id, name: p.name })),
      agents: agents.filter((a) => a.state === 'paused').map((a) => ({ project: pname(a.project_id), projectId: a.project_id, agent: a.name, kind: a.pause_kind, reason: a.paused_reason, until: a.paused_until })),
      tasks: (db.prepare("SELECT project_id, id, title, paused_reason FROM tasks WHERE status = 'paused'").all() as Row[]).map((t) => ({ project: pname(t.project_id), task: t.id, title: t.title, reason: t.paused_reason })),
      workflows: (db.prepare("SELECT project_id, template_name, reason FROM workflow_runs WHERE status = 'PAUSED'").all() as Row[]).map((w) => ({ project: pname(w.project_id), template: w.template_name, reason: w.reason })),
      pendingApprovals: Number((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as Row).n),
    },
    errors: {
      hub: d.errors.list().slice(0, 30),
      turns: (db.prepare("SELECT project_id, agent, failure, finished_at FROM runs WHERE status = 'error' ORDER BY finished_at DESC LIMIT 20").all() as Row[]).map((r) => ({
        project: pname(r.project_id),
        agent: r.agent,
        failure: json<{ kind?: string; detail?: string }>(r.failure, {}),
        at: r.finished_at,
      })),
      tools: store.tools.listExecutions({ status: ['FAILED', 'INTERRUPTED'], limit: 20 }).map((e) => ({ id: e.id, project: pname(e.projectId), tool: e.toolId, status: e.status, error: e.error, at: e.finishedAt })),
    },
    storage: { ...storage, thresholds: { warnFreeMb: limits.warnFreeMb, criticalFreeMb: limits.criticalFreeMb, maxProjectsMb: limits.maxProjectsMb }, projects: d.storage.projectSizes() },
    backup: { dir: d.paths.backups, last, schedule: store.getSettingsRaw().backup, lastError: d.backups.lastError },
    limits: { paid: { policy: limits.paidApproval, runsToday: paid.runs, runsPerDay: limits.paidRunsPerDay, charsToday: paid.chars, charsPerDay: limits.paidCharsPerDay, since: paid.since } },
  };
}

/** The diagnostics report with every known secret and anything token-like removed. */
export function sanitizedReport(d: DiagnosticsDeps): string {
  const report = diagnostics(d);
  const raw = d.store.getSettingsRaw();
  const secrets = [
    d.auth.cfg.adminToken,
    process.env.HUB_RUNNER_TOKEN ?? '',
    raw.elevenlabs.apiKey ?? '',
    raw.git.token ?? '',
    ...Object.values(raw.providers).flatMap((p) => [p.apiKey ?? '', p.oauthToken ?? '']),
    ...(d.db.prepare('SELECT token FROM agents').all() as Row[]).map((r) => String(r.token)),
  ].filter((s) => s && s.length >= 6);
  let text = JSON.stringify(report, null, 2);
  for (const s of secrets) text = text.split(s).join('[secret]');
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [secret]')
    .replace(/\b(sk|rnr|ghp|gho|github_pat|xox[abp]|sk-ant|sk-proj)[-_][A-Za-z0-9_-]{8,}/g, '[secret]')
    .replace(/(token|api[_-]?key|password|secret)(["'\s:=]+)([A-Za-z0-9._~+/=-]{8,})/gi, '$1$2[secret]')
    // Personal data is not needed for support: e-mail addresses (CLI login, Access identities) are masked.
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  return text;
}
