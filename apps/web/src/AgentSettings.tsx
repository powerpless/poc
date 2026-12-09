import { useEffect, useState } from 'react';
import type { Agent, ModelOption, ProjectKind, Role } from '@agent-hub/shared';
import { defaultResponsibilities } from '@agent-hub/shared/prompt';
import type { Api } from './api.ts';
import { Icon } from './Icon.tsx';
import { ask } from './Feedback.tsx';
import { Select } from './Select.tsx';

const ROLE_LABEL: Record<Role, string> = { architect: 'Архитектор', executor: 'Исполнитель' };
const PROVIDER_LABEL = { codex: 'GPT · Codex CLI', claude: 'Claude · Claude Code' } as const;

interface PromptPreview {
  system: string;
  responsibilities: string;
  instructions: string;
  full: string;
}

/**
 * Per-project agent settings: display name, role, responsibilities, operator instructions, model.
 * The mandatory system protocol is shown read-only in the preview.
 */
export function AgentSettings({
  api,
  projectId,
  agent,
  projectKind,
  models,
  hasOpenTasks,
  onClose,
  onSaved,
}: {
  api: Api;
  projectId: string;
  agent: Agent;
  projectKind: ProjectKind;
  /** From the runner's CLI status; empty if the runner is offline. */
  models: ModelOption[];
  hasOpenTasks: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const base = `/api/projects/${projectId}/agents/${encodeURIComponent(agent.name)}`;
  const initial = () => ({
    displayName: agent.displayName,
    role: agent.role,
    responsibilities: agent.responsibilities,
    instructions: agent.instructions,
    model: agent.model ?? '',
    maxRuns: agent.maxRuns == null ? '' : String(agent.maxRuns),
  });
  const [form, setForm] = useState(initial);
  const [customModel, setCustomModel] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [busy, setBusy] = useState(false);

  // Re-sync when the agent changes on the server (e.g. after reset, or the other agent's role swap).
  useEffect(() => {
    setForm(initial());
    setPreview(null);
  }, [agent.name, agent.displayName, agent.role, agent.responsibilities, agent.instructions, agent.model, agent.maxRuns]);

  useEffect(() => {
    setCustomModel(!!form.model && !models.some((m) => m.id === form.model));
  }, [models.length, agent.name]);

  const roleDefault = defaultResponsibilities(projectKind, form.role);
  // null = "use the role default"; show the default text so the user can edit from it.
  const responsibilitiesText = form.responsibilities ?? roleDefault;
  const usingDefaultResponsibilities = form.responsibilities === null;

  const dirty =
    form.displayName !== agent.displayName ||
    form.role !== agent.role ||
    form.responsibilities !== agent.responsibilities ||
    form.instructions !== agent.instructions ||
    (form.model || null) !== agent.model ||
    (form.maxRuns === '' ? null : Number(form.maxRuns)) !== agent.maxRuns;

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.patch(base, {
        displayName: form.displayName,
        ...(form.role !== agent.role ? { role: form.role } : {}),
        responsibilities: form.responsibilities,
        instructions: form.instructions,
        model: form.model.trim() || null,
        maxRuns: form.maxRuns === '' ? null : Number(form.maxRuns),
      });
      setMsg({ ok: true, text: 'Сохранено. Применится при следующем запуске агента.' });
      setPreview(null);
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (!(await ask(`Восстановить стандартные настройки агента «${agent.displayName || agent.name}»? Имя, роль, обязанности, инструкции и модель вернутся к значениям по умолчанию.`))) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.post(`${base}/reset`);
      setMsg({ ok: true, text: 'Стандартные настройки восстановлены.' });
      setPreview(null);
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const showPreview = async () => {
    setMsg(null);
    try {
      if (dirty) {
        setMsg({ ok: false, text: 'Предпросмотр показывает сохранённые настройки — сначала сохраните изменения.' });
      }
      setPreview(await api.get<PromptPreview>(`${base}/prompt`));
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const otherRole: Role = agent.role === 'architect' ? 'executor' : 'architect';

  return (
    <div className="card agent-settings">
      <div className="prov-head">
        <div>
          <h3>
            Настройки агента «{agent.displayName || agent.name}» <span className="muted small">· {PROVIDER_LABEL[agent.provider]}</span>
          </h3>
          <div className="muted small">Изменения применяются при следующем запуске агента. Авторизация CLI настраивается в разделе «Настройки».</div>
        </div>
        <button type="button" className="ghost" onClick={onClose} aria-label="Закрыть настройки агента">
          <Icon name="x" />
        </button>
      </div>

      <div className="row">
        <label>
          Имя агента
          <input value={form.displayName} maxLength={60} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder={agent.name} />
          <span className="muted small">
            Отображается в интерфейсе и в промпте. Адрес для сообщений и задач остаётся <code>{agent.name}</code> (на нём держатся история и ветка{' '}
            <code>hub/{agent.name}</code>).
          </span>
        </label>
        <label>
          Роль
          <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })} disabled={hasOpenTasks && form.role === agent.role}>
            <option value={agent.role}>{ROLE_LABEL[agent.role]}</option>
            <option value={otherRole}>{ROLE_LABEL[otherRole]}</option>
          </Select>
          <span className="muted small">
            {hasOpenTasks
              ? 'Смена роли доступна, когда нет открытых задач.'
              : `В команде всегда один архитектор и один исполнитель: при смене роли второй агент получит роль «${ROLE_LABEL[agent.role].toLowerCase()}».`}
          </span>
        </label>
      </div>

      <label>
        Лимит запусков агента
        <input type="number" min={1} max={10000} placeholder="без ограничения" value={form.maxRuns} onChange={(e) => setForm({ ...form, maxRuns: e.target.value })} />
        <span className="muted small">При достижении агент приостанавливается с понятной причиной; «Продолжить» разрешает ещё столько же запусков. Независим от лимита запусков проекта.</span>
      </label>

      <label>
        Модель
        {!customModel ? (
          <Select
            value={form.model}
            onChange={(e) => {
              if (e.target.value === '__custom__') {
                setCustomModel(true);
                return;
              }
              setForm({ ...form, model: e.target.value });
            }}
          >
            <option value="">По умолчанию (из настроек провайдера / CLI)</option>
            {models.map((m) => (
              <option key={m.id} value={m.id} title={m.description}>
                {m.label}
                {m.label !== m.id ? ` — ${m.id}` : ''}
              </option>
            ))}
            <option value="__custom__">Другая модель…</option>
          </Select>
        ) : (
          <div className="inline">
            <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="идентификатор модели" autoFocus />
            <button type="button" onClick={() => setCustomModel(false)} disabled={!models.length}>
              Из списка
            </button>
          </div>
        )}
        <span className="muted small">
          {models.length
            ? agent.provider === 'codex'
              ? 'Список из каталога Codex CLI на машине runner’а.'
              : 'Claude Code не отдаёт список моделей: показаны псевдонимы из справки CLI и известные идентификаторы.'
            : 'Runner не подключён — список моделей недоступен, можно ввести идентификатор вручную.'}
        </span>
      </label>

      <label>
        <span className="label-row">
          Обязанности
          {usingDefaultResponsibilities ? <span className="tag">стандартные для роли</span> : <span className="tag edited">изменены</span>}
        </span>
        <textarea
          rows={6}
          value={responsibilitiesText}
          maxLength={10_000}
          onChange={(e) => setForm({ ...form, responsibilities: e.target.value })}
        />
        {!usingDefaultResponsibilities && (
          <button type="button" className="ghost small fit" onClick={() => setForm({ ...form, responsibilities: null })}>
            Вернуть стандартный текст для роли
          </button>
        )}
      </label>

      <label>
        Системные инструкции
        <textarea
          rows={6}
          value={form.instructions}
          maxLength={20_000}
          onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          placeholder="Например: пиши код на TypeScript со строгой типизацией; комментарии и сообщения — на русском; перед отправкой на ревью запускай npm test."
        />
        <span className="muted small">
          Добавляются после обязательного системного протокола (работа с MCP хаба, задачами, согласованиями и сообщениями). Протокол не редактируется и при
          конфликте имеет приоритет.
        </span>
      </label>

      {msg && <div className={msg.ok ? 'ok-text small' : 'error small'}>{msg.text}</div>}
      <div className="actions">
        <button type="button" className="ghost danger" onClick={reset} disabled={busy}>
          Восстановить стандартные
        </button>
        <button type="button" onClick={showPreview} disabled={busy}>
          Предпросмотр промпта
        </button>
        <button type="button" className="primary" onClick={save} disabled={!dirty || busy}>
          Сохранить
        </button>
      </div>

      {preview && (
        <div className="prompt-preview">
          <div className="small muted">Обязательный системный протокол (не редактируется)</div>
          <pre className="log locked">{preview.system}</pre>
          <div className="small muted">Итоговый промпт целиком — именно его получит CLI при следующем запуске</div>
          <pre className="log">{preview.full}</pre>
        </div>
      )}
    </div>
  );
}
