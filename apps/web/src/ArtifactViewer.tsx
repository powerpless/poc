import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { Approval, Artifact, ArtifactVersion, Review, Task, WorkflowState } from '@agent-hub/shared';
import type { Api } from './api.ts';
import { TYPE_LABEL, fmtSize } from './Artifacts.tsx';
import { MARKDOWN_PURIFY, diffLines, diffStats, isAllowedImageSrc, isTextKind, jsonTokens, viewKind, type ViewKind } from './viewer-utils.ts';
import { Icon } from './Icon.tsx';
import { Select } from './Select.tsx';

// ----------------------------------------------------------------- opening

export interface ViewerTarget {
  artifactId: string;
  version?: number;
  /** Opened from an approval card: show exactly the version waiting for the decision. */
  approvalId?: string;
}

const ViewerContext = createContext<(t: ViewerTarget) => void>(() => {});
export const ViewerProvider = ({ open, children }: { open: (t: ViewerTarget) => void; children: ReactNode }) => <ViewerContext.Provider value={open}>{children}</ViewerContext.Provider>;
export const useOpenArtifact = () => useContext(ViewerContext);

/** Inline link that opens an artifact version in the viewer. */
export function ArtifactLink({ artifactId, version, approvalId, children, className = '' }: ViewerTarget & { children: ReactNode; className?: string }) {
  const open = useOpenArtifact();
  return (
    <button type="button" className={`linklike ${className}`} onClick={() => open({ artifactId, version, approvalId })} title="Открыть в просмотрщике">
      {children}
    </button>
  );
}

// ----------------------------------------------------------------- markdown

let hooked = false;
export function renderMarkdown(text: string): string {
  if (!hooked) {
    hooked = true;
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
      }
      if (node.tagName === 'IMG' && !isAllowedImageSrc(node.getAttribute('src') ?? '')) {
        node.replaceWith(document.createTextNode(`[изображение: ${node.getAttribute('alt') || node.getAttribute('src') || ''}]`));
      }
    });
  }
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  return DOMPurify.sanitize(html, MARKDOWN_PURIFY as any) as unknown as string;
}

// ----------------------------------------------------------------- viewer

const TEXT_LIMIT = 2 * 1024 * 1024;
const fmtDate = (s: string) => new Date(s).toLocaleString([], { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
const hasRef = (refs: { artifactId: string; version: number }[] | undefined, id: string, v: number) => !!refs?.some((r) => r.artifactId === id && r.version === v);

export function ArtifactViewer({
  api,
  projectId,
  target,
  artifacts,
  tasks,
  reviews,
  approvals,
  workflow,
  labels,
  act,
  onClose,
}: {
  api: Api;
  projectId: string;
  target: ViewerTarget;
  artifacts: Artifact[];
  tasks: Task[];
  reviews: Review[];
  approvals: Approval[];
  workflow: WorkflowState | null;
  labels: Record<string, string>;
  act: (fn: () => Promise<unknown>) => void;
  onClose: () => void;
}) {
  const art = artifacts.find((a) => a.id === target.artifactId);
  const fromApproval = target.approvalId ? approvals.find((a) => a.id === target.approvalId) : undefined;
  const initial = target.version ?? fromApproval?.artifactVersions.find((r) => r.artifactId === target.artifactId)?.version ?? art?.latestVersion ?? 1;
  const [ver, setVer] = useState(initial);
  const [compare, setCompare] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !document.fullscreenElement && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!art) {
    return (
      <Modal onClose={onClose} title="Артефакт не найден">
        <div className="empty">Артефакт {target.artifactId} не найден в этом проекте.</div>
      </Modal>
    );
  }
  const versions = art.versions ?? [];
  const v = versions.find((x) => x.version === ver) ?? versions[0];
  const kind = viewKind(v.mime, v.path);
  const task = tasks.find((t) => t.id === (v.taskId ?? art.taskId));
  const stages = (workflow?.stages ?? []).filter((s) => hasRef(s.outputVersions, art.id, v.version) || hasRef(s.approvedVersions, art.id, v.version) || (task?.stageId === s.id));
  const versionReviews = reviews.filter((r) => hasRef(r.artifactVersions, art.id, v.version));
  const comments = reviews.flatMap((r) => r.comments.filter((c) => c.artifactId === art.id && (c.version == null || c.version === v.version)).map((c) => ({ ...c, review: r })));
  const versionApprovals = approvals.filter((a) => hasRef(a.artifactVersions, art.id, v.version));
  // The decision that can be taken here: the approval it was opened from, or a pending one covering this version.
  const decision =
    (fromApproval?.status === 'pending' ? fromApproval : undefined) ??
    versionApprovals.find((a) => a.status === 'pending' && (a.kind === 'merge' || a.kind === 'stage'));
  const decisionVersion = decision?.artifactVersions.find((r) => r.artifactId === art.id)?.version;

  return (
    <Modal
      onClose={onClose}
      title={
        <>
          <span className={`atype ${art.type}`}>{TYPE_LABEL[art.type]}</span> {art.name} <span className="tag">v{v.version}</span>
          <span className="small muted"> {v.path}</span>
        </>
      }
      actions={
        <>
          <DownloadButton api={api} v={v} />
          <button className="small" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : boxRef.current?.requestFullscreen())} title="Полноэкранный режим">
            ⛶
          </button>
        </>
      }
    >
      <div className="viewer-body">
        <div className="viewer-main" ref={boxRef}>
          {compare != null && isTextKind(kind) ? (
            <DiffView api={api} art={art} a={versions.find((x) => x.version === compare)!} b={v} />
          ) : (
            <>
              {!v.storedOnHub && (
                <RunnerOnlyNote api={api} projectId={projectId} v={v} latest={v.version === art.latestVersion} kind={kind} act={act} />
              )}
              <Preview key={`${art.id}@${v.version}`} api={api} v={v} kind={kind} />
            </>
          )}
        </div>
        <aside className="viewer-side">
          <dl className="viewer-meta small">
            <dt>Тип</dt>
            <dd>
              {TYPE_LABEL[art.type]} · {v.mime}
            </dd>
            <dt>Автор</dt>
            <dd>{labels[v.author] ?? v.author}</dd>
            <dt>Версия</dt>
            <dd>
              v{v.version} из {art.latestVersion} · {fmtDate(v.createdAt)}
            </dd>
            <dt>Размер</dt>
            <dd>{fmtSize(v.size)}</dd>
            <dt>Задача</dt>
            <dd>{task ? `${task.title} [${task.status}]` : '—'}</dd>
            <dt>Этап</dt>
            <dd>{stages.length ? stages.map((s) => `${s.name} [${s.status}]`).join(', ') : '—'}</dd>
            <dt>Ревью</dt>
            <dd>
              {versionReviews.length
                ? versionReviews.map((r) => (
                    <span key={r.id} className={`decision ${r.decision === 'APPROVED' ? 'approved' : 'changes'}`}>
                      {r.decision === 'APPROVED' ? 'утверждено' : 'нужны исправления'} (ит. {r.iteration}
                      {r.score != null ? `, ${r.score}/10` : ''})
                    </span>
                  ))
                : 'эта версия не проверялась'}
            </dd>
            <dt>Согласование</dt>
            <dd>
              {versionApprovals.length
                ? versionApprovals.map((a) => (
                    <div key={a.id}>
                      {APPROVAL_STATUS[a.status]} — {a.title}
                    </div>
                  ))
                : '—'}
            </dd>
          </dl>
          {v.note && <div className="small">Заметка версии: {v.note}</div>}

          <div className="viewer-section">
            <div className="small muted">Замечания к v{v.version} ({comments.length})</div>
            {comments.length ? (
              <ul className="small">
                {comments.map((c, i) => (
                  <li key={i}>
                    {c.text} <span className="muted">— {labels[c.review.reviewer] ?? c.review.reviewer}, ит. {c.review.iteration}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="small muted">нет</div>
            )}
          </div>

          <div className="viewer-section">
            <div className="small muted">История версий</div>
            <div className="viewer-versions">
              {versions.map((x) => (
                <div key={x.id} className={`vrow ${x.version === v.version ? 'active' : ''}`}>
                  <button className="linklike" onClick={() => (setVer(x.version), compare === x.version && setCompare(null))}>
                    v{x.version}
                  </button>
                  <span className="small muted">
                    {fmtDate(x.createdAt)} · {fmtSize(x.size)}
                    {x.version === decisionVersion ? ' · ждёт решения' : ''}
                  </span>
                </div>
              ))}
            </div>
            {isTextKind(kind) && versions.length > 1 && (
              <label className="small">
                Сравнить с{' '}
                <Select value={compare ?? ''} onChange={(e) => setCompare(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">— без сравнения —</option>
                  {versions
                    .filter((x) => x.version !== v.version)
                    .map((x) => (
                      <option key={x.version} value={x.version}>
                        v{x.version}
                      </option>
                    ))}
                </Select>
              </label>
            )}
          </div>

          {decision && (
            <DecisionBox
              key={decision.id}
              api={api}
              projectId={projectId}
              approval={decision}
              workflow={workflow}
              viewing={v.version}
              pending={decisionVersion}
              onShowPending={() => decisionVersion && (setVer(decisionVersion), setCompare(null))}
              act={act}
              artLabel={`${art.name} v${v.version}`}
            />
          )}
          {!decision && <CommentBox api={api} projectId={projectId} act={act} artLabel={`${art.name} (${art.id}) v${v.version}`} />}
        </aside>
      </div>
    </Modal>
  );
}

/**
 * Versions bigger than the hub limit stay on the runner: they are streamed from it on demand (Range
 * requests through the runner's authorized channel). For quick review a small preview can be generated
 * by the FFmpeg preview tool — the original stays downloadable.
 */
function RunnerOnlyNote({ api, projectId, v, latest, kind, act }: { api: Api; projectId: string; v: ArtifactVersion; latest: boolean; kind: ViewKind; act: (fn: () => Promise<unknown>) => void }) {
  const [msg, setMsg] = useState('');
  const out = `previews/${v.path.replace(/\.[^./]+$/, '').split('/').pop()}-v${v.version}-360p.mp4`;
  return (
    <div className="viewer-toolbar small runner-only">
      <span>Файл больше лимита хаба: он хранится на runner’е и передаётся потоком по запросу (нужен подключённый runner).</span>
      {kind === 'video' && latest && (
        <button
          className="small"
          onClick={() =>
            act(() =>
              api
                .post(`/api/projects/${projectId}/tool-executions`, { toolId: 'ffmpeg_preview', params: { input: v.path, output: out, height: 360 } })
                .then(() => setMsg(`Превью ставится в очередь: ${out} (раздел «Инструменты»)`)),
            )
          }
        >
          Сделать уменьшенное превью
        </button>
      )}
      {msg && <span className="ok-text">{msg}</span>}
    </div>
  );
}

const APPROVAL_STATUS: Record<Approval['status'], string> = { pending: '⏳ ожидает решения', approved: '✔ одобрено', rejected: '✖ отклонено', superseded: '↷ неактуально' };

function Modal({ title, actions, onClose, children }: { title: ReactNode; actions?: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="viewer-overlay" role="dialog" aria-modal="true" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="viewer card">
        <div className="viewer-head">
          <div className="viewer-title">{title}</div>
          <div className="actions">
            {actions}
            <button className="small ghost" onClick={onClose} aria-label="Закрыть">
              <Icon name="x" />
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

function DownloadButton({ api, v }: { api: Api; v: ArtifactVersion }) {
  return (
    <button
      className="small"
      onClick={async () => {
        const { url } = await api.artifactLink(v.artifactId, v.version);
        const a = document.createElement('a');
        a.href = `${url}&download=1`;
        a.download = v.path.split('/').pop() ?? 'file';
        a.click();
      }}
    >
      Скачать
    </button>
  );
}

function useLink(api: Api, v: ArtifactVersion) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .artifactLink(v.artifactId, v.version)
      .then((r) => live && setUrl(r.url))
      .catch((e) => live && setErr(e.message));
    return () => {
      live = false;
    };
  }, [api, v.artifactId, v.version]);
  return { url, err };
}

/** First TEXT_LIMIT bytes of a version (Range request — big files are never loaded whole). */
function useText(api: Api, v: ArtifactVersion | undefined) {
  const [state, setState] = useState<{ text: string | null; truncated: boolean; err: string | null }>({ text: null, truncated: false, err: null });
  useEffect(() => {
    if (!v) return;
    let live = true;
    setState({ text: null, truncated: false, err: null });
    (async () => {
      const { url } = await api.artifactLink(v.artifactId, v.version);
      const r = await fetch(url, { headers: { range: `bytes=0-${TEXT_LIMIT - 1}` } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = new TextDecoder('utf-8', { fatal: false }).decode(await r.arrayBuffer());
      if (live) setState({ text, truncated: v.size > TEXT_LIMIT, err: null });
    })().catch((e) => live && setState({ text: null, truncated: false, err: (e as Error).message }));
    return () => {
      live = false;
    };
  }, [api, v?.artifactId, v?.version]);
  return state;
}

function Preview({ api, v, kind }: { api: Api; v: ArtifactVersion; kind: ViewKind }) {
  if (kind === 'markdown' || kind === 'text' || kind === 'json') return <TextPreview api={api} v={v} kind={kind} />;
  if (kind === 'image' || kind === 'svg') return <ImagePreview api={api} v={v} svg={kind === 'svg'} />;
  if (kind === 'audio' || kind === 'video') return <MediaPreview api={api} v={v} video={kind === 'video'} />;
  if (kind === 'pdf') return <FramePreview api={api} v={v} pdf />;
  if (kind === 'html') return <FramePreview api={api} v={v} />;
  return (
    <div className="viewer-msg">
      Просмотр формата {v.mime} не поддерживается — скачайте файл.
      <div>
        <DownloadButton api={api} v={v} />
      </div>
    </div>
  );
}

function TextPreview({ api, v, kind }: { api: Api; v: ArtifactVersion; kind: 'markdown' | 'text' | 'json' }) {
  const { text, truncated, err } = useText(api, v);
  const [raw, setRaw] = useState(false);
  const md = useMemo(() => (kind === 'markdown' && text != null && !raw ? renderMarkdown(text) : ''), [kind, text, raw]);
  const json = useMemo(() => (kind === 'json' && text != null && !raw ? jsonTokens(text) : null), [kind, text, raw]);
  if (err) return <div className="viewer-msg error">Не удалось загрузить: {err}</div>;
  if (text == null) return <div className="viewer-msg">Загрузка…</div>;
  return (
    <div className="viewer-text">
      <div className="viewer-toolbar small">
        {kind !== 'text' && (
          <label className="check">
            <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> исходный текст
          </label>
        )}
        {truncated && <span className="warn">Показаны первые {fmtSize(TEXT_LIMIT)} из {fmtSize(v.size)} — скачайте файл целиком.</span>}
        {json?.error && <span className="warn">JSON не разобран: {json.error}</span>}
      </div>
      {kind === 'markdown' && !raw ? (
        <div className="markdown" dangerouslySetInnerHTML={{ __html: md }} />
      ) : json && !json.error ? (
        <pre className="code json">
          {json.tokens.map((t, i) => (t.t === 'ws' ? t.v : <span key={i} className={`j-${t.t}`}>{t.v}</span>))}
        </pre>
      ) : (
        <pre className="code">{text}</pre>
      )}
    </div>
  );
}

function ImagePreview({ api, v, svg }: { api: Api; v: ArtifactVersion; svg: boolean }) {
  const { url, err } = useLink(api, v);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  if (err || failed) return <div className="viewer-msg error">Не удалось загрузить изображение{err ? `: ${err}` : ''}.</div>;
  if (!url) return <div className="viewer-msg">Загрузка…</div>;
  const step = (d: number) => setZoom((z) => Math.min(8, Math.max(0.1, (z === 'fit' ? 1 : z) * d)));
  return (
    <div className="viewer-image">
      <div className="viewer-toolbar small">
        <button className="small" onClick={() => setZoom('fit')} aria-pressed={zoom === 'fit'}>
          Вписать
        </button>
        <button className="small" onClick={() => setZoom(1)} aria-pressed={zoom === 1}>
          100%
        </button>
        <button className="small" onClick={() => step(1 / 1.25)} aria-label="Уменьшить">
          −
        </button>
        <button className="small" onClick={() => step(1.25)} aria-label="Увеличить">
          +
        </button>
        <span className="muted">
          {zoom === 'fit' ? 'по размеру окна' : `${Math.round(zoom * 100)}%`}
          {size ? ` · ${size.w}×${size.h}` : ''}
          {svg ? ' · SVG показывается как изображение (скрипты не выполняются)' : ''}
        </span>
      </div>
      <div className={`image-stage ${zoom === 'fit' ? 'fit' : ''}`}>
        <img
          src={url}
          alt={v.path}
          onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          onError={() => setFailed(true)}
          onClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
          style={zoom === 'fit' ? undefined : { width: size ? size.w * zoom : undefined, maxWidth: 'none', maxHeight: 'none' }}
        />
      </div>
    </div>
  );
}

const MEDIA_ERROR: Record<number, string> = {
  1: 'воспроизведение прервано',
  2: 'сетевая ошибка при загрузке',
  3: 'файл повреждён или кодек не поддерживается',
  4: 'формат не поддерживается браузером',
};

function MediaPreview({ api, v, video }: { api: Api; v: ArtifactVersion; video: boolean }) {
  const { url, err } = useLink(api, v);
  const [status, setStatus] = useState<'loading' | 'ready' | 'buffering' | 'error'>('loading');
  const [error, setError] = useState('');
  const [dims, setDims] = useState<{ w: number; h: number; d: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  if (err) return <div className="viewer-msg error">Не удалось получить ссылку: {err}</div>;
  if (!url) return <div className="viewer-msg">Загрузка…</div>;
  const common = {
    src: url,
    controls: true,
    preload: 'metadata' as const,
    onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = e.currentTarget as HTMLVideoElement;
      setDims({ w: el.videoWidth ?? 0, h: el.videoHeight ?? 0, d: el.duration });
      setStatus('ready');
    },
    onWaiting: () => setStatus('buffering'),
    onCanPlay: () => setStatus('ready'),
    onPlaying: () => setStatus('ready'),
    onError: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const code = e.currentTarget.error?.code ?? 0;
      setError(MEDIA_ERROR[code] ?? 'не удалось воспроизвести');
      setStatus('error');
    },
  };
  const orientation = dims && dims.w && dims.h ? (dims.h > dims.w ? 'vertical' : dims.h === dims.w ? 'square' : 'horizontal') : '';
  return (
    <div className="viewer-media">
      <div className="viewer-toolbar small">
        <span className={`media-status ${status}`}>
          {status === 'loading' ? 'Загрузка метаданных…' : status === 'buffering' ? 'Буферизация…' : status === 'error' ? `Ошибка: ${error}` : 'Готово'}
        </span>
        {dims && (
          <span className="muted">
            {isFinite(dims.d) ? `${Math.floor(dims.d / 60)}:${String(Math.floor(dims.d % 60)).padStart(2, '0')}` : ''}
            {video && dims.w ? ` · ${dims.w}×${dims.h} · ${orientation === 'vertical' ? 'вертикальное' : orientation === 'square' ? 'квадратное' : 'горизонтальное'}` : ''}
          </span>
        )}
        {video && (
          <button className="small" onClick={() => wrap.current?.requestFullscreen()}>
            ⛶ Во весь экран
          </button>
        )}
      </div>
      <div ref={wrap} className={`media-stage ${video ? 'video' : 'audio'} ${orientation}`}>
        {video ? <video {...common} playsInline /> : <audio {...common} />}
      </div>
    </div>
  );
}

function FramePreview({ api, v, pdf = false }: { api: Api; v: ArtifactVersion; pdf?: boolean }) {
  const { url, err } = useLink(api, v);
  const [scripts, setScripts] = useState(false);
  if (err) return <div className="viewer-msg error">Не удалось получить ссылку: {err}</div>;
  if (!url) return <div className="viewer-msg">Загрузка…</div>;
  if (pdf) {
    return (
      <div className="viewer-frame">
        <div className="viewer-toolbar small">
          <a href={url} target="_blank" rel="noopener noreferrer">
            открыть в новой вкладке
          </a>
        </div>
        <iframe title={v.path} src={url} referrerPolicy="no-referrer" />
      </div>
    );
  }
  return (
    <div className="viewer-frame">
      <div className="viewer-toolbar small">
        <span className="muted">Изолированное превью: без доступа к Agent Hub, сети и хранилищу.</span>
        <label className="check">
          <input type="checkbox" checked={scripts} onChange={(e) => setScripts(e.target.checked)} /> выполнять скрипты страницы (внутри песочницы)
        </label>
      </div>
      <iframe key={String(scripts)} title={v.path} src={scripts ? `${url}&scripts=1` : url} sandbox={scripts ? 'allow-scripts' : ''} referrerPolicy="no-referrer" />
    </div>
  );
}

function DiffView({ api, art, a, b }: { api: Api; art: Artifact; a: ArtifactVersion; b: ArtifactVersion }) {
  const [older, newer] = a.version < b.version ? [a, b] : [b, a];
  const ta = useText(api, older);
  const tb = useText(api, newer);
  const ops = useMemo(() => (ta.text != null && tb.text != null ? diffLines(ta.text, tb.text) : null), [ta.text, tb.text]);
  if (ta.err || tb.err) return <div className="viewer-msg error">Не удалось загрузить версии: {ta.err ?? tb.err}</div>;
  if (!ops) return <div className="viewer-msg">Загрузка версий…</div>;
  const st = diffStats(ops);
  return (
    <div className="viewer-text">
      <div className="viewer-toolbar small">
        <span>
          {art.name}: v{older.version} → v{newer.version}
        </span>
        <span className="diff-add-c">+{st.added}</span>
        <span className="diff-del-c">−{st.removed}</span>
        {(ta.truncated || tb.truncated) && <span className="warn">сравниваются первые {fmtSize(TEXT_LIMIT)}</span>}
      </div>
      <pre className="code diff">
        {ops.map((o, i) => (
          <div key={i} className={`dl ${o.type}`}>
            <span className="ln">{o.a ?? ''}</span>
            <span className="ln">{o.b ?? ''}</span>
            <span className="sg">{o.type === 'add' ? '+' : o.type === 'del' ? '−' : ' '}</span>
            {o.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}

/** Decision through the EXISTING approvals: stage gates → /workflow/stages/:id/decision, others → /approvals/:id. */
function DecisionBox({
  api,
  projectId,
  approval,
  workflow,
  viewing,
  pending,
  onShowPending,
  act,
  artLabel,
}: {
  api: Api;
  projectId: string;
  approval: Approval;
  workflow: WorkflowState | null;
  viewing: number;
  pending: number | undefined;
  onShowPending: () => void;
  act: (fn: () => Promise<unknown>) => void;
  artLabel: string;
}) {
  const [comment, setComment] = useState('');
  const [option, setOption] = useState('');
  const stage = approval.kind === 'stage' ? workflow?.stages.find((s) => s.id === approval.stageId) : undefined;
  const other = pending != null && pending !== viewing;
  const done = () => setComment('');
  const stageDecision = (decision: 'approve' | 'changes' | 'reject') =>
    act(() => api.post(`/api/workflow/stages/${approval.stageId}/decision`, { decision, comment, ...(option ? { option } : {}) }).then(done));
  const resolve = (decision: 'approved' | 'rejected') => act(() => api.post(`/api/approvals/${approval.id}`, { decision, response: comment }).then(done));
  return (
    <div className="viewer-section gate">
      <strong className="small">{approval.kind === 'stage' ? 'Согласование этапа' : 'Приёмка результата'}</strong>
      <div className="small">{approval.title}</div>
      <div className="small muted">Решение относится к v{pending ?? '?'} этого файла{approval.artifactVersions.length > 1 ? ` и ещё ${approval.artifactVersions.length - 1} файлам` : ''}.</div>
      {other && (
        <div className="warn small">
          Вы смотрите v{viewing}, а решения ждёт v{pending}.{' '}
          <button className="linklike" onClick={onShowPending}>
            Открыть v{pending}
          </button>
        </div>
      )}
      {stage && stage.options.length > 0 && (
        <div className="options">
          {stage.options.map((o) => (
            <label key={o.key} className="check small">
              <input type="radio" name={`vopt-${stage.id}`} checked={option === o.key} onChange={() => setOption(o.key)} />
              <span>
                <strong>{o.label}</strong>
                {o.description && ` — ${o.description}`}
              </span>
            </label>
          ))}
        </div>
      )}
      <textarea rows={3} placeholder="Комментарий (для «Запросить изменения» — что исправить)" value={comment} onChange={(e) => setComment(e.target.value)} />
      <div className="actions">
        <button
          className="small"
          disabled={!comment.trim()}
          title="Отправить комментарий архитектору без решения"
          onClick={() => act(() => api.post(`/api/projects/${projectId}/messages`, { to: null, body: `Комментарий к ${artLabel}:\n${comment}` }).then(done))}
        >
          Комментарий
        </button>
        {approval.kind === 'stage' ? (
          <>
            <button className="small" onClick={() => stageDecision('changes')}>
              Запросить изменения
            </button>
            <button className="primary small" disabled={other || (!!stage && stage.options.length > 1 && !option)} onClick={() => stageDecision('approve')}>
              Утвердить
            </button>
          </>
        ) : (
          <>
            <button className="small" onClick={() => resolve('rejected')} title="Отклонить с комментарием — задача вернётся исполнителю">
              Запросить изменения
            </button>
            <button className="primary small" disabled={other} onClick={() => resolve('approved')}>
              Утвердить
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function CommentBox({ api, projectId, act, artLabel }: { api: Api; projectId: string; act: (fn: () => Promise<unknown>) => void; artLabel: string }) {
  const [comment, setComment] = useState('');
  return (
    <div className="viewer-section">
      <div className="small muted">Комментарий к этой версии (уйдёт в переписку проекта)</div>
      <textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
      <div className="actions">
        <button className="small" disabled={!comment.trim()} onClick={() => act(() => api.post(`/api/projects/${projectId}/messages`, { to: null, body: `Комментарий к ${artLabel}:\n${comment}` }).then(() => setComment('')))}>
          Отправить
        </button>
      </div>
    </div>
  );
}
