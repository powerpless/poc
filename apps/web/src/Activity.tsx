// Agents block: one row per agent with everything about it — role / provider, live status (working with a timer
// and the latest meaningful action, queued, paused, idle since when), and its buttons (log, wake / continue,
// settings). Plus a warning when a running workflow stage has nobody working on it (unless it is waiting for
// the human's decision — then that is said instead).
import { useEffect, useRef, useState } from 'react';
import type { Agent, Run, Task, WorkflowState } from '@agent-hub/shared';
import { Icon } from './Icon.tsx';

const ACTIVE_STAGE = ['RUNNING', 'IN_REVIEW'];

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const dur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h ? `${h} ч ${m % 60} мин` : m ? `${m}:${String(s % 60).padStart(2, '0')}` : `${s} с`;
};
const ago = (iso: string, now: number) => {
  const m = Math.floor((now - Date.parse(iso)) / 60000);
  return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : m < 1440 ? `${Math.floor(m / 60)} ч назад` : new Date(iso).toLocaleDateString();
};
/** Lines of a turn log (the runner already summarises CLI events into short lines). */
const logLines = (log: string) =>
  log
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
/** Technical lines (session start, token counters, turn totals) — kept in the log, not shown as "the last action". */
const TECHNICAL = /^(▶ |• session started|— (turn done|success|error|done)|— \w+(_\w+)*( \(error\))?, \d+ turns|\(in \d+ \/ out \d+)/;
const lastAction = (lines: string[]) => [...lines].reverse().find((l) => !TECHNICAL.test(l)) ?? '';
const clean = (l: string) => l.replace(/^💬\s*/, '');

export function AgentsPanel({
  agents,
  runs,
  tasks,
  workflow,
  projectRunning,
  runnerOnline,
  pendingDecisions,
  labels,
  editing,
  onEdit,
  onWake,
  onResume,
}: {
  agents: Agent[];
  runs: Run[];
  tasks: Task[];
  workflow: WorkflowState | null;
  projectRunning: boolean;
  runnerOnline: boolean;
  pendingDecisions: number;
  labels: Record<string, string>;
  editing: string | null;
  onEdit: (name: string | null) => void;
  onWake: (agent: string) => void;
  onResume: (agent: string) => void;
}) {
  const now = useNow();
  const [openLog, setOpenLog] = useState<string | null>(null);
  const lastOf = (name: string) => runs.filter((r) => r.agent === name).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];

  const cur = workflow && workflow.run.status === 'RUNNING' ? workflow.stages[workflow.run.currentIndex] : null;
  const curDef = cur && workflow ? workflow.run.stages[cur.index] : null;
  const busy = agents.some((a) => a.state === 'running' || a.state === 'queued') || runs.some((r) => r.status === 'running');
  const stageIdle = !!(projectRunning && cur && curDef && ACTIVE_STAGE.includes(cur.status) && !busy);
  const architect = agents.find((a) => a.role === 'architect');
  const executor = agents.find((a) => a.role === 'executor');
  const wakeTarget = curDef?.role === 'architect' || !tasks.some((t) => t.stageId === cur?.id && ['todo', 'in_progress'].includes(t.status)) ? architect : executor;
  const lastResp = wakeTarget ? lastOf(wakeTarget.name) : undefined;

  return (
    <section className="agents-panel">
      {agents.map((a) => {
        const r = lastOf(a.name);
        const running = r?.status === 'running' || a.state === 'running';
        const lines = r ? logLines(r.log) : [];
        const last = clean(lastAction(lines));
        const custom = !!(a.instructions || a.responsibilities !== null);
        return (
          <div key={a.id} className={`agent-row ${running ? 'running' : a.state} ${editing === a.name ? 'editing' : ''}`}>
            <span className="activity-dot" />
            <div className="agent-id">
              <strong title={a.displayName ? `адрес: ${a.name}` : undefined}>{labels[a.name] ?? a.name}</strong>
              <span className="muted small">
                {a.role === 'architect' ? 'архитектор' : 'исполнитель'} · {a.provider}
                {a.model ? ` · ${a.model}` : ''}
                {custom ? ' · свои инструкции' : ''}
              </span>
            </div>
            <div className="agent-status">
              {running && r ? (
                <>
                  <span className="activity-state">работает {dur(now - Date.parse(r.startedAt))}</span>
                  <span className="activity-last" title={last}>
                    {last || 'запуск CLI…'}
                  </span>
                </>
              ) : a.state === 'queued' ? (
                <span className={`activity-state ${runnerOnline ? '' : 'warn-text'}`}>{runnerOnline ? 'в очереди — ход вот-вот начнётся' : 'в очереди, но runner не подключён — ход не начнётся'}</span>
              ) : a.state === 'paused' ? (
                <span className="activity-state warn-text" title={a.pausedReason}>
                  на паузе — {a.pausedReason || 'см. журнал'}
                </span>
              ) : r ? (
                <>
                  <span className="activity-state">
                    {r.status === 'error' ? 'ошибка в последнем ходе' : 'ждёт'} · {ago(r.finishedAt ?? r.startedAt, now)}
                  </span>
                  {last && (
                    <span className="activity-last muted" title={last}>
                      {last}
                    </span>
                  )}
                </>
              ) : (
                <span className="activity-state muted">ещё не запускался</span>
              )}
              {a.retryAt && a.state !== 'paused' && (
                <span className="small warn-text" title={`Технических ошибок подряд: ${a.failCount}`}>
                  повтор в {new Date(a.retryAt).toLocaleTimeString()}
                </span>
              )}
            </div>
            <div className="agent-actions">
              {a.maxRuns != null && (
                <span className="small muted" title="Запусков с последнего продолжения / лимит агента">
                  {a.runCount}/{a.maxRuns}
                </span>
              )}
              {r && (
                <button className="ghost small" aria-expanded={openLog === a.name} onClick={() => setOpenLog(openLog === a.name ? null : a.name)} title="Журнал текущего / последнего хода">
                  журнал <Icon name={openLog === a.name ? 'up' : 'down'} size={12} />
                </button>
              )}
              {a.state === 'paused' ? (
                <button className="small primary" onClick={() => onResume(a.name)} title={a.pausedReason}>
                  <Icon name="play" size={12} /> Продолжить
                </button>
              ) : (
                <button className="ghost small" onClick={() => onWake(a.name)} disabled={!projectRunning || running} title={projectRunning ? 'Запустить ход агента сейчас' : 'Проект на паузе'}>
                  разбудить
                </button>
              )}
              <button className="icon-btn" aria-expanded={editing === a.name} onClick={() => onEdit(editing === a.name ? null : a.name)} title="Настройки агента: имя, роль, обязанности, инструкции, модель">
                <Icon name="sliders" size={15} />
              </button>
            </div>
            {openLog === a.name && r && <LiveLog lines={lines} reason={r.reason} />}
          </div>
        );
      })}
      {stageIdle && cur && pendingDecisions > 0 && (
        <div className="stall info">
          <Icon name="info" size={16} />
          <div>Этап «{cur.name}» ждёт вашего решения — см. блок «Нужно ваше решение» выше.</div>
        </div>
      )}
      {stageIdle && cur && pendingDecisions === 0 && (
        <div className="stall">
          <Icon name="alert" size={16} />
          <div>
            <strong>Над этапом «{cur.name}» сейчас никто не работает.</strong>{' '}
            {lastResp
              ? `Последний ход ${labels[lastResp.agent] ?? lastResp.agent} ${lastResp.status === 'error' ? 'завершился с ошибкой' : 'завершён'} ${ago(lastResp.finishedAt ?? lastResp.startedAt, now)}, этап не закрыт.`
              : 'Ходов по этапу ещё не было.'}{' '}
            Хаб сам напомнит архитектору (до двух раз), затем поставит этап на паузу.
          </div>
          {wakeTarget && (
            <button className="small primary" onClick={() => onWake(wakeTarget.name)}>
              Разбудить {labels[wakeTarget.name] ?? wakeTarget.name}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** Tail of the current / last turn log, following new lines while the turn runs. */
function LiveLog({ lines, reason }: { lines: string[]; reason: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  return (
    <div className="activity-log">
      <div className="small muted">Причина хода: {reason}</div>
      <pre ref={ref} className="log">
        {lines.slice(-200).join('\n') || '…'}
      </pre>
    </div>
  );
}
