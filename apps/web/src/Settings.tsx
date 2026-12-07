import { useEffect, useState } from 'react';
import { ELEVENLABS_FORMATS } from '@agent-hub/shared';
import type { Agent, AuthMode, ElevenLabsSettings, GitSettings, Provider, ProviderAction, ProviderSettings, ProviderStatus, RunnerStatus, Settings } from '@agent-hub/shared';
import type { Api } from './api.ts';

export interface SettingsData {
  settings: Settings;
  runner: RunnerStatus;
}

const META: Record<Provider, { title: string; cli: string; sub: string; efforts: string[]; keyHint: string; urlHint: string }> = {
  codex: {
    title: 'GPT',
    cli: 'Codex CLI',
    sub: 'ChatGPT Plus / Pro',
    efforts: ['', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    keyHint: 'sk-…',
    urlHint: 'https://api.openai.com/v1 или адрес прокси',
  },
  claude: {
    title: 'Claude',
    cli: 'Claude Code',
    sub: 'Claude Pro / Max',
    efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
    keyHint: 'sk-ant-…',
    urlHint: 'пусто = api.anthropic.com, или адрес прокси',
  },
};

const MODES: { id: AuthMode; label: string; hint: (p: Provider) => string }[] = [
  { id: 'cli', label: 'Как в CLI', hint: () => 'Использовать текущий вход и конфиг CLI на машине runner’а (config.toml, переменные окружения).' },
  { id: 'subscription', label: 'Подписка', hint: (p) => `${META[p].sub}. API-ключи из окружения игнорируются.` },
  { id: 'api_key', label: 'API-ключ / прокси', hint: () => 'Ключ и, при необходимости, свой адрес API (шлюз, прокси, совместимый сервис).' },
];

export function SettingsView({
  api,
  data,
  reload,
  onOpenAgent,
}: {
  api: Api;
  data: SettingsData | null;
  reload: () => void;
  onOpenAgent: (projectId: string, agent: string) => void;
}) {
  if (!data) return <div className="empty">Загрузка настроек…</div>;
  const r = data.runner;
  return (
    <div className="settings">
      <h2>Настройки</h2>
      <div className={`card runner-card ${r.online ? 'online' : ''}`}>
        <span className={`dot ${r.online ? 'on' : ''}`} />
        <div>
          <strong>Runner {r.online ? 'подключён' : 'не подключён'}</strong>
          <div className="muted small">
            {r.online
              ? `${r.host} · ${r.platform} — агенты запускаются на этой машине, вход в CLI выполняется тоже на ней`
              : 'Запустите runner (npm run runner или десктоп-приложение), чтобы проверять и подключать провайдеров'}
          </div>
        </div>
      </div>
      <AgentsOverview api={api} onOpenAgent={onOpenAgent} />
      <div className="providers">
        {(['codex', 'claude'] as Provider[]).map((p) => (
          <ProviderCard key={p} api={api} provider={p} settings={data.settings.providers[p]} status={r.providers[p]} online={r.online} onSaved={reload} />
        ))}
      </div>
      <ElevenLabsCard api={api} el={data.settings.elevenlabs} onSaved={reload} />
      <GitCard api={api} git={data.settings.git} onSaved={reload} />
      <p className="muted small">
        Ключи и токены хранятся на хабе и отдаются только runner’у; в интерфейс они не возвращаются. Используйте только официальные CLI —
        извлекать OAuth-токены подписок для сторонних программ запрещено условиями OpenAI и Anthropic.
      </p>
    </div>
  );
}

function ProviderCard({
  api,
  provider,
  settings,
  status,
  online,
  onSaved,
}: {
  api: Api;
  provider: Provider;
  settings: ProviderSettings;
  status?: ProviderStatus;
  online: boolean;
  onSaved: () => void;
}) {
  const meta = META[provider];
  const [form, setForm] = useState(settings);
  const [apiKey, setApiKey] = useState('');
  const [oauthToken, setOauthToken] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setForm(settings);
  }, [settings]);

  const dirty =
    apiKey !== '' ||
    oauthToken !== '' ||
    (['enabled', 'authMode', 'baseUrl', 'model', 'effort', 'profile'] as const).some((k) => form[k] !== settings[k]);

  const save = async (extra: Partial<ProviderSettings> = {}) => {
    setBusy(true);
    setMsg('');
    try {
      await api.req('PUT', `/api/settings/providers/${provider}`, {
        enabled: form.enabled,
        authMode: form.authMode,
        baseUrl: form.baseUrl.trim(),
        model: form.model.trim(),
        effort: form.effort,
        profile: form.profile.trim(),
        ...(apiKey ? { apiKey: apiKey.trim() } : {}),
        ...(oauthToken ? { oauthToken: oauthToken.trim() } : {}),
        ...extra,
      });
      setApiKey('');
      setOauthToken('');
      setMsg('Сохранено');
      onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const command = async (action: ProviderAction) => {
    setMsg('');
    try {
      if (dirty) await save();
      await api.post(`/api/settings/providers/${provider}/${action}`);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const state = !form.enabled ? 'off' : !status ? 'unknown' : !status.installed ? 'bad' : status.test ? (status.test.ok ? 'ok' : 'bad') : status.loggedIn ? 'ok' : status.loggedIn === null ? 'unknown' : 'bad';
  const stateLabel = { off: 'отключён', unknown: 'не проверен', bad: 'не подключён', ok: 'подключён' }[state];
  const activity = status?.activity;

  return (
    <div className="card provider">
      <div className="prov-head">
        <div>
          <h3>
            {meta.title} <span className="muted small">· {meta.cli}</span>
          </h3>
          <span className={`conn ${state}`}>{stateLabel}</span>
        </div>
        <label className="switch">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          включён
        </label>
      </div>

      <div className="status-box small">
        {status ? (
          <>
            <div>{status.installed ? <>Версия: {status.version}</> : <span className="error">CLI не установлен на машине runner’а</span>}</div>
            <div>Авторизация: {status.auth}</div>
            {status.test && (
              <div className={status.test.ok ? 'ok-text' : 'error'}>
                Проверка {new Date(status.test.at).toLocaleTimeString()}: {status.test.ok ? `успешно, ${(status.test.ms / 1000).toFixed(1)} с` : 'ошибка'}
              </div>
            )}
          </>
        ) : (
          <div className="muted">{online ? 'Статус ещё не получен' : 'Runner не подключён'}</div>
        )}
      </div>

      <div className="segmented" role="radiogroup">
        {MODES.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={form.authMode === m.id} className={form.authMode === m.id ? 'active' : ''} onClick={() => setForm({ ...form, authMode: m.id })}>
            {m.label}
          </button>
        ))}
      </div>
      <div className="muted small">{MODES.find((m) => m.id === form.authMode)!.hint(provider)}</div>

      {form.authMode === 'api_key' && (
        <>
          <label>
            API-ключ
            <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={settings.hasApiKey ? '•••••••• сохранён — введите, чтобы заменить' : meta.keyHint} autoComplete="off" />
          </label>
          <label>
            Адрес API (base URL)
            <input value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder={meta.urlHint} />
          </label>
          {settings.hasApiKey && (
            <button type="button" className="ghost danger small" onClick={() => save({ apiKey: '' })}>
              Удалить сохранённый ключ
            </button>
          )}
        </>
      )}

      {form.authMode === 'subscription' && (
        <div className="sub-box">
          <div className="small">
            {provider === 'codex' ? (
              <>
                <b>Войти через браузер</b> — откроется страница входа ChatGPT на компьютере, где работает runner (подходит, когда runner на этом же
                компьютере). <b>По коду устройства</b> — для runner’а на сервере: ниже появятся ссылка и код. Этот способ нужно сначала разрешить в ChatGPT →
                Настройки → Безопасность → «вход по коду устройства для Codex».
              </>
            ) : (
              '«Войти» откроет окно входа Claude на машине runner’а. Для удалённого runner’а удобнее токен: выполните там `claude setup-token` и вставьте результат.'
            )}
          </div>
          {provider === 'claude' && (
            <label>
              Токен подписки (необязательно)
              <input type="password" value={oauthToken} onChange={(e) => setOauthToken(e.target.value)} placeholder={settings.hasOauthToken ? '•••••••• сохранён' : 'sk-ant-oat…'} autoComplete="off" />
            </label>
          )}
          <div className="actions left">
            <button type="button" className="primary" disabled={!online || activity?.running} onClick={() => command('login')}>
              {provider === 'codex' ? 'Войти через браузер' : 'Войти'}
            </button>
            {provider === 'codex' && (
              <button type="button" disabled={!online || activity?.running} onClick={() => command('login_device')}>
                По коду устройства
              </button>
            )}
            <button type="button" className="ghost danger" disabled={!online || activity?.running} onClick={() => confirm(`Выйти из ${meta.cli} на машине runner’а?`) && command('logout')}>
              Выйти
            </button>
            {provider === 'claude' && settings.hasOauthToken && (
              <button type="button" className="ghost danger small" onClick={() => save({ oauthToken: '' })}>
                Удалить токен
              </button>
            )}
          </div>
        </div>
      )}

      <div className="row">
        <label>
          Модель по умолчанию
          <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="пусто = по умолчанию CLI" />
        </label>
        <label>
          Глубина рассуждений
          <select value={form.effort} onChange={(e) => setForm({ ...form, effort: e.target.value })}>
            {meta.efforts.map((x) => (
              <option key={x} value={x}>
                {x || 'по умолчанию'}
              </option>
            ))}
          </select>
        </label>
      </div>
      {provider === 'codex' && (
        <label>
          Профиль Codex <span className="muted">($CODEX_HOME/&lt;имя&gt;.config.toml)</span>
          <input value={form.profile} onChange={(e) => setForm({ ...form, profile: e.target.value })} placeholder="например: max" />
        </label>
      )}

      {activity && (
        <div className="activity">
          <div className="small muted">
            {{ test: 'Проверка подключения', login: 'Вход через браузер', login_device: 'Вход по коду устройства', logout: 'Выход', check: 'Статус' }[activity.action] ?? activity.action}
            {activity.running ? ' — выполняется…' : ''}
          </div>
          <pre className="log">
            <Linkify text={activity.output || '…'} />
          </pre>
        </div>
      )}

      {msg && <div className={msg === 'Сохранено' ? 'ok-text small' : 'error small'}>{msg}</div>}
      <div className="actions">
        <button type="button" className="ghost" disabled={!online} onClick={() => command('check')}>
          Обновить статус
        </button>
        <button type="button" disabled={!online || activity?.running} onClick={() => command('test')}>
          Проверить подключение
        </button>
        <button type="button" className="primary" disabled={!dirty || busy} onClick={() => save()}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

interface VoiceInfo {
  voiceId: string;
  name: string;
  category: string;
  labels: Record<string, string>;
  previewUrl: string | null;
}

const EL_MODELS = ['eleven_multilingual_v2', 'eleven_v3', 'eleven_flash_v2_5', 'eleven_turbo_v2_5'];

function ElevenLabsCard({ api, el, onSaved }: { api: Api; el: ElevenLabsSettings; onSaved: () => void }) {
  const [form, setForm] = useState(el);
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [voices, setVoices] = useState<VoiceInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setForm(el);
  }, [el]);

  const fields = ['enabled', 'baseUrl', 'voiceId', 'voiceName', 'modelId', 'outputFormat', 'maxCharsPerRequest'] as const;
  const dirty = key !== '' || fields.some((k) => form[k] !== el[k]);

  const save = async (extra: Partial<ElevenLabsSettings> = {}) => {
    setMsg(null);
    try {
      await api.req('PUT', '/api/settings/elevenlabs', {
        enabled: form.enabled,
        baseUrl: form.baseUrl.trim(),
        voiceId: form.voiceId.trim(),
        voiceName: form.voiceName,
        modelId: form.modelId.trim(),
        outputFormat: form.outputFormat,
        maxCharsPerRequest: form.maxCharsPerRequest,
        ...(key ? { apiKey: key.trim() } : {}),
        ...extra,
      });
      setKey('');
      setMsg({ ok: true, text: 'Сохранено' });
      onSaved();
      return true;
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      return false;
    }
  };

  const test = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (dirty && !(await save())) return;
      const r = await api.post<{ subscription: { tier: string; characterCount: number; characterLimit: number; resetAt: string | null } | null; voices?: number }>(
        '/api/settings/elevenlabs/test',
      );
      const s = r.subscription;
      setMsg({
        ok: true,
        text: s
          ? `Ключ работает · тариф ${s.tier} · использовано ${s.characterCount.toLocaleString()} из ${s.characterLimit.toLocaleString()} символов${s.resetAt ? ` · сброс ${new Date(s.resetAt).toLocaleDateString()}` : ''}`
          : `Ключ работает (голосов: ${r.voices}); у ключа нет доступа к данным подписки`,
      });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const loadVoices = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (dirty && !(await save())) return;
      setVoices(await api.get<VoiceInfo[]>('/api/elevenlabs/voices'));
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const selected = voices?.find((v) => v.voiceId === form.voiceId);
  const ready = el.enabled && el.hasApiKey && !!el.voiceId;

  return (
    <div className="card git-card">
      <div className="prov-head">
        <div>
          <h3>ElevenLabs — озвучка и звуки</h3>
          <span className={`conn ${ready ? 'ok' : el.enabled ? 'bad' : 'off'}`}>
            {ready ? 'подключено' : !el.enabled ? 'отключено' : !el.hasApiKey ? 'нет ключа' : 'не выбран голос'}
          </span>
        </div>
        <label className="switch">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          включено
        </label>
      </div>
      <div className="muted small">
        Исполнитель получает инструменты: озвучить текст в аудиофайл, сгенерировать звуковой эффект, посмотреть список голосов. Файлы сохраняются в
        репозиторий и коммитятся вместе с кодом, а в чате проекта появляется плеер.
      </div>
      <div className="row">
        <label>
          API-ключ
          <input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={el.hasApiKey ? '•••••••• сохранён — введите, чтобы заменить' : 'sk_…'}
            autoComplete="off"
          />
          <span className="muted small">elevenlabs.io → Developers → API Keys. Права: Text to Speech, Sound Effects, Voices (read), User (read).</span>
        </label>
        <label>
          Адрес API
          <input value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder="https://api.elevenlabs.io" />
          <span className="muted small">Можно указать региональный сервер или прокси.</span>
        </label>
      </div>
      <div className="row">
        <label>
          Голос по умолчанию
          {voices ? (
            <select
              value={form.voiceId}
              onChange={(e) => {
                const v = voices.find((x) => x.voiceId === e.target.value);
                setForm({ ...form, voiceId: e.target.value, voiceName: v?.name ?? '' });
              }}
            >
              <option value="">— выберите —</option>
              {voices.map((v) => (
                <option key={v.voiceId} value={v.voiceId}>
                  {v.name}
                  {Object.values(v.labels).length ? ` · ${Object.values(v.labels).slice(0, 3).join(', ')}` : ''}
                </option>
              ))}
            </select>
          ) : (
            <div className="inline">
              <input value={form.voiceName ? `${form.voiceName} (${form.voiceId})` : form.voiceId} readOnly placeholder="не выбран" />
              <button type="button" onClick={loadVoices} disabled={busy || (!el.hasApiKey && !key)}>
                Выбрать…
              </button>
            </div>
          )}
          {selected?.previewUrl && <audio controls preload="none" src={selected.previewUrl} className="preview" />}
        </label>
        <label>
          Модель
          <input list="el-models" value={form.modelId} onChange={(e) => setForm({ ...form, modelId: e.target.value })} />
          <datalist id="el-models">
            {EL_MODELS.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <span className="muted small">eleven_multilingual_v2 — качество и русский язык, flash — быстро и дёшево.</span>
        </label>
      </div>
      <div className="row">
        <label>
          Формат файла
          <select value={form.outputFormat} onChange={(e) => setForm({ ...form, outputFormat: e.target.value })}>
            {ELEVENLABS_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          <span className="muted small">mp3 192 kbps — с тарифа Creator, WAV 44.1 кГц — с тарифа Pro.</span>
        </label>
        <label>
          Лимит символов на один запрос
          <input type="number" min={100} max={40000} value={form.maxCharsPerRequest} onChange={(e) => setForm({ ...form, maxCharsPerRequest: Number(e.target.value) })} />
          <span className="muted small">ElevenLabs списывает символы; длинный текст агент разобьёт на части.</span>
        </label>
      </div>
      {msg && <div className={msg.ok ? 'ok-text small' : 'error small'}>{msg.text}</div>}
      <div className="actions">
        {el.hasApiKey && (
          <button type="button" className="ghost danger" onClick={() => confirm('Удалить сохранённый ключ ElevenLabs?') && save({ apiKey: '' })}>
            Удалить ключ
          </button>
        )}
        <button type="button" onClick={test} disabled={busy || (!el.hasApiKey && !key)}>
          Проверить ключ
        </button>
        <button type="button" className="primary" disabled={!dirty || busy} onClick={() => save()}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

type AgentRow = Agent & { projectName: string };

/** Agent settings live per project; this lists them all and jumps to the editor. */
function AgentsOverview({ api, onOpenAgent }: { api: Api; onOpenAgent: (projectId: string, agent: string) => void }) {
  const [rows, setRows] = useState<AgentRow[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api
      .get<AgentRow[]>('/api/agents')
      .then(setRows)
      .catch((e) => setErr((e as Error).message));
  }, [api]);
  const byProject = new Map<string, AgentRow[]>();
  for (const r of rows ?? []) byProject.set(r.projectId, [...(byProject.get(r.projectId) ?? []), r]);
  return (
    <div className="card git-card agents-overview">
      <div>
        <h3>Агенты проектов</h3>
        <div className="muted small">
          Имя, роль, обязанности, системные инструкции и модель задаются для каждого проекта отдельно. Нажмите «Настроить» — откроется проект с редактором
          агента. То же доступно в самом проекте: кнопка «⚙ настроить» на карточке агента над чатом.
        </div>
      </div>
      {err && <div className="error small">{err}</div>}
      {rows && !rows.length && <div className="muted small">Проектов пока нет — создайте проект, и здесь появятся его агенты.</div>}
      {[...byProject.entries()].map(([pid, agents]) => (
        <div key={pid} className="ov-project">
          <div className="small">
            <strong>{agents[0].projectName}</strong>
          </div>
          {agents.map((a) => (
            <div key={a.id} className="ov-agent">
              <span>
                <strong>{a.displayName || a.name}</strong>{' '}
                <span className="muted small">
                  {a.role === 'architect' ? 'архитектор' : 'исполнитель'} · {a.provider === 'codex' ? 'GPT' : 'Claude'} · {a.model || 'модель по умолчанию'}
                </span>
                {(a.instructions || a.responsibilities !== null) && <span className="tag">свои инструкции</span>}
              </span>
              <button type="button" className="small" onClick={() => onOpenAgent(pid, a.name)}>
                ⚙ Настроить
              </button>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function GitCard({ api, git, onSaved }: { api: Api; git: GitSettings; onSaved: () => void }) {
  const [form, setForm] = useState(git);
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    setForm(git);
  }, [git]);
  const dirty = token !== '' || (['username', 'authorName', 'authorEmail'] as const).some((k) => form[k] !== git[k]);
  const save = async (extra: Partial<GitSettings> = {}) => {
    setMsg('');
    try {
      await api.req('PUT', '/api/settings/git', {
        username: form.username.trim(),
        authorName: form.authorName.trim(),
        authorEmail: form.authorEmail.trim(),
        ...(token ? { token: token.trim() } : {}),
        ...extra,
      });
      setToken('');
      setMsg('Сохранено');
      onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="card git-card">
      <div>
        <h3>Git и удалённые репозитории</h3>
        <div className="muted small">
          Нужен для клонирования и push приватных репозиториев по HTTPS. Без токена runner использует вход в git на своей машине (Git Credential
          Manager, SSH-ключи).
        </div>
      </div>
      <div className="row">
        <label>
          Токен доступа
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={git.hasToken ? '•••••••• сохранён — введите, чтобы заменить' : 'GitHub: ghp_… / github_pat_…'}
            autoComplete="off"
          />
          <span className="muted small">GitHub: Settings → Developer settings → Fine-grained token, права Contents: Read and write.</span>
        </label>
        <label>
          Имя пользователя для токена
          <input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="x-access-token" />
          <span className="muted small">GitHub — x-access-token, GitLab — oauth2.</span>
        </label>
      </div>
      <div className="row">
        <label>
          Автор коммитов — имя
          <input value={form.authorName} onChange={(e) => setForm({ ...form, authorName: e.target.value })} />
        </label>
        <label>
          Автор коммитов — email
          <input value={form.authorEmail} onChange={(e) => setForm({ ...form, authorEmail: e.target.value })} />
        </label>
      </div>
      {msg && <div className={msg === 'Сохранено' ? 'ok-text small' : 'error small'}>{msg}</div>}
      <div className="actions">
        {git.hasToken && (
          <button type="button" className="ghost danger" onClick={() => confirm('Удалить сохранённый токен Git?') && save({ token: '' })}>
            Удалить токен
          </button>
        )}
        <button type="button" className="primary" disabled={!dirty} onClick={() => save()}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

function Linkify({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s'")]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <a key={i} href={p} target="_blank" rel="noreferrer">
            {p}
          </a>
        ) : (
          p
        ),
      )}
    </>
  );
}
