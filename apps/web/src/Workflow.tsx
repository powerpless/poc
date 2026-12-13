import { useCallback, useEffect, useState } from 'react';
import { NameButton } from './NameButton.tsx';
import type { Agent, Approval, Artifact, Review, StageStatus, Task, WorkflowStage, WorkflowStageDef, WorkflowState, WorkflowTemplate, StageReturnPreview } from '@agent-hub/shared';
import type { Api } from './api.ts';
import { TYPE_LABEL } from './Artifacts.tsx';
import { ArtifactLink } from './ArtifactViewer.tsx';
import { Icon } from './Icon.tsx';
import { ask } from './Feedback.tsx';
import { Select } from './Select.tsx';
import { Reorder, useDragControls } from 'motion/react';
import type React from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';

export const STAGE_LABEL: Record<StageStatus, string> = {
  PENDING: 'Ожидает',
  RUNNING: 'Выполняется',
  IN_REVIEW: 'На ревью',
  WAITING_APPROVAL: 'Ждёт согласования',
  COMPLETED: 'Завершён',
  PAUSED: 'Пауза',
  FAILED: 'Ошибка',
  CANCELLED: 'Отменён',
  STALE: 'Устарел',
};
const RUN_LABEL: Record<string, string> = { PENDING: 'Не запущен', RUNNING: 'Выполняется', PAUSED: 'Приостановлен', COMPLETED: 'Завершён', CANCELLED: 'Отменён', FAILED: 'Ошибка' };

/** Template picker (used when creating a project and when attaching a workflow). */
export function TemplateSelect({ api, value, onChange }: { api: Api; value: string; onChange: (id: string) => void }) {
  const [list, setList] = useState<WorkflowTemplate[]>([]);
  useEffect(() => {
    api.get<WorkflowTemplate[]>('/api/workflow-templates').then(setList).catch(() => {});
  }, [api]);
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— без workflow —</option>
      {list.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name} · этапов {t.stages.length} · v{t.version}
        </option>
      ))}
    </Select>
  );
}

// ------------------------------------------------------------ in a project

export function WorkflowPanel({
  api,
  projectId,
  workflow,
  tasks,
  reviews,
  artifacts,
  agents,
  approvals,
  act,
}: {
  api: Api;
  projectId: string;
  workflow: WorkflowState | null;
  tasks: Task[];
  reviews: Review[];
  artifacts: Artifact[];
  agents: Agent[];
  approvals: Approval[];
  act: (fn: () => Promise<unknown>) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [attach, setAttach] = useState('');
  const base = `/api/projects/${projectId}/workflow`;
  if (!workflow) {
    return (
      <div className="card workflow none">
        <span className="muted small">Workflow не подключён.</span>
        <TemplateSelect api={api} value={attach} onChange={setAttach} />
        <button className="small" disabled={!attach} onClick={() => act(() => api.post(base, { templateId: attach }))}>
          Подключить
        </button>
      </div>
    );
  }
  const { run, stages } = workflow;
  const done = stages.filter((s) => s.status === 'COMPLETED').length;
  const cur = stages[run.currentIndex];
  const curDef = run.stages[run.currentIndex];
  const responsible = agents.find((a) => a.role === curDef?.role);
  const pendingGate = approvals.find((a) => a.kind === 'stage' && a.status === 'pending');
  const sel = stages.find((s) => s.id === open) ?? null;
  const latest = workflow.latestTemplateVersion ?? null;
  const newer = latest != null && latest > run.templateVersion;
  // Same conditions the hub checks: not started, no tasks, no artifacts.
  const upgradeBlocker = run.status !== 'PENDING' ? 'workflow уже запущен — миграция запущенных workflow пока не поддерживается' : tasks.length ? 'в проекте уже есть задачи' : artifacts.length ? 'в проекте уже есть артефакты' : '';
  const upgrade = async () => {
    const ok = await ask(
      `Обновить workflow «${run.templateName}» с v${run.templateVersion} до v${latest}?\n\nБудут заменены этапы, инструкции, зависимости, ожидаемые артефакты и критерии приёмки. Настройки проекта, рабочая папка, профиль, чат, агенты, политика согласований и автономность не меняются; файлы в рабочей папке не трогаются.`,
      { title: 'Обновление workflow', confirmLabel: `Обновить до v${latest}`, danger: false },
    );
    if (ok) act(() => api.post(`${base}/upgrade`));
  };

  return (
    <div className={`card workflow compact run-${run.status}`}>
      <div className="wf-line">
        <div className="wf-title">
          <strong>{run.templateName}</strong>
          <span className={`wf-run-pill ${run.status}`}>{RUN_LABEL[run.status]}</span>
          <span className="small muted">
            v{run.templateVersion} · этап {Math.min(run.currentIndex + 1, stages.length)}/{stages.length} · {done} готово
          </span>
          {newer && (
            <span className="wf-newer" title={upgradeBlocker ? `Обновить нельзя: ${upgradeBlocker}` : 'Обновить можно в меню «⋯»'}>
              доступна v{latest}
            </span>
          )}
        </div>
        <div className="wf-steps" role="list" aria-label="Этапы workflow">
          {stages.map((s, i) => (
            <div key={s.id} className="wf-step-wrap" role="listitem">
              {i > 0 && <span className={`wf-link ${stages[i - 1].status === 'COMPLETED' ? 'done' : ''}`} />}
              <button
                className={`wf-step ${s.status} ${s.index === run.currentIndex ? 'current' : ''} ${open === s.id ? 'open' : ''}`}
                onClick={() => setOpen(open === s.id ? null : s.id)}
                title={`${s.index + 1}. ${s.name} — ${STAGE_LABEL[s.status]}`}
                aria-label={`Этап ${s.index + 1}: ${s.name}, ${STAGE_LABEL[s.status]}`}
              >
                {s.status === 'COMPLETED' ? <Icon name="check" size={12} /> : s.index + 1}
              </button>
            </div>
          ))}
        </div>
        <div className="wf-actions">
          {run.status === 'PENDING' && (
            <button className="primary small" onClick={() => act(() => api.post(`${base}/start`))}>
              <Icon name="play" size={12} /> Запустить workflow
            </button>
          )}
          {run.status === 'RUNNING' && (
            <button className="small" onClick={() => act(() => api.post(`${base}/pause`))}>
              <Icon name="pause" size={12} /> Пауза
            </button>
          )}
          {run.status === 'PAUSED' && (
            <button className="primary small" onClick={() => act(() => api.post(`${base}/resume`))}>
              <Icon name="play" size={12} /> Возобновить
            </button>
          )}
          {!['COMPLETED', 'CANCELLED'].includes(run.status) && (
            <Menu.Root>
              <Menu.Trigger asChild>
                <button className="icon-btn" aria-label="Действия workflow">
                  <Icon name="more" size={16} />
                </button>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="menu" align="end" sideOffset={4}>
                  {newer && (
                    <>
                      <Menu.Item className="menu-item" disabled={!!upgradeBlocker} onSelect={upgrade}>
                        <Icon name="refresh" size={15} />
                        <span>
                          Обновить workflow: v{run.templateVersion} → v{latest}
                          {upgradeBlocker && <span className="menu-note">недоступно: {upgradeBlocker}</span>}
                        </span>
                      </Menu.Item>
                      <Menu.Separator className="menu-sep" />
                    </>
                  )}
                  <Menu.CheckboxItem className="menu-item" checked={run.autoRecoverStale} onCheckedChange={(v) => act(() => api.post(`${base}/auto-recover`, { enabled: !!v }))}>
                    <span className="menu-check">{run.autoRecoverStale && <Icon name="check" size={14} />}</span>
                    Автоматически перепроверять устаревшие этапы
                  </Menu.CheckboxItem>
                  {run.status !== 'FAILED' && (
                    <>
                      <Menu.Separator className="menu-sep" />
                      <Menu.Item className="menu-item danger" onSelect={async () => (await ask('Отменить workflow? Незавершённые этапы и их открытые задачи будут отменены.')) && act(() => api.post(`${base}/cancel`))}>
                        <Icon name="x" size={15} /> Отменить workflow
                      </Menu.Item>
                    </>
                  )}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>
      </div>
      <button className="wf-current" onClick={() => setOpen(open === cur?.id ? null : (cur?.id ?? null))} aria-expanded={!!sel}>
        <span className={`st ${cur?.status}`}>{STAGE_LABEL[cur?.status ?? 'PENDING']}</span>
        <strong>{cur?.name}</strong>
        <span className="muted small">
          ответственный: {responsible ? `${responsible.displayName || responsible.name} (${curDef?.role === 'architect' ? 'архитектор' : 'исполнитель'})` : curDef?.role}
          {pendingGate ? ' · ждёт вашего решения' : ''}
        </span>
        <span className="wf-more muted small">
          {sel ? 'скрыть' : 'подробнее'} <Icon name={sel ? 'up' : 'down'} size={12} />
        </span>
      </button>
      {run.reason && <div className="warn small">Причина остановки: {run.reason}</div>}
      {sel && (
        <StageDetail
          api={api}
          stage={sel}
          def={run.stages[sel.index]}
          tasks={tasks}
          reviews={reviews}
          artifacts={artifacts}
          approval={approvals.find((a) => a.stageId === sel.id && a.status === 'pending') ?? null}
          decisions={approvals.filter((a) => a.stageId === sel.id && a.status !== 'pending')}
          canReturn={sel.status === 'COMPLETED' && sel.index < run.currentIndex && ['RUNNING', 'PAUSED'].includes(run.status)}
          act={act}
        />
      )}
    </div>
  );
}

function StageDetail({
  api,
  stage,
  def,
  tasks,
  reviews,
  artifacts,
  approval,
  decisions = [],
  canReturn = false,
  act,
}: {
  api: Api;
  stage: WorkflowStage;
  def: WorkflowStageDef;
  tasks: Task[];
  reviews: Review[];
  artifacts: Artifact[];
  approval: Approval | null;
  /** Closed approvals of this stage (history: who decided, which versions). */
  decisions?: Approval[];
  /** A completed stage before the current one: the owner may return the workflow to it. */
  canReturn?: boolean;
  act: (fn: () => Promise<unknown>) => void;
}) {
  const [comment, setComment] = useState('');
  const [option, setOption] = useState('');
  const own = tasks.filter((t) => t.stageId === stage.id);
  const ownReviews = reviews.filter((r) => own.some((t) => t.id === r.taskId));
  const versions = stage.status === 'COMPLETED' ? stage.approvedVersions : stage.outputVersions;
  const decide = (decision: 'approve' | 'changes' | 'reject') =>
    act(() => api.post(`/api/workflow/stages/${stage.id}/decision`, { decision, comment, ...(option ? { option } : {}) }).then(() => (setComment(''), setOption(''))));
  const art = (id: string) => artifacts.find((a) => a.id === id);

  return (
    <div className="wf-detail">
      <div className="small muted">
        {def.role === 'architect' ? 'Результат пишет архитектор' : 'Задачи выполняет исполнитель'} · ревью: {def.requiresReview ? 'да' : 'нет'} · согласование пользователем: {def.requiresApproval ? 'да' : 'нет'} · попытка {stage.attempt}
      </div>
      {def.description && <div className="small">{def.description}</div>}
      {stage.reason && <div className="warn small">{stage.reason}</div>}
      {def.acceptanceCriteria && (
        <div className="small">
          <span className="muted">Критерии приёмки: </span>
          {def.acceptanceCriteria}
        </div>
      )}
      <StageOutputs api={api} stage={stage} outputs={def.outputs} act={act} />
      {canReturn && <ReturnToStage api={api} stage={stage} act={act} />}
      <div className="small">
        <span className="muted">Задачи ({own.length}): </span>
        {own.length ? own.map((t) => `${t.title} [${t.status}]`).join(', ') : '—'}
      </div>
      {ownReviews.length > 0 && (
        <div className="small">
          <span className="muted">Ревью: </span>
          {ownReviews.map((r) => `${r.decision === 'APPROVED' ? '✔' : '↺'} ит.${r.iteration}${r.score != null ? ` (${r.score}/10)` : ''}`).join(' · ')}
        </div>
      )}
      {stage.resultText && <pre className="details">{stage.resultText}</pre>}
      {versions.length > 0 && (
        <div className="small">
          <span className="muted">{stage.status === 'COMPLETED' ? 'Утверждённые версии: ' : 'Версии результата: '}</span>
          {versions.map((v, i) => (
            <span key={v.artifactId}>
              {i > 0 && ', '}
              <ArtifactLink artifactId={v.artifactId} version={v.version} approvalId={approval?.id}>
                {v.path ?? v.name} v{v.version}
              </ArtifactLink>
              {art(v.artifactId) && <span className="muted"> ({TYPE_LABEL[art(v.artifactId)!.type]})</span>}
            </span>
          ))}
        </div>
      )}
      {stage.chosenOption && <div className="small">Выбран вариант: {stage.options.find((o) => o.key === stage.chosenOption)?.label}</div>}
      {stage.comment && <div className="small muted">Комментарий пользователя: {stage.comment}</div>}
      {decisions.length > 0 && (
        <div className="decision-log small">
          <span className="muted">Решения по этапу:</span>
          {decisions.map((d) => (
            <div key={d.id} className={`decision-row ${d.automatic ? 'auto' : ''}`}>
              <span className={`decision-who ${d.automatic ? 'auto' : ''}`}>{d.automatic ? 'автоматически (политика AUTOMATIC)' : d.decidedBy === 'human' ? 'владелец' : d.decidedBy === 'system' ? 'система' : 'автор не записан (решение до 0.3.4)'}</span>
              <span>{{ approved: 'согласовано', rejected: 'отклонено', superseded: 'утратило силу', pending: 'ожидает' }[d.status]}</span>
              {d.decidedAt && <span className="muted">{new Date(d.decidedAt).toLocaleString()}</span>}
              {d.artifactVersions.length > 0 && (
                <span className="muted" title={d.artifactVersions.map((r) => `${r.path ?? r.artifactId} v${r.version} sha256 ${r.sha256 ?? '?'}`).join('\n')}>
                  · {d.artifactVersions.map((r) => `${r.path ?? r.artifactId} v${r.version}`).join(', ')}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {stage.status === 'WAITING_APPROVAL' && (
        <div className="gate">
          <strong>Согласование этапа</strong>
          {stage.options.length > 0 && (
            <div className="options">
              {stage.options.map((o) => (
                <label key={o.key} className="check small">
                  <input type="radio" name={`opt-${stage.id}`} checked={option === o.key} onChange={() => setOption(o.key)} />
                  <span>
                    <strong>{o.label}</strong>
                    {o.description && ` — ${o.description}`}
                  </span>
                </label>
              ))}
            </div>
          )}
          <textarea rows={2} placeholder="Комментарий (для «Запросить изменения» — что исправить)" value={comment} onChange={(e) => setComment(e.target.value)} />
          <div className="actions">
            <button className="ghost danger small" onClick={async () => (await ask('Отклонить результат этапа? Workflow будет приостановлен.')) && decide('reject')}>
              Отклонить
            </button>
            <button className="small" onClick={() => decide('changes')}>
              Запросить изменения
            </button>
            <button className="primary small" disabled={stage.options.length > 1 && !option} onClick={() => decide('approve')}>
              Утвердить{option ? ' выбранный вариант' : ''}
            </button>
          </div>
          {approval && <div className="small muted">Решение относится к версиям, указанным выше.</div>}
        </div>
      )}
      {['STALE', 'FAILED', 'PAUSED'].includes(stage.status) && (
        <div className="gate">
          <textarea rows={2} placeholder="Комментарий для архитектора (необязательно)" value={comment} onChange={(e) => setComment(e.target.value)} />
          <div className="actions left">
            <button className="primary small" onClick={() => act(() => api.post(`/api/workflow/stages/${stage.id}/restart`, { comment }).then(() => setComment('')))}>
              ↻ Перезапустить этап
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------- templates

const blankStage = (i: number): WorkflowStageDef => ({
  key: `stage-${i + 1}`,
  name: `Этап ${i + 1}`,
  description: '',
  role: 'executor',
  instructions: '',
  inputStages: [],
  outputs: [],
  acceptanceCriteria: '',
  requiresReview: true,
  requiresApproval: false,
});

export function TemplatesView({ api, refreshKey }: { api: Api; refreshKey: number }) {
  const [list, setList] = useState<WorkflowTemplate[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(() => api.get<WorkflowTemplate[]>('/api/workflow-templates').then(setList).catch((e) => setMsg({ ok: false, text: e.message })), [api]);
  useEffect(() => {
    load();
  }, [load, refreshKey]);
  const run = async (fn: () => Promise<any>, ok?: string) => {
    setMsg(null);
    try {
      const r = await fn();
      await load();
      if (ok) setMsg({ ok: true, text: ok });
      return r;
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const t = list.find((x) => x.id === selected) ?? null;
  return (
    <div className="profiles">
      <div className="profiles-head">
        <h2>Шаблоны workflow</h2>
        <NameButton
          label="+ Новый шаблон"
          placeholder="Название шаблона"
          onSubmit={async (name) => {
            const created = await run(() => api.post('/api/workflow-templates', { name, stages: [blankStage(0)] }));
            if (created) setSelected(created.id);
          }}
        />
      </div>
      <p className="muted small">
        Последовательные этапы: роль, инструкции, входы и выходы, критерии приёмки, ревью и согласование. Изменения шаблона не затрагивают уже созданные
        workflow — они используют зафиксированную версию.
      </p>
      {msg && <div className={msg.ok ? 'ok-text small' : 'error small'}>{msg.text}</div>}
      <div className="profiles-grid">
        <nav className="profile-list">
          {list.map((x) => (
            <button key={x.id} className={`profile-item ${selected === x.id ? 'active' : ''}`} onClick={() => setSelected(x.id)}>
              <strong>{x.name}</strong>
              <span className="small muted">
                этапов {x.stages.length} · v{x.version}
                {x.builtinKey ? ' · встроенный' : ''}
              </span>
            </button>
          ))}
        </nav>
        {t ? (
          <TemplateEditor
            key={`${t.id}-${t.version}`}
            template={t}
            onSave={(patch) => run(() => api.req('PUT', `/api/workflow-templates/${t.id}`, patch), 'Сохранено (новая версия шаблона)')}
            onDuplicate={() => run(() => api.post(`/api/workflow-templates/${t.id}/duplicate`)).then((c) => c && setSelected(c.id))}
            onDelete={async () => (await ask(`Удалить шаблон «${t.name}»? Идущие workflow не пострадают.`)) && run(() => api.del(`/api/workflow-templates/${t.id}`)).then(() => setSelected(null))}
          />
        ) : (
          <div className="empty">Выберите шаблон слева.</div>
        )}
      </div>
    </div>
  );
}

function TemplateEditor({
  template,
  onSave,
  onDuplicate,
  onDelete,
}: {
  template: WorkflowTemplate;
  onSave: (patch: { name: string; description: string; stages: WorkflowStageDef[]; autoRecoverStale: boolean }) => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const [name, setName] = useState(template.name);
  const [description, setDescription] = useState(template.description);
  const [stages, setStages] = useState<WorkflowStageDef[]>(template.stages);
  const [autoRecoverStale, setAutoRecover] = useState(template.autoRecoverStale);
  const [open, setOpen] = useState<number | null>(null);
  const set = (i: number, patch: Partial<WorkflowStageDef>) => setStages(stages.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  // Stable ids for the rows (stage keys are editable, indexes change on reorder) — needed for drag animation.
  const [uids, setUids] = useState<string[]>(() => stages.map(newUid));
  const rowIds = uids.length === stages.length ? uids : stages.map((_, k) => uids[k] ?? newUid());
  /** Apply a new order (given as row ids); inputs may only come from earlier stages, so later ones are dropped. */
  const applyOrder = (order: string[]) => {
    const next = order.map((id) => stages[rowIds.indexOf(id)]).filter(Boolean);
    if (next.length !== stages.length) return;
    const openId = open == null ? null : rowIds[open];
    setUids(order);
    setStages(next.map((st, k) => ({ ...st, inputStages: st.inputStages.filter((key) => next.slice(0, k).some((p) => p.key === key)) })));
    setOpen(openId == null ? null : order.indexOf(openId));
  };
  const reorder = (from: number, to: number) => {
    if (from === to || to < 0 || to >= stages.length) return;
    const order = [...rowIds];
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    applyOrder(order);
  };
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= stages.length) return;
    reorder(i, j);
    setOpen(j);
  };
  return (
    <div className="card profile-editor">
      <div className="prov-head">
        <h3>
          {template.name} <span className="small muted">v{template.version}</span>
        </h3>
        <div className="actions">
          <button className="small" onClick={onDuplicate}>
            Дублировать
          </button>
          <button className="ghost danger small" onClick={onDelete}>
            Удалить
          </button>
        </div>
      </div>
      <label>
        Название
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Описание
        <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label className="check small">
        <input type="checkbox" checked={autoRecoverStale} onChange={(e) => setAutoRecover(e.target.checked)} />
        автовосстановление: после утверждения исправленных входов зависимые устаревшие этапы перезапускаются автоматически, по порядку
      </label>
      <div className="small muted">Этапы выполняются по порядку. Предметные требования (стиль, формат, платформа) задавайте в профиле проекта.</div>
      <Reorder.Group as="div" axis="y" values={rowIds} onReorder={applyOrder} className="stage-list">
      {stages.map((s, i) => (
        <DragRow key={rowIds[i]} value={rowIds[i]} className={`kb-entry ${open === i ? 'open' : ''}`}>
          {(startDrag) => (
          <>
          <div className="tpl-stage-head">
            <span className="drag-handle" title="Перетащите, чтобы изменить порядок" aria-hidden="true" onPointerDown={startDrag}>
              <Icon name="grip" />
            </span>
            <button className="artifact-head" onClick={() => setOpen(open === i ? null : i)}>
              <span className="atype">{i + 1}</span>
              <span className="aname">{s.name}</span>
              <span className="small muted">
                {s.role === 'architect' ? 'архитектор' : 'исполнитель'}
                {s.requiresReview ? ' · ревью' : ''}
                {s.requiresApproval ? ' · согласование' : ''}
              </span>
            </button>
            <span className="vactions">
              <button className="icon-btn" title="Выше" aria-label="Выше" onClick={() => move(i, -1)} disabled={i === 0}>
                <Icon name="up" />
              </button>
              <button className="icon-btn" title="Ниже" aria-label="Ниже" onClick={() => move(i, 1)} disabled={i === stages.length - 1}>
                <Icon name="down" />
              </button>
              <button className="icon-btn danger" title="Удалить этап" aria-label="Удалить этап" onClick={() => (setStages(stages.filter((_, j) => j !== i)), setUids(rowIds.filter((_, j) => j !== i)), setOpen(null))} disabled={stages.length === 1}>
                <Icon name="trash" />
              </button>
            </span>
          </div>
          {open === i && (
            <div className="form-grid">
              <div className="row">
                <label>
                  Название
                  <input value={s.name} onChange={(e) => set(i, { name: e.target.value })} />
                </label>
                <label>
                  Ключ (для зависимостей)
                  <input value={s.key} onChange={(e) => set(i, { key: e.target.value })} />
                </label>
              </div>
              <label>
                Описание
                <textarea rows={2} value={s.description} onChange={(e) => set(i, { description: e.target.value })} />
              </label>
              <div className="row">
                <label>
                  Ответственная роль
                  <Select value={s.role} onChange={(e) => set(i, { role: e.target.value as any, ...(e.target.value === 'architect' ? { requiresReview: false } : {}) })}>
                    <option value="executor">Исполнитель (задачи + ревью архитектора)</option>
                    <option value="architect">Архитектор (пишет результат сам)</option>
                  </Select>
                </label>
                <div className="field">
                  <span className="label">Входы — результаты этапов</span>
                  {i === 0 ? (
                    <span className="small muted">Первый этап — входов нет.</span>
                  ) : (
                    <div className="chips" role="group" aria-label="Входы — результаты этапов">
                      {stages.slice(0, i).map((p, j) => {
                        const on = s.inputStages.includes(p.key);
                        return (
                          <button
                            key={p.key}
                            type="button"
                            className={`chip ${on ? 'on' : ''}`}
                            aria-pressed={on}
                            onClick={() => set(i, { inputStages: on ? s.inputStages.filter((k) => k !== p.key) : [...s.inputStages, p.key] })}
                          >
                            <span className="chip-box">{on && <Icon name="check" size={12} />}</span>
                            <span className="chip-n">{j + 1}</span>
                            {p.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {i > 0 && <span className="small muted">Нажмите на этап, чтобы добавить или убрать его результат из входов.</span>}
                </div>
              </div>
              <label>
                Инструкции
                <textarea rows={3} value={s.instructions} onChange={(e) => set(i, { instructions: e.target.value })} />
              </label>
              <label>
                Ожидаемые выходные артефакты (по одному на строку)
                <textarea rows={2} value={s.outputs.join('\n')} onChange={(e) => set(i, { outputs: e.target.value.split('\n') })} />
              </label>
              <label>
                Критерии приёмки
                <textarea rows={2} value={s.acceptanceCriteria} onChange={(e) => set(i, { acceptanceCriteria: e.target.value })} />
              </label>
              <label className="check small">
                <input type="checkbox" checked={s.requiresReview} disabled={s.role === 'architect'} onChange={(e) => set(i, { requiresReview: e.target.checked })} />
                нужно ревью другим агентом
              </label>
              <label className="check small">
                <input type="checkbox" checked={s.requiresApproval} onChange={(e) => set(i, { requiresApproval: e.target.checked })} />
                нужно согласование пользователем (точка согласования)
              </label>
            </div>
          )}
          </>
          )}
        </DragRow>
      ))}
      </Reorder.Group>
      <div className="actions">
        <button className="small" onClick={() => (setStages([...stages, blankStage(stages.length)]), setUids([...rowIds, newUid()]), setOpen(stages.length))}>
          + Этап
        </button>
        <button className="primary" onClick={() => onSave({ name, description, autoRecoverStale, stages: stages.map((s) => ({ ...s, outputs: s.outputs.map((o) => o.trim()).filter(Boolean) })) })}>
          Сохранить
        </button>
      </div>
    </div>
  );
}

let uidSeq = 0;
const newUid = () => `row-${++uidSeq}`;

/** A stage row that is dragged only by its handle (the form inside stays usable). */
function DragRow({ value, className, children }: { value: string; className: string; children: (startDrag: (e: React.PointerEvent) => void) => React.ReactNode }) {
  const controls = useDragControls();
  return (
    <Reorder.Item
      as="div"
      value={value}
      className={className}
      dragListener={false}
      dragControls={controls}
      layout="position"
      whileDrag={{ scale: 1.01, boxShadow: '0 12px 32px rgba(0,0,0,0.25)', zIndex: 5 }}
      transition={{ type: 'spring', stiffness: 500, damping: 40 }}
    >
      {children((e) => controls.start(e))}
    </Reorder.Item>
  );
}

/**
 * Expected outputs of a stage; the owner may change them for an unfinished stage of the running workflow (the
 * run's copy only — the template stays as it is). Completion checks apply to the new list as usual.
 */
function StageOutputs({ api, stage, outputs, act }: { api: Api; stage: WorkflowStage; outputs: string[]; act: (fn: () => Promise<unknown>) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(outputs.join('\n'));
  const editable = !['COMPLETED', 'CANCELLED', 'WAITING_APPROVAL'].includes(stage.status);
  const save = async () => {
    const next = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const ok = await ask(
      `Изменить ожидаемые выходы этапа «${stage.name}»?

Было:
${outputs.join('\n') || '(нет)'}

Станет:
${next.join('\n') || '(нет)'}

Workflow не перезапускается, принятые результаты и согласования сохраняются; ревью и проверки приёмки действуют как обычно. Шаблон для будущих выпусков меняется отдельно.`,
      { title: 'Ожидаемые выходы этапа', confirmLabel: 'Изменить', danger: false },
    );
    if (!ok) return;
    act(() => api.req('PUT', `/api/workflow/stages/${stage.id}/outputs`, { outputs: next }).then(() => setEditing(false)));
  };
  if (editing) {
    return (
      <div className="stage-outputs-edit">
        <span className="small muted">Ожидаемые выходы — по одному на строку, «ТИП: путь»; * — любые символы, например OTHER: */versions/script-*/MANIFEST.sha256</span>
        <textarea className="mono" rows={Math.max(3, text.split('\n').length + 1)} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="actions left">
          <button className="primary small" onClick={save}>
            Сохранить
          </button>
          <button className="ghost small" onClick={() => (setEditing(false), setText(outputs.join('\n')))}>
            Отмена
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="small muted">
      Ожидаемые выходы: {outputs.length ? outputs.join('; ') : '—'}
      {editable && (
        <>
          {' '}
          <button className="fold-btn" onClick={() => (setText(outputs.join('\n')), setEditing(true))} title="Изменить ожидаемые выходы этого этапа в текущем workflow">
            изменить
          </button>
        </>
      )}
    </div>
  );
}

/**
 * Owner: return the running workflow to this completed stage. Shows what is affected (stages re-run, open tasks
 * cancelled, approvals superseded, files and versions kept) and what blocks it, asks for the reason.
 */
function ReturnToStage({ api, stage, act }: { api: Api; stage: WorkflowStage; act: (fn: () => Promise<unknown>) => void }) {
  const [preview, setPreview] = useState<StageReturnPreview | null>(null);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const base = `/api/projects/${stage.projectId}/workflow`;
  const load = () =>
    api
      .get<StageReturnPreview>(`${base}/return-preview?stageId=${encodeURIComponent(stage.id)}`)
      .then((p) => (setPreview(p), setErr('')))
      .catch((e) => setErr((e as Error).message));
  if (!preview) {
    return (
      <div className="return-stage">
        <button className="small" onClick={load} title="Повторить этот этап и перепроверить последующие">
          <Icon name="refresh" size={13} /> Вернуться к этому этапу…
        </button>
        {err && <span className="error small"> {err}</span>}
      </div>
    );
  }
  const later = preview.stages.filter((x) => x.id !== preview.target.id);
  const submit = async () => {
    const ok = await ask(
      `Вернуть workflow к этапу «${preview.target.name}»?\n\nПричина: ${reason.trim()}\n\nЭтап будет выполнен заново${later.length ? `, после него перепроверятся: ${later.map((x) => `«${x.name}»`).join(', ')}` : ''}. Открытые задачи будут отменены, ожидающие согласования — признаны неактуальными. Файлы и версии сохраняются.`,
      { title: 'Возврат к этапу', confirmLabel: 'Вернуться', danger: false },
    );
    if (!ok) return;
    act(() => api.post(`${base}/return`, { stageId: stage.id, reason: reason.trim() }).then(() => setPreview(null)));
  };
  return (
    <div className="return-stage card">
      <strong>Возврат к этапу «{preview.target.name}»</strong>
      <div className="small">
        <div>
          <span className="muted">Этап выполняется заново: </span>
          {preview.target.index + 1}. {preview.target.name}
        </div>
        <div>
          <span className="muted">Перепроверяются после него (STALE): </span>
          {later.length ? later.map((x) => `${x.index + 1}. ${x.name} [${x.status}]`).join(', ') : '—'}
        </div>
        <div>
          <span className="muted">Открытые задачи — будут отменены (остаются в истории): </span>
          {preview.tasks.length ? preview.tasks.map((t) => `«${t.title}» [${t.status}]`).join(', ') : '—'}
        </div>
        <div>
          <span className="muted">Ожидающие согласования — утратят силу: </span>
          {preview.approvals.length ? preview.approvals.map((a) => a.title).join('; ') : '—'}
        </div>
        <div>
          <span className="muted">Сохраняются (файлы и версии, можно переиспользовать): </span>
          {preview.artifacts.length ? preview.artifacts.map((a) => `${a.path ?? a.artifactId} v${a.version}`).join(', ') : '—'}
        </div>
      </div>
      {preview.blockers.length > 0 && <div className="warn small">Сейчас нельзя: {preview.blockers.join('; ')}</div>}
      <textarea rows={2} placeholder="Причина возврата (обязательно) — будет записана в историю" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="actions left">
        <button className="primary small" disabled={reason.trim().length < 3 || preview.blockers.length > 0} onClick={submit}>
          Вернуться к этапу
        </button>
        <button className="ghost small" onClick={load}>
          Обновить
        </button>
        <button className="ghost small" onClick={() => setPreview(null)}>
          Отмена
        </button>
      </div>
    </div>
  );
}
