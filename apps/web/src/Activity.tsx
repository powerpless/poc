// "What is happening right now": one line per agent — working (live timer + the latest action from the turn's
// streamed log), queued, paused, or idle since when — and a warning when a running workflow stage has nobody
// working on it, so a finished turn is never mistaken for a hang (or the other way round).
import { useEffect, useRef, useState } from 'react';
import type { Agent, Run, Task, WorkflowState } from '@agent-hub/shared';
import { Icon } from './Icon.tsx';

const ACTIVE_STAGE = ['RUNNING', 'IN_REVIEW'];

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const dur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h ? `${h} ч ${m % 60} мин` : m ? `${m} мин ${String(s % 60).padStart(2, '0')} с` : `${s} с`;
};
const ago = (iso: string, now: number) => {
  const m = Math.floor((now - Date.parse(iso)) / 60000);
  return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : `${Math.floor(m / 60)} ч назад`;
};
/** Meaningful lines of a turn log (the runner already summarises CLI events into short lines). */
const logLines = (log: string) =>
  log
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^[-—]{3,}/.test(l));

export function Activity({
  agents,
  runs,
  tasks,
  workflow,
  projectRunning,
  labels,
  runnerOnline,
  onWake,
}: {
  agents: Agent[];
  runs: Run[];
  tasks: Task[];
  workflow: WorkflowState | null;
  projectRunning: boolean;
  labels: Record<string, string>;
  runnerOnline: boolean;
  onWake: (agent: string) => void;
}) {
  const anyRunning = runs.some((r) => r.status === 'running');
  const now = useNow(true);
  const [openLog, setOpenLog] = useState<string | null>(null);
  const lastOf = (name: string) => runs.filter((r) => r.agent === name).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];

  // A running workflow stage that nobody is working on.
  const cur = workflow && workflow.run.status === 'RUNNING' ? workflow.stages[workflow.run.currentIndex] : null;
  const curDef = cur && workflow ? workflow.run.stages[cur.index] : null;
  const busy = agents.some((a) => a.state === 'running' || a.state === 'queued') || anyRunning;
  const stalled = !!(projectRunning && cur && curDef && ACTIVE_STAGE.includes(cur.status) && !busy);
  const responsible = curDef ? agents.find((a) => a.role === (curDef.role === 'architect' ? 'architect' : 'executor')) : undefined;
  const architect = agents.find((a) => a.role === 'architect');
  const wakeTarget = curDef?.role === 'architect' || !tasks.some((t) => t.stageId === cur?.id && ['todo', 'in_progress'].includes(t.status)) ? architect : responsible;
  const lastResp = wakeTarget ? lastOf(wakeTarget.name) : undefined;

  return (
    <section className="activity-panel">
      {agents.map((a) => {
        const r = lastOf(a.name);
        const running = r?.status === 'running' || a.state === 'running';
        const lines = r ? logLines(r.log) : [];
        const last = lines.at(-1) ?? '';
        return (
          <div key={a.id} className={`activity-row ${running ? 'running' : a.state}`}>
            <span className="activity-dot" />
            <strong>{labels[a.name] ?? a.name}</strong>
            {running && r ? (
              <>
                <span className="activity-state">работает · {dur(now - Date.parse(r.startedAt))}</span>
                <span className="activity-last" title={last}>
                  {last || 'запуск CLI…'}
                </span>
              </>
            ) : a.state === 'queued' ? (
              <span className={`activity-state ${runnerOnline ? '' : 'warn-text'}`}>{runnerOnline ? 'в очереди — ход вот-вот начнётся' : 'в очереди, но runner не подключён — ход не начнётся (Настройки → Runner)'}</span>
            ) : a.state === 'paused' ? (
              <span className="activity-state warn-text">на паузе — {a.pausedReason || 'см. причину выше'}</span>
            ) : r ? (
              <>
                <span className="activity-state">
                  ждёт · последний ход {r.status === 'error' ? 'завершился с ошибкой' : 'завершён'} {ago(r.finishedAt ?? r.startedAt, now)}
                  {r.finishedAt ? ` (длился ${dur(Date.parse(r.finishedAt) - Date.parse(r.startedAt))})` : ''}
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
            {r && (
              <button className="ghost small activity-log-btn" aria-expanded={openLog === a.name} onClick={() => setOpenLog(openLog === a.name ? null : a.name)}>
                журнал <Icon name={openLog === a.name ? 'up' : 'down'} size={12} />
              </button>
            )}
            {openLog === a.name && r && <LiveLog lines={lines} reason={r.reason} />}
          </div>
        );
      })}
      {stalled && cur && curDef && (
        <div className="stall">
          <Icon name="alert" size={16} />
          <div>
            <strong>Над этапом «{cur.name}» сейчас никто не работает.</strong>{' '}
            {lastResp
              ? `Последний ход ${labels[lastResp.agent] ?? lastResp.agent} ${lastResp.status === 'error' ? 'завершился с ошибкой' : 'завершён'} ${ago(lastResp.finishedAt ?? lastResp.startedAt, now)}, этап не закрыт.`
              : 'Ходов по этапу ещё не было.'}{' '}
            Хаб сам напомнит архитектору (до двух раз), затем поставит этап на паузу. Посмотрите журнал или разбудите агента.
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
