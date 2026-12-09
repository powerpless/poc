import { useMemo, useState } from 'react';
import { ARTIFACT_TYPES, type Artifact, type ArtifactType, type Task } from '@agent-hub/shared';
import type { Api } from './api.ts';
import { ArtifactLink } from './ArtifactViewer.tsx';
import { Select } from './Select.tsx';

export const TYPE_LABEL: Record<ArtifactType, string> = {
  TEXT: 'Текст',
  DOCUMENT: 'Документ',
  RESEARCH: 'Исследование',
  SCRIPT: 'Сценарий',
  STORYBOARD: 'Раскадровка',
  IMAGE: 'Изображение',
  AUDIO: 'Аудио',
  VIDEO: 'Видео',
  SUBTITLE: 'Субтитры',
  SOURCE_CODE: 'Код',
  REPORT: 'Отчёт',
  METADATA: 'Метаданные',
  OTHER: 'Другое',
};

export const fmtSize = (n: number) =>
  n < 1024 ? `${n} Б` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} КБ` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} МБ` : `${(n / 1024 ** 3).toFixed(2)} ГБ`;

const fmtDate = (s: string) => new Date(s).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Registered artifacts of a production project: filter by type, version history, download. */
export function ArtifactsPanel({
  api,
  artifacts,
  tasks,
  labels,
}: {
  api: Api;
  artifacts: Artifact[];
  tasks: Task[];
  /** agent address → display name */
  labels: Record<string, string>;
}) {
  const [type, setType] = useState<ArtifactType | ''>('');
  const [open, setOpen] = useState<string | null>(null);
  const counts = useMemo(() => {
    const c: Partial<Record<ArtifactType, number>> = {};
    for (const a of artifacts) c[a.type] = (c[a.type] ?? 0) + 1;
    return c;
  }, [artifacts]);
  const taskTitle = (id: string | null) => (id ? (tasks.find((t) => t.id === id)?.title ?? id) : '—');
  const shown = artifacts.filter((a) => !type || a.type === type);

  if (!artifacts.length) {
    return (
      <div className="muted small">
        Артефактов пока нет. Исполнитель регистрирует результаты через MCP (register_artifact), а файлы, сданные на ревью, регистрируются автоматически.
      </div>
    );
  }

  return (
    <div className="artifacts">
      <label className="artifact-filter">
        <span className="muted small">Тип</span>
        <Select value={type} onChange={(e) => setType(e.target.value as ArtifactType | '')}>
          <option value="">Все ({artifacts.length})</option>
          {ARTIFACT_TYPES.filter((t) => counts[t]).map((t) => (
            <option key={t} value={t}>
              {TYPE_LABEL[t]} ({counts[t]})
            </option>
          ))}
        </Select>
      </label>
      {shown.map((a) => {
        const latest = a.versions?.[0];
        const expanded = open === a.id;
        return (
          <div key={a.id} className={`artifact ${expanded ? 'open' : ''}`}>
            <button type="button" className="artifact-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : a.id)}>
              <span className={`atype ${a.type}`}>{TYPE_LABEL[a.type]}</span>
              <span className="aname">{a.name}</span>
              <span className="tag">v{a.latestVersion}</span>
            </button>
            <ArtifactLink artifactId={a.id} version={a.latestVersion} className="view-btn">
              👁 Открыть
            </ArtifactLink>
            <div className="ameta small muted">
              <span title={a.path}>{a.path}</span>
              {latest && <span>{fmtSize(latest.size)}</span>}
              <span>автор: {labels[a.author] ?? a.author}</span>
              <span title={a.taskId ?? ''}>задача: {taskTitle(a.taskId)}</span>
            </div>
            {a.description && <div className="small">{a.description}</div>}
            {expanded && (
              <div className="versions">
                <div className="small muted">История версий</div>
                {a.versions!.map((v) => (
                  <div key={v.id} className="version">
                    <div className="vline">
                      <ArtifactLink artifactId={a.id} version={v.version}>
                        <strong>v{v.version}</strong>
                      </ArtifactLink>
                      <span className="small">{fmtSize(v.size)}</span>
                      <span className="small muted">{fmtDate(v.createdAt)}</span>
                      <span className="small muted">{labels[v.author] ?? v.author}</span>
                      <a className="small dl" href={api.artifactUrl(a.id, v.version, true)} download>
                        скачать
                      </a>
                      {!v.storedOnHub && (
                        <span className="small muted" title="Больше лимита хаба — файл хранится на runner’е и передаётся потоком по запросу">
                          на runner’е
                        </span>
                      )}
                    </div>
                    <div className="small muted vdetails">
                      <span title={v.sha256}>sha256 {v.sha256.slice(0, 16)}…</span>
                      <span>{v.mime}</span>
                      {v.taskId && <span>задача: {taskTitle(v.taskId)}</span>}
                      {v.path !== a.path && <span>файл: {v.path}</span>}
                    </div>
                    {v.note && <div className="small">{v.note}</div>}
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
