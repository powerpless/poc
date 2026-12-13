import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProductionTool, Project, Settings, ToolExecution, ToolLimits } from '@agent-hub/shared';
import type { Api } from './api.ts';
import { fmtSize } from './Artifacts.tsx';
import { ask } from './Feedback.tsx';
import { Select } from './Select.tsx';

const STATUS_LABEL: Record<ToolExecution['status'], string> = {
  QUEUED: 'В очереди',
  RUNNING: 'Выполняется',
  COMPLETED: 'Готово',
  FAILED: 'Ошибка',
  CANCELLED: 'Отменено',
  INTERRUPTED: 'Прервано',
};
const AVAIL: Record<ProductionTool['availability'], string> = { unknown: 'не проверен', available: 'доступен', unavailable: 'недоступен' };

const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : s < 3600 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`;
};
const fmtTime = (s: string) => new Date(s).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Production Tools section: executions (queue / active / history) and the tool registry. */
export function ToolsView({ api, refreshKey }: { api: Api; refreshKey: number }) {
  const [tab, setTab] = useState<'executions' | 'tools'>(() => (location.hash === '#tools/registry' ? 'tools' : 'executions'));
  return (
    <div className="profiles tools-view">
      <div className="profiles-head">
        <h2>Production Tools</h2>
        <div className="pane-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'executions'} className={tab === 'executions' ? 'active' : ''} onClick={() => setTab('executions')}>
            Выполнения
          </button>
          <button role="tab" aria-selected={tab === 'tools'} className={tab === 'tools' ? 'active' : ''} onClick={() => setTab('tools')}>
            Инструменты
          </button>
        </div>
      </div>
      <p className="muted small">
        Инструменты выполняются локально на runner’е, в рабочей папке проекта, без shell. Агенты запускают их через MCP и получают результат по событию — без опроса. Выходные
        файлы становятся артефактами, но не утверждаются автоматически.
      </p>
      {tab === 'executions' ? <Executions api={api} refreshKey={refreshKey} /> : <Registry api={api} refreshKey={refreshKey} />}
    </div>
  );
}

/** Debounced reload on live events. */
function useLive<T>(load: () => Promise<T>, refreshKey: number, initial: T) {
  const [data, setData] = useState<T>(initial);
  const [err, setErr] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const run = useCallback(() => {
    load()
      .then((d) => (setData(d), setErr('')))
      .catch((e) => setErr(e.message));
  }, [load]);
  useEffect(() => run(), [run]);
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(run, 400);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refreshKey, run]);
  return { data, err, reload: run };
}

function Executions({ api, refreshKey }: { api: Api; refreshKey: number }) {
  const load = useCallback(async () => {
    const [execs, projects] = await Promise.all([api.get<ToolExecution[]>('/api/tool-executions?limit=200'), api.get<Project[]>('/api/projects')]);
    return { execs, projects };
  }, [api]);
  const { data, err, reload } = useLive(load, refreshKey, { execs: [] as ToolExecution[], projects: [] as Project[] });
  const [open, setOpen] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const pname = (id: string) => data.projects.find((p) => p.id === id)?.name ?? id;
  const queued = data.execs.filter((e) => e.status === 'QUEUED');
  const running = data.execs.filter((e) => e.status === 'RUNNING');
  const history = data.execs.filter((e) => !['QUEUED', 'RUNNING'].includes(e.status));
  const row = (e: ToolExecution) => <ExecRow key={e.id} api={api} e={e} project={pname(e.projectId)} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} onChanged={reload} refreshKey={refreshKey} />;
  return (
    <div className="tool-execs">
      {err && <div className="error small">{err}</div>}
      <h3>Активные ({running.length})</h3>
      {running.length ? running.map(row) : <div className="muted small">Сейчас ничего не выполняется.</div>}
      <h3>Очередь ({queued.length})</h3>
      {queued.length ? queued.map(row) : <div className="muted small">Очередь пуста.</div>}
      <h3>История ({history.length})</h3>
      {history.length ? history.map(row) : <div className="muted small">Запусков ещё не было.</div>}
    </div>
  );
}

function ExecRow({ api, e, project, open, onToggle, onChanged, refreshKey }: { api: Api; e: ToolExecution; project: string; open: boolean; onToggle: () => void; onChanged: () => void; refreshKey: number }) {
  const [log, setLog] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (!open) return;
    api
      .get<ToolExecution & { log: string }>(`/api/tool-executions/${e.id}`)
      .then((x) => setLog(x.log))
      .catch(() => {});
  }, [open, refreshKey, api, e.id, e.status]);
  const dur = e.startedAt ? (e.finishedAt ? Date.parse(e.finishedAt) : Date.now()) - Date.parse(e.startedAt) : null;
  const active = e.status === 'QUEUED' || e.status === 'RUNNING';
  return (
    <div className={`card exec ${e.status} ${open ? 'open' : ''}`}>
      <div className="exec-head">
        <button className="artifact-head" onClick={onToggle} aria-expanded={open}>
          <span className={`exec-status ${e.status}`}>{STATUS_LABEL[e.status]}</span>
          <span className="aname">{e.toolName}</span>
          <span className="small muted">
            {project} · {e.requestedBy}
            {e.awaitingApproval ? ' · ждёт разрешения (платная операция)' : ''}
            {e.cancelRequested && active ? ' · отменяется…' : ''}
            {e.stale ? ' · устарел (попытка этапа заменена)' : ''}
          </span>
        </button>
        <span className="small muted exec-time">{dur != null ? fmtDur(dur) : `в очереди с ${fmtTime(e.queuedAt)}`}</span>
        {['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(e.status) && (
          <button
            className="small"
            title="Запустить заново с теми же параметрами (например, после прерванного рендера)"
            onClick={() =>
              api
                .post(`/api/tool-executions/${e.id}/retry`)
                .then(onChanged)
                .catch((x) => setMsg(x.message))
            }
          >
            ↻ Повторить
          </button>
        )}
        {active && (
          <button
            className="small ghost danger"
            onClick={() =>
              api
                .post(`/api/tool-executions/${e.id}/cancel`)
                .then(onChanged)
                .catch((x) => setMsg(x.message))
            }
          >
            Отменить
          </button>
        )}
      </div>
      {e.progress != null && e.status === 'RUNNING' && (
        <div className="wf-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(e.progress * 100)} title={`${Math.round(e.progress * 100)}%`}>
          <div style={{ width: `${e.progress * 100}%` }} />
        </div>
      )}
      {msg && <div className="error small">{msg}</div>}
      {open && (
        <div className="exec-detail small">
          <div>
            <span className="muted">ID:</span> {e.id} · <span className="muted">инструмент:</span> {e.toolId} v{e.tool.version}
            {e.taskId && (
              <>
                {' '}
                · <span className="muted">задача:</span> {e.taskId}
              </>
            )}
            {e.stageId && (
              <>
                {' '}
                · <span className="muted">попытка этапа:</span> {e.stageAttempt}
              </>
            )}
            {e.progress != null && (
              <>
                {' '}
                · <span className="muted">прогресс:</span> {Math.round(e.progress * 100)}%
              </>
            )}
          </div>
          <div>
            <span className="muted">Поставлен:</span> {fmtTime(e.queuedAt)}
            {e.startedAt && ` · запущен ${fmtTime(e.startedAt)}`}
            {e.finishedAt && ` · завершён ${fmtTime(e.finishedAt)}`}
            {e.exitCode != null && ` · код ${e.exitCode}`}
          </div>
          <div>
            <span className="muted">Параметры:</span> <code>{JSON.stringify(e.params)}</code>
          </div>
          {e.error && <div className="error">{e.error}</div>}
          {e.outputs.length > 0 && (
            <div>
              <span className="muted">Выходные файлы ({e.outputs.length}):</span> {e.outputs.slice(0, 50).map((o) => `${o.path} (${fmtSize(o.size)})`).join(', ')}
              {e.outputs.length > 50 && ' …'}
            </div>
          )}
          {e.artifacts.length > 0 && (
            <div>
              <span className="muted">Артефакты:</span>{' '}
              {e.artifacts.map((a, i) => (
                <span key={a.artifactId}>
                  {i > 0 && ', '}
                  <a href={api.artifactUrl(a.artifactId, a.version, true)} download>
                    {a.path} v{a.version}
                  </a>
                </span>
              ))}{' '}
              <span className="muted">(не утверждены — проходят обычное ревью)</span>
            </div>
          )}
          {e.result && (
            <>
              <div className="muted">Результат (stdout)</div>
              <pre className="details">{e.result}</pre>
            </>
          )}
          <div className="muted">Лог</div>
          <pre className="details tool-log">{log || '—'}</pre>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------- registry

const NEW_TOOL = {
  adapter: 'process',
  id: 'my_script',
  name: 'Мой скрипт',
  description: 'Что делает скрипт',
  command: 'node',
  args: ['C:/tools/my-script.mjs', '--in', '{input}', '--out', '{output}', { if: 'quality', args: ['--quality', '{quality}'] }],
  params: [
    { name: 'input', type: 'input_path', required: true, description: 'Входной файл' },
    { name: 'output', type: 'output_path', required: true, description: 'Выходной файл' },
    { name: 'quality', type: 'integer', required: false, min: 1, max: 100, description: 'Качество' },
  ],
  outputs: [{ path: '{output}', type: 'OTHER', register: true, required: true }],
  cwd: '',
  timeoutSec: 600,
  resources: { gpu: false, heavy: false },
  roles: ['executor'],
  enabled: true,
  paid: false,
  progress: 'lines',
  stdoutTo: null,
};

function Registry({ api, refreshKey }: { api: Api; refreshKey: number }) {
  const load = useCallback(async () => {
    const [tools, settings] = await Promise.all([api.get<ProductionTool[]>('/api/production-tools'), api.get<{ settings: Settings }>('/api/settings')]);
    return { tools, limits: settings.settings.tools };
  }, [api]);
  const { data, err, reload } = useLive(load, refreshKey, { tools: [] as ProductionTool[], limits: null as ToolLimits | null });
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setMsg(null);
    try {
      await fn();
      reload();
      if (ok) setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const t = data.tools.find((x) => x.id === selected) ?? null;
  return (
    <div>
      {err && <div className="error small">{err}</div>}
      {msg && <div className={msg.ok ? 'ok-text small' : 'error small'}>{msg.text}</div>}
      {data.limits && <Limits limits={data.limits} onSave={(l) => run(() => api.req('PUT', '/api/settings/tools', l), 'Лимиты сохранены')} />}
      <div className="actions left">
        <button className="small" onClick={() => run(() => api.post('/api/production-tools/check'), 'Runner проверяет доступность…')}>
          Проверить доступность
        </button>
        <button className="primary small" onClick={() => (setCreating(true), setSelected(null))}>
          + Новый инструмент (скрипт)
        </button>
      </div>
      <div className="profiles-grid">
        <nav className="profile-list">
          {data.tools.map((x) => (
            <button key={x.id} className={`profile-item ${selected === x.id ? 'active' : ''}`} onClick={() => (setSelected(x.id), setCreating(false))}>
              <strong>
                {x.name} {!x.enabled && <span className="muted">(выключен)</span>}
              </strong>
              <span className="small muted">
                {x.id} · <span className={`avail ${x.availability}`}>{AVAIL[x.availability]}</span>
                {x.paid ? ' · платный' : ''}
                {x.diagnostic ? ' · диагностический' : ''}
                {x.resources.gpu ? ' · GPU' : x.resources.heavy ? ' · тяжёлый' : ''}
                {x.builtin ? ' · встроенный' : ''}
              </span>
            </button>
          ))}
        </nav>
        {creating ? (
          <ToolEditor key="new" initial={NEW_TOOL as any} isNew onSave={(d) => run(() => api.post('/api/production-tools', d), 'Инструмент добавлен').then(() => (setCreating(false), setSelected(d.id)))} />
        ) : t ? (
          <ToolEditor
            key={`${t.id}-${t.version}`}
            initial={t}
            tool={t}
            onSave={(d) => run(() => api.req('PUT', `/api/production-tools/${t.id}`, d), 'Сохранено')}
            onDelete={t.builtin ? undefined : async () => (await ask(`Удалить инструмент «${t.name}»?`)) && run(() => api.del(`/api/production-tools/${t.id}`)).then(() => setSelected(null))}
          />
        ) : (
          <div className="empty">Выберите инструмент слева.</div>
        )}
      </div>
    </div>
  );
}

function Limits({ limits, onSave }: { limits: ToolLimits; onSave: (l: ToolLimits) => void }) {
  const [l, setL] = useState(limits);
  useEffect(() => setL(limits), [limits.maxGpu, limits.maxHeavy, limits.maxParallel]);
  const num = (k: keyof ToolLimits, label: string) => (
    <label>
      {label}
      <input type="number" min={1} max={32} value={l[k]} onChange={(e) => setL({ ...l, [k]: Number(e.target.value) })} />
    </label>
  );
  return (
    <div className="card limits">
      <strong className="small">Ограничения параллельного выполнения на runner’е</strong>
      <div className="row">
        {num('maxParallel', 'Всего одновременно')}
        {num('maxHeavy', 'Ресурсоёмких (CPU)')}
        {num('maxGpu', 'GPU-задач')}
      </div>
      <div className="actions">
        <button className="small" onClick={() => onSave(l)}>
          Сохранить лимиты
        </button>
      </div>
    </div>
  );
}

function ToolEditor({ initial, tool, isNew, onSave, onDelete }: { initial: ProductionTool; tool?: ProductionTool; isNew?: boolean; onSave: (d: any) => void; onDelete?: () => void }) {
  const [f, setF] = useState({
    id: initial.id,
    name: initial.name,
    description: initial.description,
    command: initial.command,
    timeoutSec: initial.timeoutSec,
    gpu: initial.resources.gpu,
    heavy: initial.resources.heavy,
    roles: initial.roles,
    enabled: initial.enabled,
    paid: initial.paid,
    diagnostic: !!initial.diagnostic,
    progress: initial.progress,
    stdoutTo: initial.stdoutTo ?? '',
    cwd: initial.cwd,
    args: JSON.stringify(initial.args, null, 2),
    params: JSON.stringify(initial.params, null, 2),
    outputs: JSON.stringify(initial.outputs, null, 2),
  });
  const [err, setErr] = useState('');
  // Script tools (process adapter) have command / args / params / outputs; built-in adapters (ElevenLabs) do not.
  const process = (initial.adapter ?? 'process') === 'process';
  const toggleRole = (r: 'architect' | 'executor') => setF({ ...f, roles: f.roles.includes(r) ? f.roles.filter((x) => x !== r) : [...f.roles, r] });
  const save = () => {
    setErr('');
    try {
      const d: Record<string, unknown> = {
        name: f.name,
        description: f.description,
        timeoutSec: Number(f.timeoutSec),
        resources: { gpu: f.gpu, heavy: f.heavy },
        roles: f.roles,
        enabled: f.enabled,
        paid: f.paid,
        diagnostic: f.diagnostic && !f.paid,
      };
      if (process) Object.assign(d, { command: f.command, cwd: f.cwd, progress: f.progress, stdoutTo: f.stdoutTo || null, args: JSON.parse(f.args), params: JSON.parse(f.params), outputs: JSON.parse(f.outputs) });
      if (isNew) d.id = f.id;
      onSave(d);
    } catch (e) {
      setErr(`JSON: ${(e as Error).message}`);
    }
  };
  return (
    <div className="card profile-editor">
      <div className="prov-head">
        <h3>
          {isNew ? 'Новый инструмент' : initial.name} {!isNew && <span className="small muted">v{initial.version}</span>}
        </h3>
        {onDelete && (
          <button className="ghost danger small" onClick={onDelete}>
            Удалить
          </button>
        )}
      </div>
      {tool && (
        <div className="small">
          Доступность: <span className={`avail ${tool.availability}`}>{AVAIL[tool.availability]}</span>
          {tool.availabilityDetail && <span className="muted"> — {tool.availabilityDetail}</span>}
          {tool.checkedAt && <span className="muted"> · проверено {fmtTime(tool.checkedAt)}</span>}
        </div>
      )}
      {isNew && (
        <label>
          ID (латиница, a-z 0-9 _ -)
          <input value={f.id} onChange={(e) => setF({ ...f, id: e.target.value })} />
        </label>
      )}
      <div className="row">
        <label>
          Название
          <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </label>
        <label>
          Таймаут, с
          <input type="number" min={1} value={f.timeoutSec} onChange={(e) => setF({ ...f, timeoutSec: Number(e.target.value) })} />
        </label>
      </div>
      <label>
        Описание (видят агенты)
        <textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      </label>
      <div className="row checks">
        <label className="check small">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> включён
        </label>
        <label className="check small">
          <input type="checkbox" checked={f.roles.includes('executor')} onChange={() => toggleRole('executor')} /> исполнитель
        </label>
        <label className="check small">
          <input type="checkbox" checked={f.roles.includes('architect')} onChange={() => toggleRole('architect')} /> архитектор
        </label>
        <label className="check small">
          <input type="checkbox" checked={f.gpu} onChange={(e) => setF({ ...f, gpu: e.target.checked })} /> GPU
        </label>
        <label className="check small">
          <input type="checkbox" checked={f.heavy} onChange={(e) => setF({ ...f, heavy: e.target.checked })} /> ресурсоёмкий (CPU)
        </label>
        <label className="check small">
          <input type="checkbox" checked={f.paid} disabled={!process} onChange={(e) => setF({ ...f, paid: e.target.checked, diagnostic: e.target.checked ? false : f.diagnostic })} /> платный
        </label>
        <label className="check small" title="Проверка состояния без изменений: агенты могут вызывать инструмент до запуска workflow. Такой вызов не относится к этапу и не регистрирует выходы. Платный инструмент диагностическим быть не может.">
          <input type="checkbox" checked={f.diagnostic} disabled={!process || f.paid} onChange={(e) => setF({ ...f, diagnostic: e.target.checked })} /> диагностический (доступен до запуска workflow)
        </label>
      </div>
      {process ? (
        <>
          <div className="row">
            <label>
              Исполняемый файл (PATH или абсолютный путь; без .bat/.cmd)
              <input value={f.command} onChange={(e) => setF({ ...f, command: e.target.value })} />
            </label>
            <label>
              Рабочая папка (относительно проекта)
              <input value={f.cwd} placeholder="корень проекта" onChange={(e) => setF({ ...f, cwd: e.target.value })} />
            </label>
          </div>
          <div className="row">
            <label>
              Прогресс
              <Select value={f.progress} onChange={(e) => setF({ ...f, progress: e.target.value as any })}>
                <option value="none">нет</option>
                <option value="lines">строки «PROGRESS 0.42» / «PROGRESS 42%»</option>
                <option value="ffmpeg">ffmpeg -progress</option>
              </Select>
            </label>
            <label>
              stdout в файл (имя output_path параметра)
              <input value={f.stdoutTo} onChange={(e) => setF({ ...f, stdoutTo: e.target.value })} />
            </label>
          </div>
          <label>
            Аргументы (JSON: строки с {'{param}'}; группы {'{ "if": "param", "args": [...] }'}) — каждый элемент передаётся отдельно, без shell
            <textarea className="mono" rows={6} value={f.args} onChange={(e) => setF({ ...f, args: e.target.value })} />
          </label>
          <label>
            Параметры (JSON: name, type: string | number | integer | boolean | enum | input_path | output_path | output_dir, required, default, enum, min, max, pattern, description)
            <textarea className="mono" rows={8} value={f.params} onChange={(e) => setF({ ...f, params: e.target.value })} />
          </label>
          <label>
            Ожидаемые выходные файлы (JSON: path с {'{param}'} и *, type артефакта, register, required)
            <textarea className="mono" rows={4} value={f.outputs} onChange={(e) => setF({ ...f, outputs: e.target.value })} />
          </label>
        </>
      ) : (
        <div className="small muted">Адаптер ElevenLabs использует ключ, голос, модель, формат и лимит символов из раздела «Настройки → ElevenLabs».</div>
      )}
      {err && <div className="error small">{err}</div>}
      <div className="actions">
        <button className="primary" onClick={save}>
          {isNew ? 'Добавить' : 'Сохранить'}
        </button>
      </div>
    </div>
  );
}
