// Reliability: what happens when an agent turn fails, per-agent run limits, task duration limits and the
// storage level. Decisions are made here (the runner only classifies failures):
//   cli_limit  → agent paused; continues automatically when the CLI-reported reset time passes (else: by the user)
//   cli_auth   → agent paused until the user logs in again and presses "Continue"
//   disk       → agent paused; continues automatically when free space is back above the critical threshold
//   network / crash / timeout → retried with backoff (30 s · 2^n, ≤ 10 min) up to the project's maxTechRetries,
//                then paused (tech_errors)
// A paused agent is never started (wake is ignored) until it continues. Nothing that succeeded is redone:
// a retry re-runs the turn with the same wake reasons, and tasks / tool runs are idempotent on the hub.
import type { DatabaseSync } from 'node:sqlite';
import { statfs } from 'node:fs/promises';
import { HUMAN, SYSTEM, type Agent, type AgentPauseKind, type TurnFailure } from '@agent-hub/shared';
import { HubError, type Store } from './store.ts';

const now = () => new Date().toISOString();
const PROVIDER_LABEL: Record<string, string> = { codex: 'Codex CLI', claude: 'Claude Code' };

export interface StorageLevel {
  level: 'ok' | 'warn' | 'critical';
  reasons: string[];
  runner: { freeMb: number; totalMb: number; path: string } | null;
  hub: { freeMb: number; totalMb: number; path: string } | null;
  projectsMb: number | null;
}

export class Reliability {
  private hubDisk: StorageLevel['hub'] = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: DatabaseSync,
    private store: Store,
    private dataDir: string,
  ) {}

  start(intervalMs = Number(process.env.HUB_WATCHDOG_MS ?? 15_000)) {
    void this.refreshHubDisk();
    this.timer = setInterval(() => {
      void this.refreshHubDisk();
      try {
        this.tick();
      } catch (e) {
        console.error('[hub] watchdog:', (e as Error).message);
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private set(projectId: string, name: string, cols: Record<string, unknown>) {
    for (const [k, v] of Object.entries(cols)) this.db.prepare(`UPDATE agents SET ${k} = ? WHERE project_id = ? AND name = ?`).run(v as any, projectId, name);
    this.store.notify({ type: 'agent.updated', projectId, agent: this.store.getAgent(projectId, name) });
  }

  // ----------------------------------------------------------------- pause

  pauseAgent(projectId: string, name: string, kind: AgentPauseKind, reason: string, until: string | null = null) {
    this.set(projectId, name, { state: 'paused', pause_kind: kind, paused_reason: reason, paused_until: until, retry_at: null });
    this.store.postMessage(projectId, SYSTEM, HUMAN, `⏸ Агент ${this.store.getAgent(projectId, name).displayName || name} приостановлен: ${reason}`, null, false);
  }

  /** User (or automatic continuation): clear the pause, reset the counters that caused it, wake if there is work. */
  resumeAgent(projectId: string, name: string, why = 'продолжено пользователем') {
    const a = this.store.getAgent(projectId, name);
    if (a.state !== 'paused' && !a.retryAt && !a.failCount) throw new HubError('agent is not paused', 409);
    this.set(projectId, name, {
      state: 'idle',
      pause_kind: '',
      paused_reason: '',
      paused_until: null,
      retry_at: null,
      fail_count: 0,
      ...(a.pauseKind === 'run_limit' ? { run_count: 0 } : {}),
    });
    this.store.postMessage(projectId, SYSTEM, HUMAN, `▶ Агент ${a.displayName || name}: ${why}.`, null, false);
    const last = this.lastRunReason(projectId, name);
    this.store.wake(projectId, name, `resumed (${why})${last ? ` — previous wake: ${last}` : ''}`);
    return this.store.getAgent(projectId, name);
  }

  private lastRunReason(projectId: string, name: string): string {
    const r = this.db.prepare('SELECT reason FROM runs WHERE project_id = ? AND agent = ? ORDER BY started_at DESC LIMIT 1').get(projectId, name) as { reason: string } | undefined;
    return r?.reason.replace(/^(retry after a technical error[^:]*: |resumed \([^)]*\) — previous wake: )+/, '') ?? '';
  }

  // ------------------------------------------------------------- run gates

  /** Before a turn starts. Returns a reason when it must not run. */
  beforeRun(projectId: string, name: string): string | null {
    const a = this.store.getAgent(projectId, name);
    if (a.state === 'paused') return a.pausedReason || 'agent is paused';
    if (a.maxRuns != null && a.runCount >= a.maxRuns) {
      this.pauseAgent(projectId, name, 'run_limit', `достигнут лимит запусков агента (${a.maxRuns}). Нажмите «Продолжить», чтобы разрешить ещё ${a.maxRuns}.`);
      return 'run limit';
    }
    this.db.prepare('UPDATE agents SET run_count = run_count + 1 WHERE project_id = ? AND name = ?').run(projectId, name);
    return null;
  }

  /** After a turn. Returns the agent state to set (or null to keep the store's default). */
  afterRun(projectId: string, name: string, status: 'ok' | 'error', failure: TurnFailure | null, reason: string): Agent['state'] | null {
    const a = this.store.getAgent(projectId, name);
    if (status === 'ok') {
      if (a.failCount || a.retryAt) this.set(projectId, name, { fail_count: 0, retry_at: null });
      return null;
    }
    const f = failure ?? { kind: 'crash', detail: 'turn failed' };
    const cli = PROVIDER_LABEL[a.provider] ?? a.provider;
    if (f.kind === 'cli_limit') {
      const until = f.retryAfterSec ? new Date(Date.now() + f.retryAfterSec * 1000).toISOString() : null;
      this.pauseAgent(
        projectId,
        name,
        'cli_limit',
        `исчерпан лимит ${cli}${f.detail ? ` («${f.detail}»)` : ''}. ${until ? `Продолжение автоматически после ${new Date(until).toLocaleString()}` : 'Время сброса неизвестно — нажмите «Продолжить», когда лимит восстановится'}.`,
        until,
      );
      return 'paused';
    }
    if (f.kind === 'model') {
      this.pauseAgent(
        projectId,
        name,
        'model',
        `модель недоступна в вашем тарифе ${cli}${f.detail ? ` («${f.detail}»)` : ''}. Выберите другую модель («⚙ настроить» агента → «Модель», или «Настройки» → ${cli} → «Модель по умолчанию») и нажмите «Продолжить».`,
      );
      return 'paused';
    }
    if (f.kind === 'cli_auth') {
      this.pauseAgent(projectId, name, 'cli_auth', `авторизация ${cli} недействительна${f.detail ? ` («${f.detail}»)` : ''}. Войдите заново (Настройки → ${cli}) и нажмите «Продолжить».`);
      return 'paused';
    }
    if (f.kind === 'disk') {
      this.pauseAgent(projectId, name, 'disk', `недостаточно места на диске${f.detail ? ` («${f.detail}»)` : ''}. Продолжение автоматически, когда место освободится (см. «Диагностика → Хранилище»).`);
      return 'paused';
    }
    // Technical: retry with backoff, then pause.
    const p = this.store.getProject(projectId);
    const n = a.failCount + 1;
    if (n > p.maxTechRetries) {
      this.set(projectId, name, { fail_count: n });
      this.pauseAgent(projectId, name, 'tech_errors', `${n} технических ошибок подряд (лимит повторов ${p.maxTechRetries}). Последняя: ${KIND_LABEL[f.kind]}${f.detail ? ` — ${f.detail}` : ''}.`);
      return 'paused';
    }
    const delay = Math.min(10 * 60, 30 * 2 ** (n - 1)) * Number(process.env.HUB_RETRY_SCALE ?? 1);
    this.set(projectId, name, { fail_count: n, retry_at: new Date(Date.now() + delay * 1000).toISOString() });
    this.retryReason.set(`${projectId}/${name}`, `retry after a technical error (${KIND_LABEL[f.kind]}, attempt ${n}/${p.maxTechRetries}): ${reason.replace(/^(retry after a technical error \([^)]*\): )+/, '')}`);
    return 'error';
  }

  private retryReason = new Map<string, string>();

  // --------------------------------------------------------------- watchdog

  tick() {
    const nowIso = now();
    // Scheduled technical retries.
    for (const r of this.db.prepare("SELECT project_id, name FROM agents WHERE retry_at IS NOT NULL AND retry_at <= ? AND state <> 'paused'").all(nowIso) as any[]) {
      this.set(r.project_id, r.name, { retry_at: null });
      const why = this.retryReason.get(`${r.project_id}/${r.name}`) ?? `retry after a technical error: ${this.lastRunReason(r.project_id, r.name)}`;
      this.retryReason.delete(`${r.project_id}/${r.name}`);
      this.store.wake(r.project_id, r.name, why);
    }
    // CLI limit reset reached → continue.
    for (const r of this.db.prepare("SELECT project_id, name FROM agents WHERE state = 'paused' AND pause_kind = 'cli_limit' AND paused_until IS NOT NULL AND paused_until <= ?").all(nowIso) as any[]) {
      this.resumeAgent(r.project_id, r.name, 'лимит CLI восстановлен — продолжено автоматически');
    }
    // Free space back → continue.
    if (this.storage().level !== 'critical') {
      for (const r of this.db.prepare("SELECT project_id, name FROM agents WHERE state = 'paused' AND pause_kind = 'disk'").all() as any[]) {
        this.resumeAgent(r.project_id, r.name, 'место на диске освободилось — продолжено автоматически');
      }
    }
    // Task duration limits.
    for (const p of this.db.prepare('SELECT id, max_task_minutes FROM projects WHERE max_task_minutes > 0').all() as any[]) {
      const limitMs = p.max_task_minutes * Number(process.env.HUB_MINUTE_MS ?? 60_000);
      for (const t of this.db
        .prepare("SELECT id, title, started_at FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress', 'review') AND started_at IS NOT NULL")
        .all(p.id) as any[]) {
        if (Date.now() - Date.parse(t.started_at) > limitMs) this.store.pauseTaskForDuration(p.id, t.id, p.max_task_minutes);
      }
    }
  }

  // ---------------------------------------------------------------- storage

  private async refreshHubDisk() {
    try {
      const st = await statfs(this.dataDir);
      this.hubDisk = { path: this.dataDir, freeMb: Math.round((st.bavail * st.bsize) / 1048576), totalMb: Math.round((st.blocks * st.bsize) / 1048576) };
    } catch {
      this.hubDisk = null;
    }
  }

  /** Free space of the runner workspace and the hub data directory against the thresholds; project quota. */
  storage(): StorageLevel {
    const lim = this.store.getSettingsRaw().limits;
    const m = this.store.getRunnerStatus().metrics;
    const runner = m?.disk ? { freeMb: m.disk.freeMb, totalMb: m.disk.totalMb, path: m.disk.path } : null;
    const projectsMb = m?.projects ? Math.round(m.projects.reduce((n, p) => n + p.bytes, 0) / 1048576) : null;
    const reasons: string[] = [];
    let level: StorageLevel['level'] = 'ok';
    const check = (what: string, d: { freeMb: number } | null) => {
      if (!d) return;
      if (d.freeMb < lim.criticalFreeMb) {
        level = 'critical';
        reasons.push(`${what}: свободно ${d.freeMb} МБ < критического порога ${lim.criticalFreeMb} МБ`);
      } else if (d.freeMb < lim.warnFreeMb) {
        if (level === 'ok') level = 'warn';
        reasons.push(`${what}: свободно ${d.freeMb} МБ < порога предупреждения ${lim.warnFreeMb} МБ`);
      }
    };
    check('диск runner’а', runner);
    check('диск хаба', this.hubDisk);
    if (lim.maxProjectsMb > 0 && projectsMb != null && projectsMb > lim.maxProjectsMb) {
      level = 'critical';
      reasons.push(`проекты занимают ${projectsMb} МБ > лимита ${lim.maxProjectsMb} МБ`);
    }
    return { level, reasons, runner, hub: this.hubDisk, projectsMb };
  }
}

const KIND_LABEL: Record<string, string> = { network: 'сеть недоступна', crash: 'аварийное завершение CLI', timeout: 'превышено время хода', cli_limit: 'лимит CLI', cli_auth: 'авторизация CLI', model: 'модель недоступна', disk: 'нет места' };
