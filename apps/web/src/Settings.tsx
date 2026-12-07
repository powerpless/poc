import { useEffect, useState } from 'react';
import type { AuthMode, GitSettings, Provider, ProviderSettings, ProviderStatus, RunnerStatus, Settings } from '@agent-hub/shared';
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

export function SettingsView({ api, data, reload }: { api: Api; data: SettingsData | null; reload: () => void }) {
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
      <div className="providers">
        {(['codex', 'claude'] as Provider[]).map((p) => (
          <ProviderCard key={p} api={api} provider={p} settings={data.settings.providers[p]} status={r.providers[p]} online={r.online} onSaved={reload} />
        ))}
      </div>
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

  const command = async (action: 'check' | 'test' | 'login' | 'logout') => {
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
            {provider === 'codex'
              ? '«Войти» запустит вход по коду устройства: ниже появятся ссылка и код — откройте ссылку, войдите в ChatGPT и введите код.'
              : '«Войти» откроет окно входа Claude на машине runner’а. Для удалённого runner’а удобнее токен: выполните там `claude setup-token` и вставьте результат.'}
          </div>
          {provider === 'claude' && (
            <label>
              Токен подписки (необязательно)
              <input type="password" value={oauthToken} onChange={(e) => setOauthToken(e.target.value)} placeholder={settings.hasOauthToken ? '•••••••• сохранён' : 'sk-ant-oat…'} autoComplete="off" />
            </label>
          )}
          <div className="actions left">
            <button type="button" className="primary" disabled={!online || activity?.running} onClick={() => command('login')}>
              Войти
            </button>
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
            {{ test: 'Проверка подключения', login: 'Вход', logout: 'Выход', check: 'Статус' }[activity.action] ?? activity.action}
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
