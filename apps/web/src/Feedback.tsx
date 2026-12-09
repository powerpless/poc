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
