import type { HubEvent } from '@agent-hub/shared';

const LEGACY_KEY = 'agent-hub.auth';
/** Sent with every request: cookie-authenticated changes require it (cross-site requests cannot add it). */
const CSRF = { 'x-agent-hub-csrf': '1' };

export interface Session {
  authenticated: boolean;
  user?: string;
  method?: string;
  cfAccess?: boolean;
  error?: string;
}

/**
 * Browser auth is a server-side session in an HttpOnly cookie: the admin token is sent once to /auth/login
 * and is never stored in the browser. A token left in localStorage by earlier versions is exchanged for a
 * session once and removed.
 */
export async function currentSession(): Promise<Session> {
  let legacy: string | null = null;
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    legacy = raw ? (JSON.parse(raw).token ?? null) : null;
    if (raw) localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* storage unavailable */
  }
  if (legacy) await login(legacy).catch(() => {});
  const r = await fetch('/auth/session', { credentials: 'same-origin' });
  return (await r.json().catch(() => ({ authenticated: false }))) as Session;
}

export async function login(token: string): Promise<void> {
  const r = await fetch('/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...CSRF },
    body: JSON.stringify({ token }),
  });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
}

export async function logout(): Promise<void> {
  await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin', headers: CSRF }).catch(() => {});
}

/** Same-origin API client: the session cookie authenticates every request, socket and file URL. */
export class Api {
  /** Called when the session expired or was revoked. */
  onUnauthorized: () => void = () => {};

  async req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { ...CSRF, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) this.onUnauthorized();
    if (!r.ok) {
      const details = Array.isArray(j.issues) ? j.issues.map((i: { message: string }) => i.message).join('; ') : '';
      throw new Error(details || j.error || `HTTP ${r.status}`);
    }
    return j as T;
  }

  /** <audio src>: same-origin requests carry the session cookie — no token in the URL. */
  mediaUrl(id: string) {
    return `/media/${encodeURIComponent(id)}`;
  }

  private links = new Map<string, { url: string; available: boolean; runnerOnly: boolean; until: number }>();

  /**
   * Signed, short-lived URL of one artifact version for <video>/<img>/<iframe>. Cached until shortly before
   * it expires. runnerOnly: the version is streamed from the runner (bigger than the hub limit).
   */
  async artifactLink(id: string, version: number): Promise<{ url: string; available: boolean; runnerOnly: boolean }> {
    const key = `${id}@${version}`;
    const c = this.links.get(key);
    if (c && c.until > Date.now()) return c;
    const r = await this.get<{ url: string; expiresAt: string; available: boolean; runnerOnly?: boolean }>(`/api/artifacts/${encodeURIComponent(id)}/versions/${version}/link`);
    const v = { url: r.url, available: r.available, runnerOnly: !!r.runnerOnly, until: Date.parse(r.expiresAt) - 10 * 60_000 };
    this.links.set(key, v);
    return v;
  }

  /** Download/inline URL of an exact artifact version (session cookie). */
  artifactUrl(id: string, version: number, download = false) {
    return `/artifacts/${encodeURIComponent(id)}/versions/${version}/file${download ? '?download=1' : ''}`;
  }

  profileFileUrl(id: string, download = false) {
    return `/profile-files/${encodeURIComponent(id)}${download ? '?download=1' : ''}`;
  }

  /** Raw binary upload (streamed by the hub, never base64). */
  async upload<T = any>(path: string, file: Blob): Promise<T> {
    const r = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...CSRF, 'content-type': 'application/octet-stream' },
      body: file,
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) this.onUnauthorized();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j as T;
  }

  /** GET returning the raw response (downloads such as profile exports). */
  async raw(path: string): Promise<Response> {
    const r = await fetch(path, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  }

  get = <T = any>(p: string) => this.req<T>('GET', p);
  post = <T = any>(p: string, b: unknown = {}) => this.req<T>('POST', p, b);
  patch = <T = any>(p: string, b: unknown) => this.req<T>('PATCH', p, b);
  del = <T = any>(p: string) => this.req<T>('DELETE', p);

  /** Live event stream with auto-reconnect (backoff). The session cookie authenticates the socket. */
  subscribe(onEvent: (e: HubEvent | { type: 'hello' }) => void, onStatus: (online: boolean) => void): () => void {
    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    let attempt = 0;
    const open = () => {
      ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`);
      ws.onopen = () => {
        attempt = 0;
        onStatus(true);
      };
      ws.onmessage = (ev) => {
        try {
          onEvent(JSON.parse(ev.data));
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        onStatus(false);
        if (closed) return;
        attempt++;
        retry = setTimeout(open, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)));
      };
    };
    open();
    return () => {
      closed = true;
      clearTimeout(retry);
      ws?.close();
    };
  }
}
