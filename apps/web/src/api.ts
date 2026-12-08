import type { HubEvent } from '@agent-hub/shared';

const KEY = 'agent-hub.auth';

export interface Auth {
  hubUrl: string; // '' = same origin
  token: string;
}

export function loadAuth(): Auth | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveAuth(a: Auth | null) {
  try {
    if (a) localStorage.setItem(KEY, JSON.stringify(a));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
}

export class Api {
  constructor(private auth: Auth) {}

  private url(path: string) {
    return this.auth.hubUrl.replace(/\/$/, '') + path;
  }

  async req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(this.url(path), {
      method,
      headers: { authorization: `Bearer ${this.auth.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const details = Array.isArray(j.issues) ? j.issues.map((i: { message: string }) => i.message).join('; ') : '';
      throw new Error(details || j.error || `HTTP ${r.status}`);
    }
    return j as T;
  }

  /** URL for <audio src>: elements cannot send headers, so the token goes in the query. */
  mediaUrl(id: string) {
    return this.url(`/media/${encodeURIComponent(id)}?token=${encodeURIComponent(this.auth.token)}`);
  }

  private links = new Map<string, { url: string; available: boolean; until: number }>();

  /**
   * Signed, short-lived URL of one artifact version for <video>/<img>/<iframe> (the admin token never
   * goes into those URLs). Cached until shortly before it expires.
   */
  async artifactLink(id: string, version: number): Promise<{ url: string; available: boolean }> {
    const key = `${id}@${version}`;
    const c = this.links.get(key);
    if (c && c.until > Date.now()) return c;
    const r = await this.get<{ url: string; expiresAt: string; available: boolean }>(`/api/artifacts/${encodeURIComponent(id)}/versions/${version}/link`);
    const v = { url: this.url(r.url), available: r.available, until: Date.parse(r.expiresAt) - 10 * 60_000 };
    this.links.set(key, v);
    return v;
  }

  /** Download/inline URL of an exact artifact version. */
  artifactUrl(id: string, version: number, download = false) {
    return this.url(
      `/artifacts/${encodeURIComponent(id)}/versions/${version}/file?token=${encodeURIComponent(this.auth.token)}${download ? '&download=1' : ''}`,
    );
  }

  profileFileUrl(id: string, download = false) {
    return this.url(`/profile-files/${encodeURIComponent(id)}?token=${encodeURIComponent(this.auth.token)}${download ? '&download=1' : ''}`);
  }

  /** Raw binary upload (streamed by the hub, never base64). */
  async upload<T = any>(path: string, file: Blob): Promise<T> {
    const r = await fetch(this.url(path), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.auth.token}`, 'content-type': 'application/octet-stream' },
      body: file,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j as T;
  }

  /** GET returning the raw response (downloads such as profile exports). */
  async raw(path: string): Promise<Response> {
    const r = await fetch(this.url(path), { headers: { authorization: `Bearer ${this.auth.token}` } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  }

  get = <T = any>(p: string) => this.req<T>('GET', p);
  post = <T = any>(p: string, b: unknown = {}) => this.req<T>('POST', p, b);
  patch = <T = any>(p: string, b: unknown) => this.req<T>('PATCH', p, b);
  del = <T = any>(p: string) => this.req<T>('DELETE', p);

  /** Live event stream with auto-reconnect. Returns a disposer. */
  subscribe(onEvent: (e: HubEvent | { type: 'hello' }) => void, onStatus: (online: boolean) => void): () => void {
    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    const base = this.auth.hubUrl || location.origin;
    const open = () => {
      ws = new WebSocket(`${base.replace(/^http/, 'ws').replace(/\/$/, '')}/ws?token=${encodeURIComponent(this.auth.token)}`);
      ws.onopen = () => onStatus(true);
      ws.onmessage = (ev) => {
        try {
          onEvent(JSON.parse(ev.data));
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        onStatus(false);
        if (!closed) retry = setTimeout(open, 3000);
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
