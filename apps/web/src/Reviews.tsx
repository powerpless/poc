import type { Review, Task } from '@agent-hub/shared';
import { ArtifactLink } from './ArtifactViewer.tsx';

const DECISION: Record<Review['decision'], { label: string; cls: string }> = {
  APPROVED: { label: 'Утверждено', cls: 'approved' },
  CHANGES_REQUESTED: { label: 'Нужны исправления', cls: 'changes' },
};

/** Current review state of a task, in one line. */
export function reviewState(t: Task, reviews: Review[], production: boolean): string {
  const last = reviews.at(-1);
  if (t.status === 'paused') return 'приостановлена — нужно ваше решение';
  if (t.status === 'review') return `на проверке у архитектора (итерация ${t.submissions})`;
  if (t.status === 'merge_pending') return production ? 'утверждено — ждёт приёмки' : 'утверждено — ждёт слияния';
  if (last?.decision === 'CHANGES_REQUESTED' && ['todo', 'in_progress'].includes(t.status)) return `исполнитель исправляет замечания (итерация ${last.iteration})`;
  if (t.status === 'done' && last?.decision === 'APPROVED') return `утверждено на итерации ${last.iteration}`;
  return t.submissions ? `итерация ${t.submissions}` : 'ещё не сдавалась';
}

/** Review history of one task: decision, reviewer, iteration, score, assessment, comments, fixes, versions. */
export function ReviewHistory({
  reviews,
  labels,
  artifactUrl,
}: {
  reviews: Review[];
  labels: Record<string, string>;
  artifactUrl: (artifactId: string, version: number) => string;
}) {
  if (!reviews.length) return null;
  return (
    <div className="review-history">
      <div className="small muted">История проверок ({reviews.length})</div>
      {[...reviews].reverse().map((r) => {
        const d = DECISION[r.decision];
        return (
          <div key={r.id} className={`review ${d.cls}`}>
            <div className="review-head">
              <span className={`decision ${d.cls}`}>{d.label}</span>
              <span className="small">итерация {r.iteration}</span>
              {r.score != null && <span className="small">оценка {r.score}/10</span>}
              <span className="small muted">
                {r.reviewer === 'human' ? 'вы' : (labels[r.reviewer] ?? r.reviewer)} · {new Date(r.createdAt).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
            <div className="small">{r.assessment}</div>
            {r.requiredChanges.length > 0 && (
              <>
                <div className="small muted">Обязательные исправления</div>
                <ol className="small required">
                  {r.requiredChanges.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ol>
              </>
            )}
            {r.comments.length > 0 && (
              <>
                <div className="small muted">Замечания</div>
                <ul className="small">
                  {r.comments.map((c, i) => (
                    <li key={i}>
                      {c.artifactId && (
                        <ArtifactLink artifactId={c.artifactId} version={c.version} className="tag">
                          {c.artifactId}
                          {c.version ? ` v${c.version}` : ''}
                        </ArtifactLink>
                      )}{' '}
                      {c.text}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {r.artifactVersions.length > 0 && (
              <div className="small">
                <span className="muted">Проверенные версии: </span>
                {r.artifactVersions.map((v, i) => (
                  <span key={v.artifactId + v.version}>
                    {i > 0 && ', '}
                    <ArtifactLink artifactId={v.artifactId} version={v.version}>
                      {v.path ?? v.name ?? v.artifactId} v{v.version}
                    </ArtifactLink>
                    <a className="dl-icon" href={artifactUrl(v.artifactId, v.version)} download title="Скачать" aria-label="Скачать">
                      ⤓
                    </a>
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
