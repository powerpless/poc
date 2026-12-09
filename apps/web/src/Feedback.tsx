// Toasts (errors no longer push the page down as a red banner) and loading skeletons.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';

function toastRoot(): HTMLElement {
  let el = document.getElementById('toasts');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toasts';
    el.className = 'toasts';
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  return el;
}

/** Shows `message` as a toast in the corner; closes on click, on × or after `timeoutMs`. */
export function Toast({ message, onClose, kind = 'error', timeoutMs = 9000 }: { message: string; onClose: () => void; kind?: 'error' | 'ok' | 'info'; timeoutMs?: number }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    setLeaving(false);
    if (!message) return;
    const t = setTimeout(() => setLeaving(true), timeoutMs);
    return () => clearTimeout(t);
  }, [message, timeoutMs]);
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(onClose, 180);
    return () => clearTimeout(t);
  }, [leaving]);
  if (!message) return null;
  return createPortal(
    <div className={`toast ${kind} ${leaving ? 'leaving' : ''}`} role={kind === 'error' ? 'alert' : 'status'}>
      <span className="toast-bar" />
      <div className="toast-body">{message}</div>
      <button className="icon-btn" aria-label="Закрыть уведомление" onClick={() => setLeaving(true)}>
        <Icon name="x" size={14} />
      </button>
    </div>,
    toastRoot(),
  );
}

/** Placeholder blocks while data loads. */
export function Skeleton({ rows = 3, cards = 0, title = true }: { rows?: number; cards?: number; title?: boolean }) {
  return (
    <div className="skeleton-wrap" aria-busy="true" aria-label="Загрузка">
      {title && <div className="sk sk-title" />}
      {cards > 0 && (
        <div className="sk-cards">
          {Array.from({ length: cards }, (_, i) => (
            <div key={i} className="sk sk-card" />
          ))}
        </div>
      )}
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="sk sk-line" style={{ width: `${90 - ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- confirm dialog + notifications (global)
// Replace window.confirm / window.alert, which open native OS dialogs that do not match the app.

interface AskRequest {
  id: number;
  message: string;
  title: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (ok: boolean) => void;
}
interface Note {
  id: number;
  message: string;
  kind: 'error' | 'ok' | 'info';
}
let seq = 0;
let asks: AskRequest[] = [];
let notes: Note[] = [];
const subs = new Set<() => void>();
const emit = () => subs.forEach((s) => s());

const DANGER = /удал|отозв|отклон|отмен|очист|выйти|сброс|восстанов/i;

/** Styled replacement for window.confirm. Resolves true on confirm, false on cancel / Esc / backdrop. */
export function ask(message: string, opts: { title?: string; confirmLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const danger = opts.danger ?? DANGER.test(message);
    asks = [...asks, { id: ++seq, message, title: opts.title ?? 'Подтвердите действие', confirmLabel: opts.confirmLabel ?? (/^(Удалить|Отозвать|Отклонить|Отменить|Очистить|Выйти|Восстановить|Отправить|Принять)/.exec(message)?.[1] ?? (danger ? 'Да, продолжить' : 'OK')), danger, resolve }];
    emit();
  });
}

/** Styled replacement for window.alert: a toast. */
export function notify(message: string, kind: Note['kind'] = 'ok') {
  notes = [...notes, { id: ++seq, message, kind }];
  emit();
}

function ConfirmDialog({ req }: { req: AskRequest }) {
  const [closing, setClosing] = useState(false);
  const done = (ok: boolean) => {
    if (closing) return;
    setClosing(true);
    setTimeout(() => {
      asks = asks.filter((a) => a.id !== req.id);
      emit();
      req.resolve(ok);
    }, 140);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Enter') done(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className={`dialog-overlay ${closing ? 'closing' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && done(false)}>
      <div className="dialog card" role="alertdialog" aria-modal="true" aria-labelledby={`dlg-${req.id}`}>
        <div className={`dialog-icon ${req.danger ? 'danger' : ''}`}>
          <Icon name={req.danger ? 'trash' : 'check'} size={18} />
        </div>
        <div className="dialog-text">
          <h3 id={`dlg-${req.id}`}>{req.title}</h3>
          <p>{req.message}</p>
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={() => done(false)}>
            Отмена
          </button>
          <button type="button" className={req.danger ? 'danger-solid' : 'primary'} autoFocus onClick={() => done(true)}>
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Mount once: renders pending confirm dialogs and notification toasts. */
export function FeedbackHost() {
  const [, force] = useState(0);
  useEffect(() => {
    const s = () => force((n) => n + 1);
    subs.add(s);
    return () => void subs.delete(s);
  }, []);
  return (
    <>
      {notes.map((n) => (
        <Toast
          key={n.id}
          message={n.message}
          kind={n.kind}
          timeoutMs={5000}
          onClose={() => {
            notes = notes.filter((x) => x.id !== n.id);
            emit();
          }}
        />
      ))}
      {asks[0] && createPortal(<ConfirmDialog key={asks[0].id} req={asks[0]} />, document.body)}
    </>
  );
}
