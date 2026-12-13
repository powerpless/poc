// Token usage reported by the CLIs: one line per run, totals per agent / workflow stage / project.
// "н/д" = the CLI did not report it (never shown as 0). Cost is the CLI's own estimate at API rates and is NOT
// the consumption of a subscription limit — the CLIs do not report that.
import { useEffect, useState } from 'react';
import type { Run, RunUsage, UsageTotals } from '@agent-hub/shared';
import type { Api } from './api.ts';

const n = (v: number | null | undefined) => (v == null ? 'н/д' : Math.round(v).toLocaleString('ru-RU'));
const usd = (v: number | null | undefined) => (v == null ? 'н/д' : `$${v.toFixed(v < 1 ? 3 : 2)}`);
const dur = (sec: number | null | undefined) => {
  if (sec == null) return 'н/д';
  const s = Math.round(sec);
  return s >= 3600 ? `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин` : s >= 60 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${s} с`;
};
export const COST_NOTE = 'Стоимость — оценка самого CLI по тарифам API; это не расход лимита подписки (его CLI не сообщает).';

export function RunUsageLine({ run }: { run: Run }) {
  const u: RunUsage | null | undefined = run.usage;
  const wall = run.finishedAt ? (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000 : null;
  if (!u) return <div className="usage-line muted small">токены: н/д (CLI не сообщил){wall != null ? ` · ${dur(wall)}` : ''}</div>;
  return (
    <div className="usage-line small" title={COST_NOTE}>
      <span>вход {n(u.inputTokens)}</span>
      <span>выход {n(u.outputTokens)}</span>
      <span>запись в кэш {n(u.cacheCreationTokens)}</span>
      <span>чтение кэша {n(u.cacheReadTokens)}</span>
      <span>запросов {n(u.requests)}</span>
      <span>{dur(wall)}</span>
      <span>API-оценка {usd(u.costUsd)}</span>
      {u.model && <span className="muted">{u.model}</span>}
    </div>
  );
}

function TotalsRow({ label, t, extra }: { label: string; t: UsageTotals; extra?: string }) {
  return (
    <tr>
      <td>
        {label}
        {extra && <span className="muted small"> · {extra}</span>}
      </td>
      <td>
        {t.runs}
        {t.withData < t.runs && <span className="muted small"> (данные: {t.withData})</span>}
      </td>
      <td>{n(t.inputTokens)}</td>
      <td>{n(t.outputTokens)}</td>
      <td>{n(t.cacheCreationTokens)}</td>
      <td>{n(t.cacheReadTokens)}</td>
      <td>{n(t.requests)}</td>
      <td>{dur(t.durationSec)}</td>
      <td>{usd(t.costUsd)}</td>
    </tr>
  );
}

const Head = ({ first }: { first: string }) => (
  <thead>
    <tr>
      <th>{first}</th>
      <th>запусков</th>
      <th>вход</th>
      <th>выход</th>
      <th>запись в кэш</th>
      <th>чтение кэша</th>
      <th>запросов</th>
      <th>время</th>
      <th title={COST_NOTE}>API-оценка</th>
    </tr>
  </thead>
);

/** Per-agent and per-stage totals of one project (all runs, not just the latest). */
export function ProjectUsage({ api, projectId, version }: { api: Api; projectId: string; version: string }) {
  const [d, setD] = useState<{ byAgent: { agent: string; provider: string; role: string; totals: UsageTotals }[]; byStage: { stage: string; byProvider: Record<'claude' | 'codex', UsageTotals> }[] } | null>(null);
  useEffect(() => {
    api.get(`/api/projects/${projectId}/usage`).then(setD).catch(() => setD(null));
  }, [projectId, version]);
  if (!d) return null;
  return (
    <details className="usage-summary">
      <summary>Расход токенов по агентам и этапам</summary>
      <table className="usage-table">
        <Head first="агент" />
        <tbody>
          {d.byAgent.map((a) => (
            <TotalsRow key={a.agent} label={a.agent} extra={`${a.provider}, ${a.role === 'architect' ? 'архитектор' : 'исполнитель'}`} t={a.totals} />
          ))}
        </tbody>
      </table>
      {d.byStage.length > 0 && (
        <table className="usage-table">
          <Head first="этап workflow" />
          <tbody>
            {d.byStage.flatMap((s) =>
              (['claude', 'codex'] as const)
                .filter((p) => s.byProvider[p].runs > 0)
                .map((p) => <TotalsRow key={s.stage + p} label={s.stage} extra={p} t={s.byProvider[p]} />),
            )}
          </tbody>
        </table>
      )}
      <div className="muted small">{COST_NOTE} У Codex «вход» — без кэшированной части; запись в кэш и число запросов Codex не сообщает. Claude и Codex не складываются: у них разная семантика токенов.</div>
    </details>
  );
}

/** Diagnostics: totals per project and provider. */
export function UsageByProject({ api }: { api: Api }) {
  const [rows, setRows] = useState<{ projectId: string; name: string; runs: number; byProvider: Record<'claude' | 'codex', UsageTotals> }[] | null>(null);
  useEffect(() => {
    api.get('/api/usage/projects').then(setRows).catch(() => setRows(null));
  }, []);
  if (!rows) return null;
  return (
    <section className="card">
      <h3>Расход токенов по проектам</h3>
      <table className="usage-table">
        <Head first="проект" />
        <tbody>
          {rows.flatMap((p) =>
            (['claude', 'codex'] as const)
              .filter((prov) => p.byProvider[prov].runs > 0)
              .map((prov) => <TotalsRow key={p.projectId + prov} label={p.name} extra={prov} t={p.byProvider[prov]} />),
          )}
        </tbody>
      </table>
      <div className="muted small">{COST_NOTE} Данные есть только у запусков, сделанных этой версией runner’а.</div>
    </section>
  );
}
