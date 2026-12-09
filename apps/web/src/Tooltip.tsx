// App-styled tooltips for every element with a `title` attribute (icon buttons, collapsed sidebar, truncated
// names…). One delegated listener instead of wrapping each element: on hover the native title is moved to
// data-tip (so the OS tooltip does not show) and a themed bubble appears after a short delay.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

interface Tip {
  text: string;
  x: number;
  y: number;
  place: 'top' | 'bottom';
}

export function TooltipHost() {
  const [tip, setTip] = useState<Tip | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: HTMLElement | null = null;
    const hide = () => {
      clearTimeout(timer);
      current = null;
      setTip(null);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      // No tooltips while a button is held (dragging, selecting text).
      if (e.buttons) {
        hide();
        return;
      }
      const el = (e.target as HTMLElement | null)?.closest?.('[title],[data-tip]') as HTMLElement | null;
      if (el === current) return;
      hide();
      if (!el) return;
      const title = el.getAttribute('title');
      if (title) {
        el.setAttribute('data-tip', title);
        el.removeAttribute('title');
        if (!el.getAttribute('aria-label') && !el.textContent?.trim()) el.setAttribute('aria-label', title);
      }
      const text = el.getAttribute('data-tip');
      if (!text) return;
      current = el;
      timer = setTimeout(() => {
        if (current !== el || !el.isConnected) return;
        const r = el.getBoundingClientRect();
        const place = r.top > 48 ? 'top' : 'bottom';
        setTip({ text, x: r.left + r.width / 2, y: place === 'top' ? r.top - 6 : r.bottom + 6, place });
      }, 450);
    };
    const out = (e: PointerEvent) => {
      if (current && !current.contains(e.relatedTarget as Node | null)) hide();
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('pointerdown', hide, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('pointerdown', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('blur', hide);
      clearTimeout(timer);
    };
  }, []);
  if (!tip) return null;
  // Keep the bubble inside the window horizontally.
  const x = Math.min(Math.max(tip.x, 12 + Math.min(150, tip.text.length * 3.5)), window.innerWidth - 12 - Math.min(150, tip.text.length * 3.5));
  return createPortal(
    <div className={`tooltip ${tip.place}`} role="tooltip" style={{ left: x, top: tip.y }}>
      {tip.text}
    </div>,
    document.body,
  );
}
