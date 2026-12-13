import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AUTONOMY_LEVELS,
  HUMAN,
  agentLabel,
  type Approval,
  type Artifact,
  type Review,
  type Autonomy,
  type ModelOption,
  type ProjectKind,
  type Provider,
  type Media,
  type Project,
  type ApprovalPolicy,
  type ProjectState,
  type Run,
  type Task,
  type TaskStatus,
} from '@agent-hub/shared';
import { Api, currentSession, login, logout, type Session } from './api.ts';
import { SettingsView, type SettingsData } from './Settings.tsx';
import { AgentSettings } from './AgentSettings.tsx';
import { ArtifactsPanel, TYPE_LABEL } from './Artifacts.tsx';
import { ReviewHistory, reviewState } from './Reviews.tsx';
import { ArtifactLink, ArtifactViewer, ViewerProvider, type ViewerTarget, renderMarkdown } from './ArtifactViewer.tsx';
import { ProfilesView } from './Profiles.tsx';
import { TemplateSelect, TemplatesView, WorkflowPanel } from './Workflow.tsx';
import { ToolsView } from './Tools.tsx';
import { DiagnosticsView } from './Diagnostics.tsx';
import { Icon } from './Icon.tsx';
import { Skeleton, Toast, ask } from './Feedback.tsx';
import { useAppearance } from './theme.ts';
import { Select } from './Select.tsx';
import { AnimatePresence, motion } from 'motion/react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { AgentsPanel } from './Activity.tsx';
import { ProjectUsage, RunUsageLine } from './Usage.tsx';

const AUTONOMY_INFO: Record<Autonomy, string> = {
  manual: 'Каждую задачу и каждое слияние / приёмку результата одобряете вы',
  review: 'Задачи идут сами, слияние / приёмка результата — после вашего одобрения',
  auto: 'Всё автоматически, вы только наблюдаете',
  bypass: 'Без песочницы и проверок. Только в изолированной среде!',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  proposed: 'Предложена',
  todo: 'К работе',
  in_progress: 'В работе',
  review: 'На ревью',
  merge_pending: 'Ждёт слияния',
  paused: 'Приостановлена',
  done: 'Готово',
  cancelled: 'Отменена',
};

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => {
    currentSession()
      .then(setSession)
      .catch(() => setSession({ authenticated: false }));
  }, []);
  if (!session)
    return (
      <div className="login">
        <Skeleton rows={2} />
      </div>
    );
  if (!session.authenticated) return <Login session={session} onLogin={() => currentSession().then(setSession)} />;
  return <Shell session={session} onLogout={() => void logout().then(() => setSession({ authenticated: false }))} onExpired={() => setSession({ authenticated: false, error: 'Сессия истекла — войдите снова' })} />;
}

// ------------------------------------------------------------------- login

function Login({ session, onLogin }: { session: Session; onLogin: () => void }) {
  const [token, setToken] = useState('');
  const [err, setErr] = useState(session.error ?? '');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await login(token);
      setToken('');
      onLogin();
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <h1>Agent Hub</h1>
        <label>
          Токен администратора
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoFocus autoComplete="current-password" />
        </label>
        <div className="muted small">Токен отправляется один раз: вход сохраняется в защищённой сессии (HttpOnly cookie), сам токен в браузере не хранится.</div>
        {session.cfAccess && <div className="muted small">Включён Cloudflare Access: при входе через Access сессия создаётся автоматически.</div>}
        {err && <div className="error">{err}</div>}
        <button className="primary">Войти</button>
      </form>
    </div>
  );
}

// ------------------------------------------------------------------- shell

function Shell({ session, onLogout, onExpired }: { session: Session; onLogout: () => void; onExpired: () => void }) {
  const api = useMemo(() => {
    const a = new Api();
    a.onUnauthorized = onExpired;
    return a;
  }, []);
  const [projects, setProjects] = useState<Project[]>([]);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('agent-hub.sidebar') === 'collapsed';
    } catch {
      return false;
    }
  });
  const toggleSidebar = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem('agent-hub.sidebar', c ? 'open' : 'collapsed');
      } catch {
        /* ignore */
      }
      return !c;
    });
  };
  const look = useAppearance();
  const [selected, setSelected] = useState<string | null>(() => (location.hash && !['#settings', '#profiles', '#workflows', '#diagnostics'].includes(location.hash) && !location.hash.startsWith('#tools') ? location.hash.slice(1) : null));
  const [state, setState] = useState<ProjectState | null>(null);
  const [online, setOnline] = useState(false);
  const [view, setView] = useState<'project' | 'new' | 'settings' | 'profiles' | 'workflows' | 'tools' | 'diagnostics'>(() =>
    location.hash === '#diagnostics'
      ? 'diagnostics'
      : location.hash === '#settings'
      ? 'settings'
      : location.hash === '#profiles'
        ? 'profiles'
        : location.hash === '#workflows'
          ? 'workflows'
          : location.hash.startsWith('#tools')
            ? 'tools'
            : 'project',
  );
  const [tplVersion, setTplVersion] = useState(0);
  const [toolsVersion, setToolsVersion] = useState(0);
  /** Bumped on knowledge.updated events so the profiles view reloads. */
  const [kbVersion, setKbVersion] = useState(0);
  const creating = view === 'new';
  const setCreating = (v: boolean) => setView(v ? 'new' : 'project');
  const [settingsData, setSettingsData] = useState<SettingsData | null>(null);
  const loadSettings = useCallback(() => api.get<SettingsData>('/api/settings').then(setSettingsData).catch((e) => setError(e.message)), [api]);
  const [error, setError] = useState('');
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const loadProjects = useCallback(() => api.get<Project[]>('/api/projects').then(setProjects).catch((e) => setError(e.message)), [api]);
  const loadState = useCallback(async () => {
    const id = selectedRef.current;
    if (!id) return setState(null);
    try {
      setState(await api.get<ProjectState>(`/api/projects/${id}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);
  useEffect(() => {
    loadSettings();
  }, [loadSettings]);
  useEffect(() => {
    if (view === 'settings' || view === 'profiles' || view === 'workflows' || view === 'diagnostics') location.hash = view;
    if (view === 'tools' && !location.hash.startsWith('#tools')) location.hash = 'tools';
  }, [view]);
  useEffect(() => {
    if (view !== 'settings' && view !== 'profiles' && view !== 'workflows' && view !== 'tools' && view !== 'diagnostics') location.hash = selected ?? '';
    setState(null);
    loadState();
  }, [selected, loadState]);

  // Live updates: coalesce bursts of events into one refetch.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    return api.subscribe(
      (e) => {
        if (e.type === 'hello') return;
        if (e.type === 'runner.status') setSettingsData((d) => (d ? { ...d, runner: e.status } : d));
        if (e.type === 'knowledge.updated') setKbVersion((n) => n + 1);
        if (e.type === 'templates.updated') setTplVersion((n) => n + 1);
        if (e.type === 'tool.updated' || e.type === 'tools.updated') setToolsVersion((n) => n + 1);
        if (e.type === 'settings.updated') setSettingsData((d) => (d ? { ...d, settings: e.settings } : d));
        if (e.type === 'project.updated') loadProjects();
        if (e.type === 'project.deleted') {
          loadProjects();
          if (e.projectId === selectedRef.current) setSelected(null);
          return;
        }
        if ('projectId' in e && e.projectId === selectedRef.current) {
          clearTimeout(t);
          t = setTimeout(loadState, 150);
        }
      },
      (on) => {
        setOnline(on);
        if (on) {
          loadState();
          loadSettings();
        }
      },
    );
  }, [api, loadProjects, loadState, loadSettings]);

  const removeProject = async (p: Project) => {
    if (!(await ask(`Удалить проект «${p.name}» вместе с перепиской и задачами? Репозиторий на диске не трогается.`))) return;
    setError('');
    try {
      await api.del(`/api/projects/${p.id}`);
      if (selectedRef.current === p.id) setSelected(null);
      await loadProjects();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      await loadState();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className={`shell ${collapsed ? 'collapsed' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-name">Agent Hub</span>
          <span className={`dot ${online ? 'on' : ''}`} title={online ? 'Подключено' : 'Нет связи'} />
          <button className="icon-btn sidebar-toggle" title={collapsed ? 'Развернуть меню' : 'Свернуть меню'} aria-label={collapsed ? 'Развернуть меню' : 'Свернуть меню'} onClick={toggleSidebar}>
            <Icon name="panel" />
          </button>
        </div>
        <button className="primary with-icon" onClick={() => setCreating(true)} title="Новый проект">
          <Icon name="plus" /> <span className="lbl">Новый проект</span>
        </button>
        <nav>
          {projects.map((p) => (
            <div key={p.id} className={`proj-row ${p.id === selected && view === 'project' ? 'active' : ''}`}>
              <button className="proj" title={p.name} onClick={() => (setView('project'), setSelected(p.id))}>
                <span className="proj-avatar">{p.name.slice(0, 2)}</span>
                <span className={`status-dot ${p.status}`} title={p.status === 'running' ? 'Работает' : 'На паузе'} />
                <span className="name">{p.name}</span>
              </button>
              <button className="proj-del" title="Удалить проект" aria-label={`Удалить проект ${p.name}`} onClick={() => removeProject(p)}>
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </nav>
        <button className={`ghost nav-settings ${view === 'diagnostics' ? 'active' : ''}`} onClick={() => setView('diagnostics')} title="Диагностика">
          <Icon name="activity" /> <span className="lbl">Диагностика</span>
        </button>
        <button className={`ghost nav-settings ${view === 'tools' ? 'active' : ''}`} onClick={() => setView('tools')} title="Инструменты">
          <Icon name="wrench" /> <span className="lbl">Инструменты</span>
        </button>
        <button className={`ghost nav-settings ${view === 'workflows' ? 'active' : ''}`} onClick={() => setView('workflows')} title="Workflow">
          <Icon name="workflow" /> <span className="lbl">Workflow</span>
        </button>
        <button className={`ghost nav-settings ${view === 'profiles' ? 'active' : ''}`} onClick={() => setView('profiles')} title="Профили">
          <Icon name="book" /> <span className="lbl">Профили</span>
        </button>
        <button className={`ghost nav-settings ${view === 'settings' ? 'active' : ''}`} onClick={() => setView('settings')} title="Настройки">
          <Icon name="sliders" /> <span className="lbl">Настройки</span>
          {settingsData && !settingsData.runner.online && <span className="warn-dot" title="Runner не подключён" />}
        </button>
        <button className="ghost nav-settings" onClick={look.toggle} title={look.resolved === 'dark' ? 'Светлая тема' : 'Тёмная тема'}>
          <Icon name={look.resolved === 'dark' ? 'sun' : 'moon'} /> <span className="lbl">{look.resolved === 'dark' ? 'Светлая тема' : 'Тёмная тема'}</span>
        </button>
        <button className="ghost nav-settings" onClick={onLogout} title={session.user ? `Вы вошли как ${session.user}` : undefined}>
          <Icon name="logout" /> <span className="lbl">Выйти</span>
        </button>
      </aside>
      <main>
        <Toast message={error} onClose={() => setError('')} />
        {view === 'diagnostics' ? (
          <DiagnosticsView api={api} refreshKey={toolsVersion} />
        ) : view === 'tools' ? (
          <ToolsView api={api} refreshKey={toolsVersion} />
        ) : view === 'workflows' ? (
          <TemplatesView api={api} refreshKey={tplVersion} />
        ) : view === 'profiles' ? (
          <ProfilesView api={api} refreshKey={kbVersion} onOpenProject={(id) => (setView('project'), setSelected(id))} />
        ) : view === 'settings' ? (
          <SettingsView api={api} data={settingsData} reload={loadSettings} />
        ) : creating ? (
          <NewProject
            api={api}
            onCreated={(id) => {
              setCreating(false);
              loadProjects();
              setSelected(id);
            }}
            onCancel={() => setCreating(false)}
          />
        ) : state ? (
          <ProjectView
            api={api}
            state={state}
            act={act}
            onDelete={() => removeProject(state.project)}
            models={{ codex: settingsData?.runner.providers.codex?.models, claude: settingsData?.runner.providers.claude?.models }}
            runnerOnline={settingsData ? settingsData.runner.online : true}
          />
        ) : (
          <div className="empty">Выберите проект слева или создайте новый.</div>
        )}
      </main>
    </div>
  );
}

// ------------------------------------------------------------- new project

/** Profile picker (reusable instructions + knowledge base). */
function ProfileSelect({ api, value, onChange, compact }: { api: Api; value: string; onChange: (id: string) => void; compact?: boolean }) {
  const [list, setList] = useState<{ id: string; name: string; activeCount: number }[]>([]);
  useEffect(() => {
    api.get('/api/profiles').then(setList).catch(() => {});
  }, [api]);
  const select = (
    <Select value={value} onChange={(e) => onChange(e.target.value)} title="Профиль проекта">
      <option value="">{compact ? 'Без профиля' : '— без профиля —'}</option>
      {list.map((p) => (
        <option key={p.id} value={p.id}>
          {compact ? p.name : `${p.name} (действующих правил: ${p.activeCount})`}
        </option>
      ))}
    </Select>
  );
  if (compact) return select;
  return (
    <label>
      Профиль проекта
      {select}
      <span className="muted small">Общие инструкции, стандарты, критерии качества и база знаний. Профили создаются в разделе «Профили».</span>
    </label>
  );
}

const APPROVAL_POLICY_INFO: Record<ApprovalPolicy, string> = {
  MANUAL: 'Точки согласования этапов закрывает владелец.',
  AUTOMATIC:
    'Точки согласования закрываются автоматически, когда этап выполнил все правила: задачи приняты, обязательное ревью пройдено, обязательные артефакты зарегистрированы. Решение привязывается к версиям и SHA-256 и помечается как автоматическое. Этапы с вариантами на выбор всё равно ждут владельца. Не зависит от режима автономности; лимиты платных операций действуют как обычно.',
};

function NewProject({ api, onCreated, onCancel }: { api: Api; onCreated: (id: string) => void; onCancel: () => void }) {
  const [f, setF] = useState({
    name: '',
    goal: '',
    repoPath: '',
    repoUrl: '',
    autoPush: false,
    baseBranch: 'main',
    autonomy: 'review' as Autonomy,
    approvalPolicy: 'MANUAL' as ApprovalPolicy,
    profileId: '',
    workflowTemplateId: '',
    architect: 'codex',
    executor: 'claude',
    maxRuns: 60,
    maxIterations: 3,
  });
  const [source, setSource] = useState<'new' | 'clone' | 'local'>('new');
  const [kind, setKind] = useState<ProjectKind>('development');
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.type === 'number' ? Number(e.target.value) : e.target.value });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const s = await api.post<ProjectState>('/api/projects', {
        ...f,
        kind,
        approvalPolicy: kind === 'production' ? f.approvalPolicy : 'MANUAL',
        profileId: f.profileId || null,
        workflowTemplateId: f.workflowTemplateId || null,
        repoPath: source === 'local' ? f.repoPath.trim() : '',
        repoUrl: kind === 'development' && source === 'clone' ? f.repoUrl.trim() : '',
        autoPush: kind === 'development' && source === 'clone' && f.autoPush,
        architect: { provider: f.architect },
        executor: { provider: f.executor },
      });
      onCreated(s.project.id);
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  return (
    <form className="card form" onSubmit={submit}>
      <h2>Новый проект</h2>
      <label>
        Название
        <input value={f.name} onChange={set('name')} required autoFocus />
      </label>
      <label>
        Цель — что должно получиться
        <textarea rows={6} value={f.goal} onChange={set('goal')} placeholder="Опишите продукт, ограничения, стек, критерии готовности…" />
      </label>
      <div className="field">
        <span className="label">Тип проекта</span>
        <div className="segmented two" role="radiogroup" aria-label="Тип проекта">
          {(
            [
              ['development', 'Development', 'код в git-репозитории'],
              ['production', 'Production', 'документы, медиа, любые файлы'],
            ] as const
          ).map(([id, label, hint]) => (
            <button key={id} type="button" role="radio" aria-checked={kind === id}
              className={kind === id ? 'active' : ''}
              onClick={() => {
                setKind(id);
                if (id === 'production' && source === 'clone') setSource('new');
              }}
            >
              <strong>{label}</strong> <span className="seg-hint">— {hint}</span>
            </button>
          ))}
        </div>
        <span className="muted small">
          {kind === 'development'
            ? 'Агенты работают в git: у каждого своя рабочая копия (worktree), результат — коммиты, ревью и слияние в базовую ветку.'
            : 'Одна общая рабочая папка проекта. Исполнитель создаёт файлы (документы, изображения, аудио, видео и т.д.), архитектор проверяет их. Задача завершается приёмкой результата — без обязательных коммитов и слияний. Git можно использовать по желанию.'}
        </span>
      </div>
      {kind === 'production' ? (
        <>
          <div className="field">
            <span className="label">Рабочая папка на runner’е</span>
            <div className="segmented two" role="radiogroup" aria-label="Рабочая папка">
              {(
                [
                  ['new', 'Создать новую'],
                  ['local', 'Существующая папка'],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" role="radio" aria-checked={source === id} className={source === id ? 'active' : ''} onClick={() => setSource(id)}>
                  {label}
                </button>
              ))}
            </div>
            <span className="muted small">
              {source === 'local'
                ? 'Папка будет создана, если её нет. Она не может совпадать с папкой другого проекта или быть вложенной в неё, а также быть корнем диска или домашней папкой целиком.'
                : 'Runner создаст отдельную папку в своей рабочей директории (workspace/projects/…).'}
            </span>
          </div>
          {source === 'local' && (
            <label>
              Путь к папке на машине runner’а
              <input value={f.repoPath} onChange={set('repoPath')} placeholder="C:\work\my-campaign" required />
            </label>
          )}
        </>
      ) : (
        <>
        <div className="field">
          <span className="label">Код проекта</span>
          <div className="segmented" role="radiogroup">
            {(
              [
                ['new', 'Новый репозиторий'],
                ['clone', 'Клонировать из Git'],
                ['local', 'Локальная папка'],
              ] as const
            ).map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={source === id} className={source === id ? 'active' : ''} onClick={() => setSource(id)}>
                {label}
              </button>
            ))}
          </div>
          <span className="muted small">
            {source === 'new' && 'Runner создаст пустой git-репозиторий в своей рабочей папке.'}
            {source === 'clone' && 'Runner склонирует репозиторий (GitHub, GitLab…) сразу после создания проекта. Для приватных — токен в Настройках → Git, либо вход в git на машине runner’а.'}
            {source === 'local' && 'Существующий git-репозиторий на машине runner’а. В нём должна быть открыта базовая ветка без незакоммиченных изменений.'}
          </span>
        </div>
        {source === 'clone' && (
          <>
            <label>
              URL репозитория
              <input value={f.repoUrl} onChange={set('repoUrl')} placeholder="https://github.com/user/repo.git" required />
            </label>
            <label className="check">
              <input type="checkbox" checked={f.autoPush} onChange={(e) => setF({ ...f, autoPush: e.target.checked })} />
              Отправлять (push) базовую ветку в удалённый репозиторий после каждого слияния
            </label>
          </>
        )}
        <div className="row">
          {source === 'local' && (
            <label>
              Путь к репозиторию на машине runner’а
              <input value={f.repoPath} onChange={set('repoPath')} placeholder="C:\projects\my-app" required />
            </label>
          )}
          <label>
            Базовая ветка
            <input value={f.baseBranch} onChange={set('baseBranch')} />
            {source === 'clone' && <span className="muted small">Если такой ветки нет — возьмём основную ветку репозитория.</span>}
          </label>
        </div>
          </>
      )}
      <ProfileSelect api={api} value={f.profileId} onChange={(profileId) => setF({ ...f, profileId })} />
      <label>
        Workflow
        <TemplateSelect api={api} value={f.workflowTemplateId} onChange={(workflowTemplateId) => setF({ ...f, workflowTemplateId })} />
        <span className="muted small">Последовательные этапы с ревью и точками согласования. Шаблон фиксируется при создании проекта; запуск — кнопкой в проекте.</span>
      </label>
      <div className="row">
        <label>
          Архитектор
          <Select value={f.architect} onChange={set('architect')}>
            <option value="codex">GPT (Codex)</option>
            <option value="claude">Claude</option>
          </Select>
        </label>
        <label>
          Исполнитель
          <Select value={f.executor} onChange={set('executor')}>
            <option value="claude">Claude</option>
            <option value="codex">GPT (Codex)</option>
          </Select>
        </label>
      </div>
      {kind === 'production' && (
        <label>
          Согласование этапов workflow
          <Select value={f.approvalPolicy} onChange={set('approvalPolicy')}>
            <option value="MANUAL">Вручную — решает владелец</option>
            <option value="AUTOMATIC">Автоматически — после выполнения всех правил этапа</option>
          </Select>
          <span className="muted small">{APPROVAL_POLICY_INFO[f.approvalPolicy]}</span>
        </label>
      )}
      <label>
        Автономность
        <Select value={f.autonomy} onChange={set('autonomy')}>
          {AUTONOMY_LEVELS.map((a) => (
            <option key={a} value={a}>
              {a} — {AUTONOMY_INFO[a]}
            </option>
          ))}
        </Select>
      </label>
      <div className="row">
        <label>
          Лимит запусков агентов
          <input type="number" min={1} value={f.maxRuns} onChange={set('maxRuns')} />
        </label>
        <label>
          Автоматических циклов исправлений
          <input type="number" min={1} value={f.maxIterations} onChange={set('maxIterations')} />
        </label>
      </div>
      {err && <div className="error">{err}</div>}
      <div className="actions">
        <button type="button" className="ghost" onClick={onCancel}>
          Отмена
        </button>
        <button className="primary">Создать</button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------ project view

function ProjectView({
  api,
  state,
  act,
  onDelete,
  models,
  runnerOnline = true,
}: {
  api: Api;
  runnerOnline?: boolean;
  state: ProjectState;
  act: (fn: () => Promise<unknown>) => void;
  onDelete: () => void;
  models: Partial<Record<Provider, ModelOption[]>>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const editingAgent = state.agents.find((a) => a.name === editing) ?? null;
  const { project: p, agents, tasks, messages, approvals, runs, media, artifacts } = state;
  const labels = Object.fromEntries(agents.map((a) => [a.name, agentLabel(a)]));
  const production = p.kind === 'production';
  const base = `/api/projects/${p.id}`;
  const pending = approvals.filter((a) => a.status === 'pending');
  const [tab, setTab] = useState<'chat' | 'tasks' | 'runs'>('chat');
  /** Third column: artifacts (production) or runs. */
  const [side, setSide] = useState<'artifacts' | 'runs'>('artifacts');
  const showArtifacts = production && side === 'artifacts';
  const [viewer, setViewer] = useState<ViewerTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <ViewerProvider open={setViewer}>
    {viewer && (
      <ArtifactViewer
        api={api}
        projectId={p.id}
        target={viewer}
        artifacts={artifacts}
        tasks={tasks}
        reviews={state.reviews ?? []}
        approvals={approvals}
        workflow={state.workflow ?? null}
        labels={labels}
        act={act}
        onClose={() => setViewer(null)}
      />
    )}
    <div className="project">
      <header className="phead2">
        <div className="phead-title">
          <h2>
            {p.name} <span className={`kind-badge ${p.kind}`}>{p.kind === 'production' ? 'Production' : 'Development'}</span>
          </h2>
          <span className={`run-pill ${p.status}`}>
            <span className="status-dot running-dot" /> {p.status === 'running' ? 'работает' : 'на паузе'}
          </span>
          <span className="meta-chip" title={AUTONOMY_INFO[p.autonomy]}>
            режим: {p.autonomy}
          </span>
          {production && p.approvalPolicy === 'AUTOMATIC' && (
            <span className="meta-chip auto" title={APPROVAL_POLICY_INFO.AUTOMATIC}>
              согласование: авто
            </span>
          )}
          <span className="muted small phead-meta" title={p.repoPath || undefined}>
            {p.kind === 'production' ? p.repoPath || 'папка создаётся runner’ом…' : p.repoUrl || p.repoPath || 'репозиторий будет создан runner’ом'} · запусков {p.runCount}/{p.maxRuns}
          </span>
        </div>
        <div className="phead-actions">
          {p.status === 'running' ? (
            <button className="with-icon" onClick={() => act(() => api.patch(base, { status: 'paused' }))}>
              <Icon name="pause" size={14} /> Пауза
            </button>
          ) : (
            <button className="primary with-icon" onClick={() => act(() => api.patch(base, { status: 'running' }))}>
              <Icon name="play" size={14} /> Запустить
            </button>
          )}
          <button className="icon-btn bordered" onClick={() => setSettingsOpen(true)} title="Настройки проекта: профиль, режим, лимиты">
            <Icon name="sliders" size={16} />
          </button>
          <Menu.Root>
            <Menu.Trigger asChild>
              <button className="icon-btn bordered" aria-label="Ещё">
                <Icon name="more" size={16} />
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="menu" align="end" sideOffset={4}>
                <Menu.Item className="menu-item danger" onSelect={onDelete}>
                  <Icon name="trash" size={15} /> Удалить проект
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </header>
      <AnimatePresence>
        {settingsOpen && (
          <ProjectSettingsDrawer key="drawer" api={api} project={p} act={act} onClose={() => setSettingsOpen(false)} />
        )}
      </AnimatePresence>
      {p.autonomy === 'bypass' && <div className="warn">Режим bypass: агенты выполняют любые команды без песочницы.</div>}
      {p.kind === 'development' && p.repoUrl && (
        <div className="repo-bar">
          <span className="repo-icon" aria-hidden>
            ⎇
          </span>
          <a href={/^https?:\/\//.test(p.repoUrl) ? p.repoUrl.replace(/\.git$/, '') : undefined} target="_blank" rel="noreferrer" className="repo-url">
            {p.repoUrl}
          </a>
          <span className="muted small">{p.repoPath ? `→ ${p.repoPath}` : 'клонируется…'}</span>
          <label className="check small">
            <input type="checkbox" checked={p.autoPush} onChange={(e) => act(() => api.patch(base, { autoPush: e.target.checked }))} />
            push после слияния
          </label>
          <button className="small" onClick={() => act(() => api.post(`${base}/sync`, { push: false }))} title="git fetch + обновить базовую ветку из origin">
            <Icon name="download" size={14} /> Получить изменения
          </button>
          <button className="small" onClick={async () => (await ask(`Отправить ветку ${p.baseBranch} в ${p.repoUrl}?`)) && act(() => api.post(`${base}/sync`, { push: true }))}>
            <Icon name="upload" size={14} /> Отправить (push)
          </button>
        </div>
      )}

      {pending.length > 0 && (
        <section className="approvals decisions">
          <h3>
            <Icon name="alert" size={16} /> Нужно ваше решение ({pending.length})
          </h3>
          {pending.map((a) => (
            <ApprovalCard
              key={a.id}
              a={a}
              production={production}
              artifactUrl={(id, v) => api.artifactUrl(id, v, true)}
              onResolve={(decision, response) => act(() => api.post(`/api/approvals/${a.id}`, { decision, response }))}
              onStageDecision={(stageId, decision, comment) => act(() => api.post(`/api/workflow/stages/${stageId}/decision`, { decision, comment }))}
            />
          ))}
        </section>
      )}
      <AgentsPanel
        agents={agents}
        runs={runs}
        tasks={tasks}
        workflow={state.workflow ?? null}
        projectRunning={p.status === 'running'}
        runnerOnline={runnerOnline}
        pendingDecisions={pending.length}
        labels={labels}
        editing={editing}
        onEdit={setEditing}
        onWake={(name) => act(() => api.post(`${base}/agents/${name}/wake`))}
        onResume={(name) => act(() => api.post(`${base}/agents/${name}/resume`))}
      />
      {editingAgent && (
        <AgentSettings
          api={api}
          projectId={p.id}
          agent={editingAgent}
          projectKind={p.kind}
          models={models[editingAgent.provider] ?? []}
          hasOpenTasks={tasks.some((t) => !['done', 'cancelled'].includes(t.status))}
          onClose={() => setEditing(null)}
          onSaved={() => act(async () => {})}
        />
      )}

      <WorkflowPanel
        api={api}
        projectId={p.id}
        workflow={state.workflow ?? null}
        tasks={tasks}
        reviews={state.reviews ?? []}
        artifacts={artifacts}
        agents={agents}
        approvals={approvals}
        act={act}
      />


      <div className="tabs">
        <button className={tab === 'chat' ? 'active' : ''} onClick={() => setTab('chat')}>
          Переписка
        </button>
        <button className={tab === 'tasks' ? 'active' : ''} onClick={() => setTab('tasks')}>
          Задачи ({tasks.filter((t) => !['done', 'cancelled'].includes(t.status)).length})
        </button>
        <button className={tab === 'runs' ? 'active' : ''} onClick={() => setTab('runs')}>
          {production ? `Артефакты (${artifacts.length}) / запуски` : 'Запуски'}
        </button>
      </div>

      <div className="split">
        <div className={`pane ${tab === 'chat' ? 'show' : ''}`}>
          <Chat
            messages={messages}
            agents={agents.map((a) => a.name)}
            labels={labels}
            onSend={(to, body) => act(() => api.post(`${base}/messages`, { to, body }))}
            onDelete={(id) => act(() => api.del(`${base}/messages/${id}`))}
            onClear={async () => (await ask('Очистить всю переписку проекта? Задачи и код останутся.')) && act(() => api.del(`${base}/messages`))}
            mediaUrl={(id) => api.mediaUrl(id)}
          />
        </div>
        <div className={`pane ${tab === 'tasks' ? 'show' : ''}`}>
          <Tasks
            tasks={tasks}
            production={production}
            artifacts={artifacts}
            reviews={state.reviews ?? []}
            labels={labels}
            maxFixCycles={p.maxIterations}
            artifactUrl={(id, v) => api.artifactUrl(id, v, true)}
            onCancel={(id) => act(() => api.post(`${base}/tasks/${id}/cancel`))}
            onCreate={(title, description) => act(() => api.post(`${base}/tasks`, { title, description }))}
            onResume={(id, comment) => act(() => api.post(`${base}/tasks/${id}/resume`, { comment }))}
            onAccept={(id, comment) => act(() => api.post(`${base}/tasks/${id}/accept`, { comment }))}
          />
        </div>
        <div className={`pane ${tab === 'runs' ? 'show' : ''}`}>
          {production && (
            <div className="pane-tabs" role="tablist" aria-label="Правая колонка">
              <button role="tab" aria-selected={side === 'artifacts'} className={side === 'artifacts' ? 'active' : ''} onClick={() => setSide('artifacts')}>
                Артефакты ({artifacts.length})
              </button>
              <button role="tab" aria-selected={side === 'runs'} className={side === 'runs' ? 'active' : ''} onClick={() => setSide('runs')}>
                Запуски
              </button>
            </div>
          )}
          {showArtifacts ? (
            <ArtifactsPanel api={api} artifacts={artifacts} tasks={tasks} labels={labels} />
          ) : (
            <>
          <MediaList media={media} mediaUrl={(id) => api.mediaUrl(id)} onDelete={async (id) => (await ask('Удалить аудио из хаба? Файл в репозитории останется.')) && act(() => api.del(`/api/media/${id}`))} />
          <ProjectUsage api={api} projectId={p.id} version={runs.map((r) => `${r.id}:${r.status}`).join(",")} />
          <Runs runs={runs} />
            </>
          )}
        </div>
      </div>
    </div>
    </ViewerProvider>
  );
}

/** Rarely changed project settings, out of the page header. */
function ProjectSettingsDrawer({ api, project: p, act, onClose }: { api: Api; project: Project; act: (fn: () => Promise<unknown>) => void; onClose: () => void }) {
  const base = `/api/projects/${p.id}`;
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const num = (key: 'maxIterations' | 'maxTechRetries' | 'maxTaskMinutes', max: number) => (
    <input
      type="number"
      min={0}
      max={max}
      value={p[key]}
      onChange={(e) => {
        const v = Number(e.target.value);
        if (Number.isInteger(v) && v >= 0 && v <= max) act(() => api.patch(base, { [key]: v }));
      }}
    />
  );
  return (
    <motion.div className="drawer-overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <motion.aside
        className="drawer card"
        role="dialog"
        aria-label="Настройки проекта"
        initial={{ x: 40, opacity: 0 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: 40, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 420, damping: 38 }}
      >
        <div className="drawer-head">
          <h3>Настройки проекта</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
            <Icon name="x" />
          </button>
        </div>
        <ProfileSelect api={api} value={p.profileId ?? ''} onChange={(profileId) => act(() => api.patch(base, { profileId: profileId || null }))} />
        <label>
          Режим автономности
          <Select value={p.autonomy} onChange={(e) => act(() => api.patch(base, { autonomy: e.target.value }))}>
            {AUTONOMY_LEVELS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </Select>
          <span className="muted small">{AUTONOMY_INFO[p.autonomy]}</span>
        </label>
        {p.autonomy === 'bypass' && <div className="warn small">Режим bypass: агенты выполняют любые команды без песочницы.</div>}
        {p.kind === 'production' && (
          <label>
            Согласование этапов workflow
            <Select value={p.approvalPolicy} onChange={(e) => act(() => api.patch(base, { approvalPolicy: e.target.value }))}>
              <option value="MANUAL">Вручную — решает владелец</option>
              <option value="AUTOMATIC">Автоматически — после выполнения всех правил этапа</option>
            </Select>
            <span className="muted small">
              {APPROVAL_POLICY_INFO[p.approvalPolicy]} Смена политики действует на новые решения: прошлые решения и уже ожидающие точки согласования не меняются.
            </span>
          </label>
        )}
        <div className="row">
          <label>
            Циклов исправлений
            {num('maxIterations', 20)}
            <span className="muted small">Сколько раз подряд задачу можно вернуть на доработку до паузы.</span>
          </label>
          <label>
            Повторов при сбоях
            {num('maxTechRetries', 20)}
            <span className="muted small">Перезапуски после технической ошибки (CLI, сеть, таймаут).</span>
          </label>
        </div>
        <label>
          Макс. минут на задачу
          {num('maxTaskMinutes', 10080)}
          <span className="muted small">Дольше — пауза до вашего решения. 0 — без ограничения.</span>
        </label>
        <div className="muted small">Изменения сохраняются сразу.</div>
      </motion.aside>
    </motion.div>
  );
}

function ApprovalDetails({ text }: { text: string }) {
  const long = text.length > 400 || text.split(String.fromCharCode(10)).length > 6;
  const [open, setOpen] = useState(false);
  return (
    <>
      <pre className={`details ${long && !open ? 'folded' : ''}`}>{text}</pre>
      {long && (
        <button className="fold-btn" onClick={() => setOpen(!open)}>
          {open ? 'свернуть' : 'показать целиком'}
        </button>
      )}
    </>
  );
}

function ApprovalCard({
  a,
  production,
  artifactUrl,
  onResolve,
  onStageDecision,
}: {
  a: Approval;
  production: boolean;
  artifactUrl: (id: string, version: number) => string;
  onResolve: (d: 'approved' | 'rejected', r: string) => void;
  /** Workflow gates: approve / request changes / reject. */
  onStageDecision: (stageId: string, d: 'approve' | 'changes' | 'reject', comment: string) => void;
}) {
  const [resp, setResp] = useState('');
  const kind = { task: 'Новая задача', merge: production ? 'Приёмка результата' : 'Слияние', question: 'Вопрос', escalation: 'Эскалация', knowledge: 'Правило базы знаний', stage: 'Согласование этапа workflow', tool: 'Платная операция инструмента', rollback: 'Возврат workflow к этапу' }[a.kind];
  return (
    <div className="approval card">
      <div className="small muted">
        {kind} · от {a.requestedBy}
      </div>
      <strong>{a.title}</strong>
      {a.details && <ApprovalDetails text={a.details} />}
      {a.artifactVersions?.length > 0 && (
        <div className="small">
          <span className="muted">Решение относится к версиям: </span>
          {a.artifactVersions.map((r, i) => (
            <span key={r.artifactId + r.version}>
              {i > 0 && ', '}
              <ArtifactLink artifactId={r.artifactId} version={r.version} approvalId={a.id}>
                {r.name ?? r.path} v{r.version}
              </ArtifactLink>
              <a className="dl-icon" href={artifactUrl(r.artifactId, r.version)} download title="Скачать" aria-label="Скачать">
                ⤓
              </a>
            </span>
          ))}
        </div>
      )}
      <textarea rows={2} placeholder={a.kind === 'question' ? 'Ваш ответ…' : 'Комментарий (необязательно)'} value={resp} onChange={(e) => setResp(e.target.value)} />
      <div className="actions">
        {a.kind === 'question' ? (
          <button className="primary" onClick={() => onResolve('approved', resp)} disabled={!resp.trim()}>
            Ответить
          </button>
        ) : a.kind === 'stage' && a.stageId ? (
          <>
            <button className="ghost danger" onClick={async () => (await ask('Отклонить результат этапа? Workflow будет приостановлен.')) && onStageDecision(a.stageId!, 'reject', resp)}>
              Отклонить
            </button>
            <button onClick={() => onStageDecision(a.stageId!, 'changes', resp)}>Запросить изменения</button>
            <button className="primary" onClick={() => onStageDecision(a.stageId!, 'approve', resp)} title="Если агенты предложили варианты — выберите вариант в панели workflow">
              Утвердить
            </button>
          </>
        ) : (
          <>
            <button className="ghost danger" onClick={() => onResolve('rejected', resp)}>
              Отклонить
            </button>
            <button className="primary" onClick={() => onResolve('approved', resp)}>
              Одобрить
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Chat({
  messages,
  agents,
  labels,
  onSend,
  onDelete,
  onClear,
  mediaUrl,
}: {
  messages: ProjectState['messages'];
  agents: string[];
  /** address → display name */
  labels: Record<string, string>;
  onSend: (to: string | null, body: string) => void;
  onDelete: (id: number) => void;
  onClear: () => void;
  mediaUrl: (id: string) => string;
}) {
  const [to, setTo] = useState<string>(agents[0] ?? '');
  const [body, setBody] = useState('');
  const end = useRef<HTMLDivElement>(null);
  // Braces matter: newer Chrome returns a Promise from scrollIntoView, and React would call it as a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);
  const send = (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    onSend(to || null, body.trim());
    setBody('');
  };
  return (
    <div className="chat">
      <div className="chat-head">
        <span className="muted small">{messages.length} сообщ.</span>
        <button className="ghost danger small" onClick={onClear} disabled={!messages.length}>
          Очистить чат
        </button>
      </div>
      <div className="msgs">
        <AnimatePresence initial={false} mode="popLayout">
        {messages.map((m) => (
          <motion.div
            key={m.id}
            layout="position"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.15 } }}
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
            className={`msg from-${m.from === HUMAN ? 'human' : m.from === 'system' ? 'system' : 'agent'}`}
          >
            <div className="meta">
              <strong>{labels[m.from] ?? m.from}</strong> → {m.to ? (labels[m.to] ?? m.to) : 'все'} · {new Date(m.createdAt).toLocaleTimeString()}
              {m.taskId && <span className="tag">{m.taskId}</span>}
              <button className="msg-del" title="Удалить сообщение" aria-label="Удалить сообщение" onClick={() => onDelete(m.id)}>
                <Icon name="x" size={13} />
              </button>
            </div>
            <MessageBody body={m.body} system={m.from === 'system'} />
            {m.mediaId && <AudioPlayer src={mediaUrl(m.mediaId)} />}
          </motion.div>
        ))}
        </AnimatePresence>
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={send}>
        <Select value={to} onChange={(e) => setTo(e.target.value)}>
          {agents.map((a) => (
            <option key={a} value={a}>
              → {labels[a] ?? a}
            </option>
          ))}
          <option value="">→ все</option>
        </Select>
        <textarea
          rows={2}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && send(e)}
          placeholder="Сообщение агентам (Ctrl+Enter)"
        />
        <button className="primary">Отправить</button>
      </form>
    </div>
  );
}

/** Message text: markdown for people and agents (sanitised), plain for system notes; long ones folded. */
function MessageBody({ body, system }: { body: string; system: boolean }) {
  const long = body.length > (system ? 220 : 600) || body.split('\n').length > (system ? 2 : 8);
  const [open, setOpen] = useState(false);
  const html = useMemo(() => (system ? '' : renderMarkdown(body)), [body, system]);
  return (
    <>
      {system ? (
        <div className={`body plain ${long && !open ? 'folded sys' : ''}`}>{body}</div>
      ) : (
        <div className={`body markdown-msg ${long && !open ? 'folded' : ''}`} dangerouslySetInnerHTML={{ __html: html }} />
      )}
      {long && (
        <button className="fold-btn" onClick={() => setOpen(!open)}>
          {open ? 'свернуть' : 'показать целиком'}
        </button>
      )}
    </>
  );
}

function Tasks({
  tasks,
  production,
  artifacts,
  reviews,
  labels,
  maxFixCycles,
  artifactUrl,
  onCancel,
  onCreate,
  onResume,
  onAccept,
}: {
  tasks: Task[];
  production: boolean;
  artifacts: Artifact[];
  reviews: Review[];
  labels: Record<string, string>;
  maxFixCycles: number;
  artifactUrl: (artifactId: string, version: number) => string;
  onCancel: (id: string) => void;
  onCreate: (t: string, d: string) => void;
  onResume: (id: string, comment: string) => void;
  onAccept: (id: string, comment: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const order: TaskStatus[] = ['paused', 'proposed', 'review', 'merge_pending', 'in_progress', 'todo', 'done', 'cancelled'];
  const [comment, setComment] = useState<Record<string, string>>({});
  const sorted = [...tasks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  return (
    <div className="tasks">
      {sorted.length === 0 && <div className="muted">Задач пока нет — архитектор создаст их после запуска.</div>}
      <AnimatePresence initial={false} mode="popLayout">
      {sorted.map((t) => {
        const tr = reviews.filter((r) => r.taskId === t.id);
        return (
        <motion.details
          key={t.id}
          layout="position"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.15 } }}
          transition={{ type: 'spring', stiffness: 420, damping: 36 }}
          className={`task ${t.status}`}
          open={t.status === 'paused' || undefined}
        >
          <summary>
            <span className={`pill ${t.status}`}>{production && t.status === 'merge_pending' ? 'Ждёт приёмки' : STATUS_LABEL[t.status]}</span>
            <span className="title">{t.title}</span>
            <span className="muted small">
              → {labels[t.assignee ?? ''] ?? t.assignee}
              {t.submissions > 0 && ` · итерация ${t.submissions}`}
              {t.iterations > 0 && ` · запросов изменений ${t.iterations} (лимит циклов ${maxFixCycles})`}
            </span>
          </summary>
          <div className="review-state small">
            <span className="muted">Ревью:</span> {reviewState(t, tr, production)}
          </div>
          {t.status === 'paused' && (
            <div className="paused-box">
              <strong>Задача приостановлена</strong>
              <div className="small">{t.pausedReason || 'Причина не указана.'}</div>
              <textarea
                rows={2}
                placeholder="Комментарий для исполнителя (необязательно)"
                value={comment[t.id] ?? ''}
                onChange={(e) => setComment({ ...comment, [t.id]: e.target.value })}
              />
              <div className="actions left">
                <button className="primary small" onClick={() => onResume(t.id, comment[t.id] ?? '')}>
                  Ещё один цикл исправлений
                </button>
                <button className="small" onClick={async () => (await ask('Принять последнюю сданную версию как есть, несмотря на замечания?')) && onAccept(t.id, comment[t.id] ?? '')}>
                  Принять как есть
                </button>
                <button className="ghost danger small" onClick={() => onCancel(t.id)}>
                  Отменить задачу
                </button>
              </div>
            </div>
          )}
          <div className="small muted">
            {t.id} · создал {t.createdBy}
          </div>
          {t.description && <pre className="details">{t.description}</pre>}
          {t.deliverables?.length > 0 && (
            <>
              <div className="small muted">Результаты ({t.deliverables.length})</div>
              <ul className="deliverables">
                {t.deliverables.map((d) => {
                  // The exact version bound to this submission (production artifact registry).
                  const ref = t.artifactVersions?.find((r) => r.path === d);
                  const art = ref && artifacts.find((a) => a.id === ref.artifactId);
                  return (
                    <li key={d}>
                      {ref ? (
                        <ArtifactLink artifactId={ref.artifactId} version={ref.version}>
                          <code>{d}</code>
                        </ArtifactLink>
                      ) : (
                        <code>{d}</code>
                      )}
                      {ref && (
                        <span className="small muted">
                          {' '}
                          · {art ? TYPE_LABEL[art.type] : 'артефакт'} v{ref.version}
                          {art && art.latestVersion > ref.version ? ` (последняя v${art.latestVersion})` : ''}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {t.summary && (
            <>
              <div className="small muted">Отчёт исполнителя</div>
              <pre className="details">{t.summary}</pre>
            </>
          )}
          {tr.length > 0 ? (
            <ReviewHistory reviews={tr} labels={labels} artifactUrl={artifactUrl} />
          ) : (
            t.reviewNotes && (
              <>
                <div className="small muted">Замечания ревью</div>
                <pre className="details">{t.reviewNotes}</pre>
              </>
            )
          )}
          {!['done', 'cancelled', 'paused'].includes(t.status) && (
            <button className="ghost danger small" onClick={() => onCancel(t.id)}>
              Отменить задачу
            </button>
          )}
        </motion.details>
        );
      })}
      </AnimatePresence>
      {!adding ? (
        <button className="ghost newtask-btn" onClick={() => setAdding(true)} title="Поставить задачу исполнителю напрямую, минуя архитектора">
          <Icon name="plus" size={14} /> Задача исполнителю
        </button>
      ) : (
        <form
          className="newtask"
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            onCreate(title.trim(), desc.trim());
            setTitle('');
            setDesc('');
            setAdding(false);
          }}
        >
          <div className="small muted">Задача исполнителю напрямую</div>
          <input autoFocus placeholder="Заголовок" value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setAdding(false)} />
          <textarea rows={3} placeholder="Описание и критерии готовности" value={desc} onChange={(e) => setDesc(e.target.value)} />
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setAdding(false)}>
              Отмена
            </button>
            <button className="primary" disabled={!title.trim()}>
              Добавить
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function AudioPlayer({ src }: { src: string }) {
  return (
    <div className="audio">
      <audio controls preload="none" src={src} />
      <a href={src} download className="small">
        скачать
      </a>
    </div>
  );
}

function MediaList({ media, mediaUrl, onDelete }: { media: Media[]; mediaUrl: (id: string) => string; onDelete: (id: string) => void }) {
  if (!media.length) return null;
  const chars = media.reduce((n, m) => n + m.chars, 0);
  return (
    <details className="media-list" open>
      <summary>
        <strong>Аудио ({media.length})</strong>
        <span className="muted small"> · {chars.toLocaleString()} симв. ElevenLabs</span>
      </summary>
      {media.map((m) => (
        <div key={m.id} className="media-item">
          <div className="small">
            <Icon name={m.kind === 'speech' ? 'volume' : 'music'} size={14} /> <strong>{m.path}</strong>
            <span className="muted">
              {' '}
              · {m.agent} · {(m.bytes / 1024).toFixed(0)} KB{m.voice ? ` · ${m.voice}` : ''}
            </span>
            <button className="msg-del" title="Удалить" aria-label={`Удалить ${m.path}`} onClick={() => onDelete(m.id)}>
              <Icon name="x" size={13} />
            </button>
          </div>
          <AudioPlayer src={mediaUrl(m.id)} />
        </div>
      ))}
    </details>
  );
}

function Runs({ runs }: { runs: Run[] }) {
  if (!runs.length) return <div className="muted">Запусков ещё не было. Нужен подключённый runner.</div>;
  return (
    <div className="runs">
      {runs.map((r, i) => (
        <details key={r.id} className={`run ${r.status}`} open={i === 0 && r.status === 'running'}>
          <summary>
            <span className={`state ${r.status}`}>{r.status}</span>
            <strong>{r.agent}</strong>
            <span className="muted small">
              {new Date(r.startedAt).toLocaleTimeString()} — {r.reason}
            </span>
          </summary>
          <RunUsageLine run={r} />
          <pre className="log">{r.log || '…'}</pre>
        </details>
      ))}
    </div>
  );
}
