import { useCallback, useEffect, useMemo, useState } from 'react';
import { KB_CATEGORIES, KB_STATUSES, type KbCategory, type KbEntry, type KbScope, type KbStatus, type KbVersion, type Profile, type ProfileFile } from '@agent-hub/shared';
import type { Api } from './api.ts';
import { fmtSize } from './Artifacts.tsx';

export const KB_CATEGORY_LABEL: Record<KbCategory, string> = {
  GUIDELINE: 'Руководство',
  STANDARD: 'Стандарт',
  REFERENCE: 'Референс',
  DECISION: 'Решение',
  LESSON_LEARNED: 'Извлечённый урок',
  TECHNICAL_RULE: 'Техническое правило',
  QUALITY_RULE: 'Правило качества',
  OTHER: 'Другое',
};
const STATUS_LABEL: Record<KbStatus, string> = { DRAFT: 'Черновик', ACTIVE: 'Действует', DEPRECATED: 'Устарело' };
const SCOPE_LABEL: Record<KbScope, string> = { all: 'оба агента', architect: 'архитектор', executor: 'исполнитель' };
const fmtDate = (s: string) => new Date(s).toLocaleString([], { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });

type ProfileSummary = Profile & { projects: { id: string; name: string }[]; entryCount: number; activeCount: number; proposalCount: number };
type Proposal = KbVersion & { approval: { approvalId: string; projectId: string } | null };
interface ProfileDetail {
  profile: Profile;
  entries: KbEntry[];
  files: ProfileFile[];
  proposals: Proposal[];
  projects: { id: string; name: string; kind: string }[];
}

/** Project Profiles: reusable instructions + knowledge base, shared by several projects. */
export function ProfilesView({ api, refreshKey, onOpenProject }: { api: Api; refreshKey: number; onOpenProject: (id: string) => void }) {
  const [list, setList] = useState<ProfileSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api.get<ProfileSummary[]>('/api/profiles').then(setList).catch((e) => setError(e.message)), [api]);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const create = async () => {
    const name = prompt('Название нового профиля');
    if (!name?.trim()) return;
    try {
      const p = await api.post<Profile>('/api/profiles', { name: name.trim() });
      await load();
      setSelected(p.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const importProfile = async (file: File) => {
    setError('');
    try {
      const data = JSON.parse(await file.text());
      const r = await api.post<{ profile: Profile; entries: number; files: number }>('/api/profiles/import', data);
      await load();
      setSelected(r.profile.id);
      alert(`Профиль «${r.profile.name}» импортирован: записей ${r.entries}, файлов ${r.files}.`);
    } catch (e) {
      setError(`Импорт не удался: ${(e as Error).message}`);
    }
  };

  return (
    <div className="profiles">
      <div className="profiles-head">
        <h2>Профили проектов</h2>
        <div className="actions left">
          <button className="primary" onClick={create}>
            + Новый профиль
          </button>
          <label className="file-btn">
            Импорт профиля (JSON)
            <input type="file" accept=".json,application/json" hidden onChange={(e) => e.target.files?.[0] && importProfile(e.target.files[0])} />
          </label>
        </div>
      </div>
      <p className="muted small">
        Профиль — переиспользуемый контекст: общие инструкции, инструкции архитектора и исполнителя, стандарты, критерии качества, база знаний и референсы.
        Его можно подключить к нескольким проектам; агенты получают только действующие утверждённые правила своего профиля.
      </p>
      {error && (
        <div className="error banner" onClick={() => setError('')}>
          {error}
        </div>
      )}
      <div className="profiles-grid">
        <nav className="profile-list">
          {list.length === 0 && <div className="muted small">Профилей пока нет.</div>}
          {list.map((p) => (
            <button key={p.id} className={`profile-item ${selected === p.id ? 'active' : ''}`} onClick={() => setSelected(p.id)}>
              <strong>{p.name}</strong>
              <span className="small muted">
                правил {p.activeCount}/{p.entryCount} · проектов {p.projects.length}
              </span>
              {p.proposalCount > 0 && <span className="tag edited">предложений: {p.proposalCount}</span>}
            </button>
          ))}
        </nav>
        {selected ? (
          <ProfileEditor key={selected} api={api} id={selected} refreshKey={refreshKey} onChanged={load} onDeleted={() => (setSelected(null), load())} onOpenProject={onOpenProject} />
        ) : (
          <div className="empty">Выберите профиль слева или создайте новый.</div>
        )}
      </div>
    </div>
  );
}

function ProfileEditor({
  api,
  id,
  refreshKey,
  onChanged,
  onDeleted,
  onOpenProject,
}: {
  api: Api;
  id: string;
  refreshKey: number;
  onChanged: () => void;
  onDeleted: () => void;
  onOpenProject: (id: string) => void;
}) {
  const [d, setD] = useState<ProfileDetail | null>(null);
  const [tab, setTab] = useState<'instructions' | 'kb' | 'proposals' | 'files' | 'io'>('instructions');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(() => api.get<ProfileDetail>(`/api/profiles/${id}`).then(setD).catch((e) => setMsg({ ok: false, text: e.message })), [api, id]);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setMsg(null);
    try {
      await fn();
      await load();
      onChanged();
      if (ok) setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  if (!d) return <div className="empty">Загрузка…</div>;
  const tabs = [
    ['instructions', 'Инструкции'],
    ['kb', `База знаний (${d.entries.length})`],
    ['proposals', `Предложения (${d.proposals.length})`],
    ['files', `Референсы (${d.files.length})`],
    ['io', 'Импорт / экспорт'],
  ] as const;

  return (
    <div className="card profile-editor">
      <div className="prov-head">
        <div>
          <h3>{d.profile.name}</h3>
          <div className="small muted">
            Проекты:{' '}
            {d.projects.length
              ? d.projects.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && ', '}
                    <a href={`#${p.id}`} onClick={(e) => (e.preventDefault(), onOpenProject(p.id))}>
                      {p.name}
                    </a>
                  </span>
                ))
              : 'пока не подключён ни к одному проекту'}
          </div>
        </div>
        <button className="ghost danger small" onClick={() => confirm(`Удалить профиль «${d.profile.name}» вместе с базой знаний и референсами? Проекты останутся, но без профиля.`) && run(() => api.del(`/api/profiles/${id}`).then(onDeleted))}>
          Удалить профиль
        </button>
      </div>
      <div className="pane-tabs wrap" role="tablist">
        {tabs.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>
      {msg && <div className={msg.ok ? 'ok-text small' : 'error small'}>{msg.text}</div>}
      {tab === 'instructions' && <InstructionsTab profile={d.profile} onSave={(patch) => run(() => api.patch(`/api/profiles/${id}`, patch), 'Сохранено. Применится со следующего запуска агентов.')} />}
      {tab === 'kb' && <KnowledgeTab api={api} profileId={id} entries={d.entries} files={d.files} run={run} />}
      {tab === 'proposals' && <ProposalsTab api={api} proposals={d.proposals} run={run} />}
      {tab === 'files' && <FilesTab api={api} profileId={id} files={d.files} entries={d.entries} run={run} />}
      {tab === 'io' && <ImportExportTab api={api} profile={d.profile} run={run} />}
    </div>
  );
}

// ------------------------------------------------------------ instructions

function InstructionsTab({ profile, onSave }: { profile: Profile; onSave: (patch: Partial<Profile>) => void }) {
  const [f, setF] = useState(profile);
  useEffect(() => setF(profile), [profile]);
  const fields: [keyof Profile, string, string, number][] = [
    ['description', 'Описание', 'Для чего этот профиль', 2],
    ['generalInstructions', 'Общие инструкции', 'Применяются к обоим агентам во всех проектах профиля', 5],
    ['architectInstructions', 'Инструкции архитектора', 'Только для архитектора (приоритетнее общих)', 4],
    ['executorInstructions', 'Инструкции исполнителя', 'Только для исполнителя (приоритетнее общих)', 4],
    ['technicalStandards', 'Технические стандарты', 'Форматы, инструменты, соглашения', 4],
    ['qualityCriteria', 'Критерии качества', 'По ним архитектор оценивает результаты', 4],
  ];
  const dirty = (['name', ...fields.map((x) => x[0])] as (keyof Profile)[]).some((k) => f[k] !== profile[k]);
  return (
    <div className="form-grid">
      <label>
        Название
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      </label>
      {fields.map(([k, label, hint, rows]) => (
        <label key={k}>
          {label}
          <textarea rows={rows} value={String(f[k] ?? '')} placeholder={hint} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
        </label>
      ))}
      <div className="muted small">
        Порядок приоритета инструкций в промпте агента: системный протокол Agent Hub → текущая задача → требования проекта → настройки агента в проекте →
        инструкции профиля (роль, затем общие, стандарты, критерии качества) → база знаний.
      </div>
      <div className="actions">
        <button className="primary" disabled={!dirty || !f.name.trim()} onClick={() => onSave(f)}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------- knowledge base

function KnowledgeTab({ api, profileId, entries, files, run }: { api: Api; profileId: string; entries: KbEntry[]; files: ProfileFile[]; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const [category, setCategory] = useState<KbCategory | ''>('');
  const [status, setStatus] = useState<'ACTIVE' | 'INACTIVE' | ''>('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<KbEntry | 'new' | null>(null);
  const shown = entries.filter((e) => {
    const v = e.active ?? e.versions[0];
    if (category && v.category !== category) return false;
    if (status === 'ACTIVE' && !e.active) return false;
    if (status === 'INACTIVE' && e.active) return false;
    if (q && !`${v.title} ${v.body} ${v.tags.join(' ')}`.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  });

  return (
    <div className="kb">
      <div className="kb-toolbar">
        <input placeholder="Поиск" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={category} onChange={(e) => setCategory(e.target.value as KbCategory | '')}>
          <option value="">Все категории</option>
          {KB_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {KB_CATEGORY_LABEL[c]}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value as any)}>
          <option value="">Любой статус</option>
          <option value="ACTIVE">Есть действующая версия</option>
          <option value="INACTIVE">Без действующей версии</option>
        </select>
        <button className="primary" onClick={() => setEditing('new')}>
          + Запись
        </button>
      </div>
      {editing && (
        <EntryForm
          entry={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onSubmit={(body) =>
            run(
              () =>
                (editing === 'new' ? api.post(`/api/profiles/${profileId}/entries`, body) : api.post(`/api/kb/entries/${editing.id}/versions`, body)).then(() => setEditing(null)),
              editing === 'new' ? 'Запись создана' : 'Создана новая версия',
            )
          }
        />
      )}
      {shown.length === 0 && <div className="muted small">Записей нет. Создайте запись или импортируйте базу знаний на вкладке «Импорт / экспорт».</div>}
      {shown.map((e) => {
        const v = e.active ?? e.versions[0];
        const expanded = open === e.id;
        const attached = files.filter((f) => f.entryId === e.id);
        return (
          <div key={e.id} className={`kb-entry ${expanded ? 'open' : ''}`}>
            <button className="artifact-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : e.id)}>
              <span className="atype">{KB_CATEGORY_LABEL[v.category]}</span>
              <span className="aname">{v.title}</span>
              <span className={`kb-status ${e.active ? 'ACTIVE' : v.status}`}>{e.active ? `Действует · v${e.active.version}` : STATUS_LABEL[v.status]}</span>
            </button>
            <div className="ameta small muted">
              <span>{SCOPE_LABEL[v.scope]}</span>
              <span>версий: {e.versions.length}</span>
              {v.tags.length > 0 && <span>теги: {v.tags.join(', ')}</span>}
              {e.alwaysInclude && <span className="tag">всегда в контексте</span>}
            </div>
            {expanded && (
              <div className="kb-detail">
                <pre className="details">{v.body}</pre>
                {attached.length > 0 && (
                  <div className="small">
                    Файлы:{' '}
                    {attached.map((f) => (
                      <a key={f.id} href={api.profileFileUrl(f.id, true)} download>
                        {f.name}{' '}
                      </a>
                    ))}
                  </div>
                )}
                <div className="actions left">
                  <button className="small" onClick={() => setEditing(e)}>
                    Новая версия…
                  </button>
                  <label className="check small">
                    <input type="checkbox" checked={e.alwaysInclude} onChange={(ev) => run(() => api.patch(`/api/kb/entries/${e.id}`, { alwaysInclude: ev.target.checked }))} />
                    всегда включать в контекст агентов
                  </label>
                </div>
                <div className="small muted">История версий</div>
                {e.versions.map((x) => (
                  <div key={x.id} className="version">
                    <div className="vline">
                      <strong>v{x.version}</strong>
                      <span className={`kb-status ${x.status}`}>{STATUS_LABEL[x.status]}</span>
                      <span className="small muted">
                        {x.author === 'human' ? 'вы' : x.author} · {x.origin === 'agent' ? 'предложение агента' : x.origin === 'import' ? 'импорт' : 'вручную'} · {fmtDate(x.createdAt)}
                      </span>
                      <span className="vactions">
                        {x.status !== 'ACTIVE' && (
                          <button className="small" onClick={() => run(() => api.post(`/api/kb/versions/${x.id}/status`, { status: 'ACTIVE' }), `v${x.version} действует`)}>
                            Активировать
                          </button>
                        )}
                        {x.status === 'ACTIVE' && (
                          <button className="small ghost danger" onClick={() => run(() => api.post(`/api/kb/versions/${x.id}/status`, { status: 'DEPRECATED' }), 'Выведено из действия')}>
                            Вывести из действия
                          </button>
                        )}
                      </span>
                    </div>
                    {x.title !== v.title && <div className="small">«{x.title}»</div>}
                    {x.id !== v.id && <div className="small muted clip">{x.body.slice(0, 300)}</div>}
                    {x.note && <div className="small muted">{x.note}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EntryForm({ entry, onSubmit, onCancel }: { entry: KbEntry | null; onSubmit: (body: Record<string, unknown>) => void; onCancel: () => void }) {
  const base = entry ? (entry.active ?? entry.versions[0]) : null;
  const [f, setF] = useState({
    title: base?.title ?? '',
    body: base?.body ?? '',
    category: (base?.category ?? 'GUIDELINE') as KbCategory,
    scope: (base?.scope ?? 'all') as KbScope,
    tags: base?.tags.join(', ') ?? '',
    status: 'ACTIVE' as KbStatus,
    note: '',
    alwaysInclude: entry?.alwaysInclude ?? false,
  });
  return (
    <div className="card entry-form">
      <strong>{entry ? `Новая версия записи (сейчас v${entry.versions[0].version})` : 'Новая запись базы знаний'}</strong>
      <div className="row">
        <label>
          Название
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </label>
        <label>
          Категория
          <select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as KbCategory })}>
            {KB_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {KB_CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Текст правила / записи
        <textarea rows={6} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
      </label>
      <div className="row">
        <label>
          Кому применяется
          <select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value as KbScope })}>
            <option value="all">Обоим агентам</option>
            <option value="architect">Только архитектору</option>
            <option value="executor">Только исполнителю</option>
          </select>
        </label>
        <label>
          Теги (через запятую)
          <input value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} />
        </label>
      </div>
      <div className="row">
        <label>
          Статус версии
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as KbStatus })}>
            <option value="ACTIVE">Действует (предыдущая действующая версия станет устаревшей)</option>
            <option value="DRAFT">Черновик (агенты не видят)</option>
          </select>
        </label>
        <label>
          Комментарий к версии
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </label>
      </div>
      {!entry && (
        <label className="check small">
          <input type="checkbox" checked={f.alwaysInclude} onChange={(e) => setF({ ...f, alwaysInclude: e.target.checked })} />
          всегда включать в контекст агентов (для критичных правил)
        </label>
      )}
      <div className="actions">
        <button className="ghost" onClick={onCancel}>
          Отмена
        </button>
        <button
          className="primary"
          disabled={!f.title.trim()}
          onClick={() =>
            onSubmit({
              title: f.title.trim(),
              body: f.body,
              category: f.category,
              scope: f.scope,
              tags: f.tags.split(',').map((t) => t.trim()).filter(Boolean),
              status: f.status,
              note: f.note,
              ...(entry ? {} : { alwaysInclude: f.alwaysInclude }),
            })
          }
        >
          {entry ? 'Создать версию' : 'Создать'}
        </button>
      </div>
    </div>
  );
}

// --------------------------------------------------------------- proposals

function ProposalsTab({ api, proposals, run }: { api: Api; proposals: Proposal[]; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const [resp, setResp] = useState<Record<string, string>>({});
  if (!proposals.length) {
    return (
      <div className="muted small">
        Предложений нет. Агенты предлагают правила по повторяющимся замечаниям ревью и удачным решениям (инструмент kb_propose_rule); правило начинает действовать
        только после вашего утверждения.
      </div>
    );
  }
  const decide = (p: Proposal, ok: boolean) =>
    run(
      () =>
        p.approval
          ? api.post(`/api/approvals/${p.approval.approvalId}`, { decision: ok ? 'approved' : 'rejected', response: resp[p.id] ?? '' })
          : api.post(`/api/kb/versions/${p.id}/status`, { status: ok ? 'ACTIVE' : 'DEPRECATED', note: ok ? 'approved by the user' : `rejected by the user${resp[p.id] ? `: ${resp[p.id]}` : ''}` }),
      ok ? 'Правило утверждено и действует' : 'Предложение отклонено',
    );
  return (
    <div className="kb">
      {proposals.map((p) => (
        <div key={p.id} className="card proposal">
          <div className="small muted">
            {KB_CATEGORY_LABEL[p.category]} · {SCOPE_LABEL[p.scope]} · предложил {p.author} · {fmtDate(p.createdAt)}
            {p.version > 1 && ` · новая версия записи ${p.entryId}`}
          </div>
          <strong>{p.title}</strong>
          <pre className="details">{p.body}</pre>
          <div className="small">
            <span className="muted">Обоснование: </span>
            {p.rationale}
          </div>
          <div className="small muted">
            Источники:{' '}
            {p.sources
              .map((s) => [s.taskId && `задача ${s.taskId}`, s.reviewId && `ревью ${s.reviewId}`, s.artifactId && `артефакт ${s.artifactId}${s.version ? ` v${s.version}` : ''}`].filter(Boolean).join(', '))
              .join('; ')}
          </div>
          <textarea rows={2} placeholder="Комментарий (необязательно)" value={resp[p.id] ?? ''} onChange={(e) => setResp({ ...resp, [p.id]: e.target.value })} />
          <div className="actions">
            <button className="ghost danger" onClick={() => decide(p, false)}>
              Отклонить
            </button>
            <button className="primary" onClick={() => decide(p, true)}>
              Утвердить
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// -------------------------------------------------------------- references

function FilesTab({ api, profileId, files, entries, run }: { api: Api; profileId: string; files: ProfileFile[]; entries: KbEntry[]; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const [desc, setDesc] = useState('');
  const [entryId, setEntryId] = useState('');
  const upload = (list: FileList | null) => {
    if (!list?.length) return;
    run(async () => {
      for (const f of Array.from(list)) {
        const qs = new URLSearchParams({ name: f.name, description: desc, ...(entryId ? { entryId } : {}) });
        await api.upload(`/api/profiles/${profileId}/files?${qs}`, f);
      }
      setDesc('');
    }, 'Файлы прикреплены');
  };
  return (
    <div className="kb">
      <div className="card entry-form">
        <strong>Прикрепить референсы</strong>
        <div className="row">
          <label>
            Описание
            <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Что это и как использовать" />
          </label>
          <label>
            Привязать к записи (необязательно)
            <select value={entryId} onChange={(e) => setEntryId(e.target.value)}>
              <option value="">— без привязки —</option>
              {entries.map((e) => (
                <option key={e.id} value={e.id}>
                  {(e.active ?? e.versions[0]).title}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="file-btn">
          Выбрать файлы…
          <input type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
        </label>
        <div className="muted small">Агенты получают файл по запросу (kb_fetch_reference): runner копирует его в .agent-hub/references/ рабочей папки.</div>
      </div>
      {files.map((f) => (
        <div key={f.id} className="version">
          <div className="vline">
            <strong>{f.name}</strong>
            <span className="small muted">
              {fmtSize(f.size)} · {f.mime} · {fmtDate(f.createdAt)}
            </span>
            <span className="vactions">
              <a className="small dl" href={api.profileFileUrl(f.id, true)} download>
                скачать
              </a>
              <button className="ghost danger small" onClick={() => confirm(`Удалить ${f.name}?`) && run(() => api.del(`/api/profile-files/${f.id}`))}>
                удалить
              </button>
            </span>
          </div>
          {f.description && <div className="small">{f.description}</div>}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------ import/export

type ImportPreview = { entries: { file: string; title: string; category: KbCategory; status: KbStatus; versions: number; chars: number }[]; errors: { file: string; error: string }[] };

function ImportExportTab({ api, profile, run }: { api: Api; profile: Profile; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const [files, setFiles] = useState<{ name: string; content: string }[]>([]);
  const [defaultCategory, setDefaultCategory] = useState<KbCategory>('GUIDELINE');
  const [status, setStatus] = useState<KbStatus>('ACTIVE');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [withFiles, setWithFiles] = useState(true);
  const [err, setErr] = useState('');

  const pick = async (list: FileList | null) => {
    setPreview(null);
    setErr('');
    if (!list) return;
    const read = await Promise.all(Array.from(list).map(async (f) => ({ name: f.name, content: await f.text() })));
    setFiles(read);
    try {
      setPreview(await api.post<ImportPreview>(`/api/profiles/${profile.id}/import-entries`, { files: read, defaultCategory, status, dryRun: true }));
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const doExport = async () => {
    try {
      const r = await api.raw(`/api/profiles/${profile.id}/export${withFiles ? '?files=1' : ''}`);
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${profile.name.replace(/[^\w.\-а-яё]+/gi, '_') || 'profile'}.agent-hub-profile.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const counts = useMemo(() => preview?.entries.length ?? 0, [preview]);

  return (
    <div className="kb">
      <div className="card entry-form">
        <strong>Экспорт профиля</strong>
        <div className="muted small">
          JSON с инструкциями, записями базы знаний (все версии, категории, статусы) и референсами. Учётные данные не экспортируются; строки, похожие на
          ключи и токены, заменяются на [REDACTED].
        </div>
        <label className="check small">
          <input type="checkbox" checked={withFiles} onChange={(e) => setWithFiles(e.target.checked)} />
          включить файлы референсов (до 100 МБ)
        </label>
        <div className="actions left">
          <button onClick={doExport}>Скачать экспорт</button>
        </div>
      </div>
      <div className="card entry-form">
        <strong>Пакетный импорт записей (Markdown, TXT, JSON)</strong>
        <div className="muted small">
          Markdown: каждый раздел «## Заголовок» — отдельная запись; категорию можно указать как «## [STANDARD] Заголовок» или строкой «Category: STANDARD»
          (также Status:, Tags:, Scope:). TXT: записи разделяются строкой «---», первая строка — заголовок. JSON: массив {'{title, body, category, status, tags, scope}'} или
          экспорт Agent Hub (с версиями).
        </div>
        <div className="row">
          <label>
            Категория по умолчанию
            <select value={defaultCategory} onChange={(e) => setDefaultCategory(e.target.value as KbCategory)}>
              {KB_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {KB_CATEGORY_LABEL[c]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Статус по умолчанию
            <select value={status} onChange={(e) => setStatus(e.target.value as KbStatus)}>
              {KB_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="file-btn">
          Выбрать файлы…
          <input type="file" multiple accept=".md,.markdown,.txt,.json" hidden onChange={(e) => pick(e.target.files)} />
        </label>
        {err && <div className="error small">{err}</div>}
        {preview && (
          <>
            <div className="small">
              Будет создано записей: <strong>{counts}</strong>
              {preview.errors.length > 0 && <span className="error"> · ошибок: {preview.errors.length}</span>}
            </div>
            <div className="import-preview">
              {preview.entries.slice(0, 200).map((e, i) => (
                <div key={i} className="small">
                  <span className="atype">{KB_CATEGORY_LABEL[e.category]}</span> {e.title} <span className="muted">· {STATUS_LABEL[e.status]}{e.versions > 1 ? ` · версий ${e.versions}` : ''} · {e.file}</span>
                </div>
              ))}
              {preview.errors.map((e, i) => (
                <div key={`e${i}`} className="small error">
                  {e.file}: {e.error}
                </div>
              ))}
            </div>
            <div className="actions">
              <button className="ghost" onClick={() => (setPreview(null), setFiles([]))}>
                Отмена
              </button>
              <button
                className="primary"
                disabled={!counts}
                onClick={() => run(() => api.post(`/api/profiles/${profile.id}/import-entries`, { files, defaultCategory, status, dryRun: false }).then(() => (setPreview(null), setFiles([]))), `Импортировано записей: ${counts}`)}
              >
                Импортировать
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
