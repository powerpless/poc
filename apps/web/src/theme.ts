// Appearance: theme (system / light / dark) and accent colour. Stored per browser/app in localStorage — a viewer
// convenience, not project data. Applied as data-theme / data-accent on <html>; styles.css does the rest.
import { useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
export const ACCENTS = [
  { id: 'indigo', label: 'Индиго', swatch: '#4f46e5' },
  { id: 'blue', label: 'Синий', swatch: '#2563eb' },
  { id: 'teal', label: 'Бирюзовый', swatch: '#0d9488' },
  { id: 'green', label: 'Зелёный', swatch: '#16a34a' },
  { id: 'orange', label: 'Оранжевый', swatch: '#ea580c' },
  { id: 'rose', label: 'Розовый', swatch: '#e11d48' },
  { id: 'violet', label: 'Фиолетовый', swatch: '#7c3aed' },
] as const;
export type Accent = (typeof ACCENTS)[number]['id'];

const KEY = 'agent-hub.appearance';
interface Appearance {
  mode: ThemeMode;
  accent: Accent;
}

function load(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return {
      mode: ['system', 'light', 'dark'].includes(v.mode) ? v.mode : 'system',
      accent: ACCENTS.some((a) => a.id === v.accent) ? v.accent : 'indigo',
    };
  } catch {
    return { mode: 'system', accent: 'indigo' };
  }
}

const media = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let state = load();
const listeners = new Set<() => void>();

export function resolvedTheme(mode = state.mode): 'light' | 'dark' {
  return mode === 'system' ? (media?.matches ? 'dark' : 'light') : mode;
}

function apply() {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme();
  root.dataset.accent = state.accent;
  root.style.colorScheme = resolvedTheme();
  // Desktop app: window buttons and background follow the theme.
  const bridge = (window as unknown as { agentHub?: { setTheme?: (t: { dark: boolean; bg: string; fg: string }) => void } }).agentHub;
  if (bridge?.setTheme) {
    const css = getComputedStyle(root);
    const hex = (v: string, fallback: string) => (/^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : fallback);
    const dark = resolvedTheme() === 'dark';
    bridge.setTheme({ dark, bg: hex(css.getPropertyValue('--panel'), dark ? '#171a21' : '#ffffff'), fg: hex(css.getPropertyValue('--text'), dark ? '#e6e8ec' : '#16181d') });
  }
}

function set(next: Partial<Appearance>) {
  state = { ...state, ...next };
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* storage unavailable — the choice lasts for this session only */
  }
  // Colours cross-fade instead of flashing when the theme changes.
  document.documentElement.classList.add('theme-anim');
  apply();
  setTimeout(() => document.documentElement.classList.remove('theme-anim'), 350);
  listeners.forEach((l) => l());
}

export function initTheme() {
  if ((window as unknown as { agentHub?: { desktop?: unknown } }).agentHub?.desktop) document.documentElement.classList.add('desktop');
  apply();
  media?.addEventListener('change', () => {
    if (state.mode === 'system') {
      apply();
      listeners.forEach((l) => l());
    }
  });
}

export function useAppearance() {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return {
    mode: state.mode,
    accent: state.accent,
    resolved: resolvedTheme(),
    setMode: (mode: ThemeMode) => set({ mode }),
    setAccent: (accent: Accent) => set({ accent }),
    toggle: () => set({ mode: resolvedTheme() === 'dark' ? 'light' : 'dark' }),
  };
}
