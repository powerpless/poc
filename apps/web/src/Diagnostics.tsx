import { useCallback, useEffect, useState } from 'react';
import { NameButton } from './NameButton.tsx';
import type { Api } from './api.ts';
import { fmtSize } from './Artifacts.tsx';
import { Skeleton, ask } from './Feedback.tsx';
import { Select } from './Select.tsx';
import { UsageByProject } from './Usage.tsx';

const mb = (n: number | null | undefined) => (n == null ? '—' : n >= 1024 ? `${(n / 1024).toFixed(1)} ГБ` : `${n} МБ`);
const at = (s?: string | null) => (s ? new Date(s).toLocaleString() : '—');
const CATEGORY: Record<string, string> = {
  references: 'Кэш файлов профиля (.agent-hub/references)',
  tool_leftovers: 'Результаты неудачных / отменённых запусков инструментов',
  old_snapshots: 'Снимки устаревших версий на runner’е (копия есть на хабе)',
  hub_orphans: 'Файлы на хабе без ссылок (в т. ч. удалённых проектов)',
};

/** Unified diagnostics: health, CLIs, tools, operations, pauses, errors, resources, storage, backups. */
export function DiagnosticsView({ api, refreshKey }: { api: Api; refreshKey: number }) {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => api.get('/api/diagnostics').then((x) => (setD(x), setErr(''))).catch((e) => setErr(e.message)), [api]);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load, refreshKey]);
  if (!d) return err ? <div className="empty">{err}</div> : <Skeleton rows={3} cards={3} />;
  const m = d.runner.metrics;
  return (
    <div className="profiles diagnostics">
      <div className="profiles-head">
        <h2>Диагностика</h2>
        <div className="actions">
          <button className="small" onClick={load}>
            Обновить
          </button>
          <a className="button small" href="/api/diagnostics/report" download>
            Скачать отчёт (без секретов)
          </a>
        </div>
      </div>
      <UsageByProject api={api} />
      <div className={`card diag-summary ${d.ok ? 'ok' : 'bad'}`}>
        <strong>{d.ok ? '✔ Проблем не обнаружено' : `Обнаружено проблем: ${d.problems.length}`}</strong>
        {d.problems.length > 0 && (
          <ul className="small">
            {d.problems.map((p: string, i: number) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        )}
        <div className="small muted">Обновлено {at(d.generatedAt)}</div>
      </div>

      <div className="diag-grid">
        <section className="card">
          <h3>Hub</h3>
          <dl className="kv small">
            <dt>Версия</dt>
            <dd>
              {d.hub.version} · Node {d.hub.node} · {d.hub.platform}
            </dd>
            <dt>Работает</dt>
            <dd>{Math.round(d.hub.uptimeSec / 60)} мин</dd>
            <dt>База данных</dt>
            <dd>
              {fmtSize(d.hub.dbBytes)} · {d.hub.paths.db}
            </dd>
            <dt>Артефакты</dt>
            <dd>{d.hub.paths.artifacts}</dd>
            <dt>Токен runner’а</dt>
            <dd>{d.hub.runnerCredentials ? 'выпущен' : 'не выпущен'}</dd>
            <dt>Cloudflare Access</dt>
            <dd>{d.hub.cloudflareAccess ? 'настроен' : 'нет'}</dd>
          </dl>
        </section>
        <section className="card">
          <h3>Runner</h3>
          <dl className="kv small">
            <dt>Состояние</dt>
            <dd className={d.runner.online ? 'ok-text' : 'error'}>{d.runner.online ? `Online (${d.runner.host})` : 'Offline'}</dd>
            <dt>Heartbeat</dt>
            <dd>{d.runner.heartbeatAgeSec != null ? `${d.runner.heartbeatAgeSec} с назад` : '—'}</dd>
            {m && (
              <>
                <dt>CPU / RAM</dt>
                <dd>
                  {m.cpu.usagePct ?? '—'}% · {mb(m.memory.totalMb - m.memory.freeMb)} из {mb(m.memory.totalMb)}
                </dd>
                <dt>GPU</dt>
                <dd>{m.gpus.length ? m.gpus.map((g: any) => `${g.name}: ${g.utilPct ?? '—'}%, VRAM ${mb(g.memUsedMb)} из ${mb(g.memTotalMb)}`).join('; ') : 'нет данных'}</dd>
                <dt>Сессия</dt>
                <dd className={m.session === 'service' ? 'warn' : ''}>{m.session}</dd>
                <dt>Соединение</dt>
                <dd>
                  переподключений {m.connection.reconnects}
                  {m.connection.lastError ? ` · ${m.connection.lastError}` : ''}
                </dd>
              </>
            )}
          </dl>
        </section>
        <section className="card">
          <h3>CLI</h3>
          {Object.keys(d.cli).length === 0 && <div className="small muted">Runner не прислал данных.</div>}
          {Object.entries(d.cli).map(([k, v]: [string, any]) => (
            <div key={k} className="small">
              <strong>{k}</strong>: {v?.installed === false ? <span className="error">не найден</span> : v?.version || '—'} · {v?.authDetail || v?.auth || 'авторизация не проверена'}
              {v?.error && <span className="error"> · {v.error}</span>}
            </div>
          ))}
          <div className="small muted">Авторизация проверяется штатными командами CLI (Настройки → провайдер → «Проверить»).</div>
        </section>
        <section className="card">
          <h3>Инструменты</h3>
          {d.tools.map((t: any) => (
            <div key={t.id} className="small">
              <span className={`avail ${t.availability}`}>●</span> {t.name} {!t.enabled && <span className="muted">(выключен)</span>}
              {t.availability === 'unavailable' && <span className="muted"> — {t.detail}</span>}
            </div>
          ))}
        </section>
      </div>

      <section className="card">
        <h3>Активные операции</h3>
        <div className="small">
          Ходы агентов: {d.operations.runningTurns.length ? d.operations.runningTurns.map((r: any) => `${r.agent}@${r.project}`).join(', ') : 'нет'} · в очереди:{' '}
          {d.operations.queuedAgents.length} · повторы после сбоев: {d.operations.retrying.map((r: any) => `${r.agent}@${r.project} (${r.failures}) в ${new Date(r.retryAt).toLocaleTimeString()}`).join(', ') || 'нет'}
        </div>
        <div className="small">
          Инструменты: {d.operations.toolExecutions.length ? d.operations.toolExecutions.map((e: any) => `${e.tool} (${e.project}) ${e.status}${e.awaitingApproval ? ', ждёт разрешения' : ''}`).join('; ') : 'нет'}
        </div>
      </section>

      <section className="card">
        <h3>Приостановлено</h3>
        {!d.paused.agents.length && !d.paused.tasks.length && !d.paused.projects.length && !d.paused.workflows.length && <div className="small muted">Ничего не приостановлено.</div>}
        {d.paused.agents.map((a: any) => (
          <div key={a.project + a.agent} className="small paused-row">
            <span>
              Агент <strong>{a.agent}</strong> ({a.project}): {a.reason}
            </span>
            <button className="small" onClick={() => api.post(`/api/projects/${a.projectId}/agents/${a.agent}/resume`).then(load)}>
              Продолжить
            </button>
          </div>
        ))}
        {d.paused.tasks.map((t: any) => (
          <div key={t.task} className="small">
            Задача «{t.title}» ({t.project}): {t.reason}
          </div>
        ))}
        {d.paused.workflows.map((w: any, i: number) => (
          <div key={i} className="small">
            Workflow {w.template} ({w.project}): {w.reason}
          </div>
        ))}
        {d.paused.projects.map((p: any) => (
          <div key={p.id} className="small">
            Проект «{p.name}» на паузе
          </div>
        ))}
        <div className="small muted">Ожидают вашего решения: {d.paused.pendingApprovals}</div>
      </section>

      <section className="card">
        <h3>Ошибки</h3>
        {!d.errors.turns.length && !d.errors.tools.length && !d.errors.hub.length && <div className="small muted">Ошибок нет.</div>}
        {d.errors.turns.map((e: any, i: number) => (
          <div key={'t' + i} className="small">
            {at(e.at)} · ход {e.agent}@{e.project}: {e.failure.kind ?? 'ошибка'} {e.failure.detail ? `— ${e.failure.detail}` : ''}
          </div>
        ))}
        {d.errors.tools.map((e: any) => (
          <div key={e.id} className="small">
            {at(e.at)} · инструмент {e.tool} ({e.project}) {e.status}: {e.error}
          </div>
        ))}
        {d.errors.hub.map((e: any, i: number) => (
          <div key={'h' + i} className="small">
            {at(e.at)} · хаб {e.source}: {e.message}
          </div>
        ))}
      </section>

      <StorageSection api={api} storage={d.storage} onChanged={load} />
      <BackupSection api={api} backup={d.backup} onChanged={load} />

      <section className="card">
        <h3>Лимиты платных операций (сегодня)</h3>
        <div className="small">
          Политика: {d.limits.paid.policy === 'always' ? 'каждая операция согласуется' : 'согласование только сверх дневных лимитов'} · запусков {d.limits.paid.runsToday} из {d.limits.paid.runsPerDay} ·
          символов ElevenLabs {d.limits.paid.charsToday} из {d.limits.paid.charsPerDay}
        </div>
        <div className="small muted">Учитываются только реально выполненные или разрешённые запуски; расход токенов и стоимость CLI не отображаются — CLI не сообщают их достоверно.</div>
      </section>
    </div>
  );
}

function StorageSection({ api, storage, onChanged }: { api: Api; storage: any; onChanged: () => void }) {
  const [pv, setPv] = useState<any>(null);
  const [cats, setCats] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const analyse = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.post('/api/storage/cleanup/preview', {});
      setPv(r);
      setCats(Object.keys(r.byCategory));
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const apply = async () => {
    if (!pv || !(await ask(`Удалить отмеченные промежуточные файлы (${fmtSize(pv.items.filter((i: any) => cats.includes(i.category)).reduce((n: number, i: any) => n + i.bytes, 0))})?`))) return;
    setBusy(true);
    try {
      const r = await api.post('/api/storage/cleanup', { previewId: pv.id, categories: cats });
      setMsg(`Удалено файлов: ${r.deleted}, освобождено ${fmtSize(r.bytes)}${r.skipped.length ? `, пропущено (защищено или изменилось): ${r.skipped.length}` : ''}.`);
      setPv(null);
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h3>
        Хранилище <span className={`storage-level ${storage.level}`}>{storage.level === 'ok' ? 'в норме' : storage.level === 'warn' ? 'мало места' : 'критично'}</span>
      </h3>
      <div className="small">
        Диск runner’а: {storage.runner ? `свободно ${mb(storage.runner.freeMb)} из ${mb(storage.runner.totalMb)} (${storage.runner.path})` : '—'} · диск хаба:{' '}
        {storage.hub ? `свободно ${mb(storage.hub.freeMb)} из ${mb(storage.hub.totalMb)}` : '—'} · пороги: предупреждение {mb(storage.thresholds.warnFreeMb)}, критический {mb(storage.thresholds.criticalFreeMb)}
        {storage.thresholds.maxProjectsMb ? `, лимит проектов ${mb(storage.thresholds.maxProjectsMb)}` : ''}
      </div>
      {storage.reasons.map((r: string, i: number) => (
        <div key={i} className="small warn">
          {r}
        </div>
      ))}
      <div className="small muted">При критическом уровне новые ходы агентов и запуски инструментов приостанавливаются и продолжаются сами, когда место освободится.</div>
      <table className="storage-table small">
        <thead>
          <tr>
            <th>Проект</th>
            <th>Папка проекта</th>
            <th>Снимки версий</th>
            <th>Кэш профиля</th>
            <th>На хабе</th>
            <th>Артефактов</th>
          </tr>
        </thead>
        <tbody>
          {storage.projects.map((p: any) => (
            <tr key={p.projectId}>
              <td>{p.name}</td>
              <td>{p.workdirBytes == null ? '—' : fmtSize(p.workdirBytes)}</td>
              <td>{p.versionsBytes == null ? '—' : fmtSize(p.versionsBytes)}</td>
              <td>{p.referencesBytes == null ? '—' : fmtSize(p.referencesBytes)}</td>
              <td>{fmtSize(p.hubBlobBytes)}</td>
              <td>{p.artifacts}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="actions left">
        <button className="small" disabled={busy} onClick={analyse}>
          Найти, что можно безопасно удалить
        </button>
      </div>
      {pv && (
        <div className="cleanup">
          <div className="small muted">
            Не удаляются: актуальные версии, версии из согласований и этапов workflow, файлы, хранящиеся только на runner’е, текущие файлы артефактов и исходные материалы.
          </div>
          {Object.entries(pv.byCategory).length === 0 && <div className="small">Удалять нечего.</div>}
          {Object.entries(pv.byCategory).map(([c, bytes]: [string, any]) => (
            <label key={c} className="check small">
              <input type="checkbox" checked={cats.includes(c)} onChange={(e) => setCats(e.target.checked ? [...cats, c] : cats.filter((x) => x !== c))} />
              {CATEGORY[c] ?? c}: {fmtSize(bytes)} ({pv.items.filter((i: any) => i.category === c).length} шт.)
            </label>
          ))}
          <details className="small">
            <summary>Список файлов ({pv.items.length})</summary>
            <ul>
              {pv.items.slice(0, 300).map((i: any) => (
                <li key={i.category + i.path}>
                  {i.path} — {fmtSize(i.bytes)} <span className="muted">({i.reason})</span>
                </li>
              ))}
            </ul>
          </details>
          {Object.keys(pv.byCategory).length > 0 && (
            <div className="actions left">
              <button className="small danger" disabled={busy || !cats.length} onClick={apply}>
                Удалить отмеченное
              </button>
            </div>
          )}
        </div>
      )}
      {msg && <div className="small">{msg}</div>}
    </section>
  );
}

function BackupSection({ api, backup, onChanged }: { api: Api; backup: any; onChanged: () => void }) {
  const [list, setList] = useState<any[]>([]);
  const [pass, setPass] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.get('/api/backups').then((r) => setList(r.backups)).catch(() => {}), [api]);
  useEffect(() => {
    load();
  }, [load, backup?.last?.name]);
  const run = async (encrypted: boolean) => {
    setBusy(true);
    setMsg('');
    try {
      const m = await api.post('/api/backups', encrypted ? { passphrase: pass } : {});
      setMsg(`Создана копия ${m.name}${m.encrypted ? ' (зашифрована)' : ' (без секретов)'}.`);
      setPass('');
      load();
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h3>Резервные копии</h3>
      <div className="small">
        Последняя: {backup.last ? `${at(backup.last.createdAt)} (${backup.last.reason}${backup.last.encrypted ? ', зашифрована' : ''})` : 'нет'} · расписание:{' '}
        {backup.schedule.enabled ? `каждые ${backup.schedule.intervalHours} ч, хранить ${backup.schedule.keep}` : 'выключено'} · папка: {backup.dir}
      </div>
      {backup.lastError && <div className="small error">Ошибка: {backup.lastError}</div>}
      <div className="actions left">
        <button className="small" disabled={busy} onClick={() => run(false)}>
          Создать копию (без секретов)
        </button>
        <input type="password" placeholder="пароль для шифрования (≥ 12 символов)" value={pass} onChange={(e) => setPass(e.target.value)} />
        <button className="small" disabled={busy || pass.length < 12} onClick={() => run(true)}>
          Создать зашифрованную копию (с секретами)
        </button>
      </div>
      {msg && <div className="small">{msg}</div>}
      <ul className="small backups">
        {list.slice(0, 10).map((b) => (
          <li key={b.name}>
            {b.name} · {fmtSize(b.bytes)} · {b.encrypted ? 'зашифрована' : 'без секретов'} · проектов {b.counts.projects ?? 0}, задач {b.counts.tasks ?? 0}, согласований {b.counts.approvals ?? 0}
          </li>
        ))}
      </ul>
      <div className="small muted">
        Восстановление — при остановленном хабе: <code>npm run restore -- &lt;папка копии&gt;</code>. Файлы артефактов и проектов копируются отдельно (см. RELIABILITY.md).
      </div>
    </section>
  );
}

/** Settings: limits independent of autonomy, storage thresholds, backup schedule, runner tokens. */
export function ReliabilitySettings({ api, settings, onSaved }: { api: Api; settings: any; onSaved: () => void }) {
  const [l, setL] = useState(settings.limits);
  const [b, setB] = useState(settings.backup);
  const [msg, setMsg] = useState('');
  const [tokens, setTokens] = useState<any[]>([]);
  const [issued, setIssued] = useState('');
  const loadTokens = useCallback(() => api.get('/api/security/runner-tokens').then((r) => setTokens(r.tokens)).catch(() => {}), [api]);
  useEffect(() => {
    loadTokens();
  }, [loadTokens]);
  const num = (obj: any, set: (v: any) => void, k: string, label: string, hint?: string) => (
    <label title={hint}>
      {label}
      <input type="number" min={0} value={obj[k]} onChange={(e) => set({ ...obj, [k]: Number(e.target.value) })} />
    </label>
  );
  const save = async () => {
    setMsg('');
    try {
      await api.req('PUT', '/api/settings/limits', l);
      await api.req('PUT', '/api/settings/backup', b);
      setMsg('Сохранено');
      onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="card reliability-settings">
      <strong>Лимиты, хранилище и резервные копии</strong>
      <div className="small muted">Политика платных операций не зависит от режима автономности (manual / review / auto / bypass).</div>
      <div className="row">
        <label>
          Платные операции
          <Select value={l.paidApproval} onChange={(e) => setL({ ...l, paidApproval: e.target.value })}>
            <option value="over_limit">согласование только сверх дневных лимитов</option>
            <option value="always">согласовывать каждую операцию</option>
          </Select>
        </label>
        {num(l, setL, 'paidRunsPerDay', 'Платных запусков в день')}
        {num(l, setL, 'paidCharsPerDay', 'Символов ElevenLabs в день')}
      </div>
      <div className="row">
        {num(l, setL, 'warnFreeMb', 'Предупреждение: свободно меньше, МБ')}
        {num(l, setL, 'criticalFreeMb', 'Критично: свободно меньше, МБ', 'Новые ходы агентов и запуски инструментов приостанавливаются')}
        {num(l, setL, 'maxProjectsMb', 'Макс. размер всех проектов, МБ (0 — нет)')}
      </div>
      <div className="row">
        <label className="check small">
          <input type="checkbox" checked={b.enabled} onChange={(e) => setB({ ...b, enabled: e.target.checked })} /> автоматические резервные копии
        </label>
        {num(b, setB, 'intervalHours', 'Интервал, часов')}
        {num(b, setB, 'keep', 'Хранить копий')}
      </div>
      <div className="actions">
        <button className="primary small" onClick={save}>
          Сохранить
        </button>
      </div>
      {msg && <div className="small">{msg}</div>}
      <strong className="small">Токены runner’а</strong>
      <div className="small muted">Runner подключается своим токеном (не токеном администратора). На хабе хранится только хэш; сам токен показывается один раз.</div>
      {tokens.map((t) => (
        <div key={t.id} className="session-row small">
          <span>
            {t.name} · выпущен {at(t.createdAt)} · использован {at(t.lastUsedAt)}
            {t.revokedAt && <span className="muted"> · отозван {at(t.revokedAt)}</span>}
          </span>
          {!t.revokedAt && (
            <button className="small ghost danger" onClick={async () => (await ask('Отозвать токен? Runner с ним больше не подключится.')) && api.del(`/api/security/runner-tokens/${t.id}`).then(loadTokens)}>
              Отозвать
            </button>
          )}
        </div>
      ))}
      <div className="actions left">
        <NameButton
          className="small"
          label="Выпустить токен runner’а"
          placeholder="Название (например, имя компьютера)"
          submitLabel="Выпустить"
          allowEmpty
          onSubmit={(name) =>
            api.post('/api/security/runner-tokens', { name: name || 'runner' }).then((r) => {
              setIssued(r.token);
              loadTokens();
            })
          }
        />
      </div>
      {issued && (
        <div className="small warn">
          Новый токен (показывается один раз) — укажите его как RUNNER_TOKEN на машине runner’а: <code>{issued}</code>
        </div>
      )}
    </div>
  );
}
