// Authentication and authorization.
//
// Principals:
//   admin  — the user: browser session (HttpOnly cookie, server-side, revocable) or `Authorization: Bearer
//            <HUB_ADMIN_TOKEN>` for scripts. Never a token in the URL.
//   runner — `Authorization: Bearer <HUB_RUNNER_TOKEN>`; only /api/runner/* and the runner socket.
//   agent  — per-agent token; only /mcp.
// Runner and MCP endpoints are local-only (no forwarding headers, loopback peer) unless HUB_REMOTE_RUNNER=1
// (hub and runner on different machines).
// Cloudflare Access: the Cf-Access-Jwt-Assertion JWT is verified (RS256 signature against the team's JWKS,
// issuer, audience, expiry) — identity headers alone are never trusted. With CF_ACCESS_ENFORCE=1 every
// request that comes through a proxy must carry a valid Access JWT, in addition to the hub's own auth.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyReply, FastifyRequest } from 'fastify';

export type Principal = { role: 'admin'; via: 'session' | 'bearer' | 'cf-access'; user: string; sessionId?: string } | { role: 'runner' } | null;

export interface AuthConfig {
  adminToken: string;
  /** SHA-256 of runner tokens from the environment (HUB_RUNNER_TOKEN / HUB_RUNNER_TOKEN_SHA256). */
  runnerTokenHashes: string[];
  /** Configuration problems found at startup (shown in diagnostics). */
  problems: string[];
  remoteRunner: boolean;
  sessionDays: number;
  publicUrl: string;
  allowedOrigins: string[];
  cf: { teamDomain: string; aud: string; certsUrl: string; allowedEmails: string[]; enforce: boolean } | null;
}

export function loadAuthConfig(env = process.env): AuthConfig {
  const adminToken = env.HUB_ADMIN_TOKEN ?? '';
  const problems: string[] = [];
  const runnerTokenHashes: string[] = (env.HUB_RUNNER_TOKEN_SHA256 ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-f0-9]{64}$/.test(s));
  if (env.HUB_RUNNER_TOKEN) {
    if (env.HUB_RUNNER_TOKEN === adminToken) problems.push('HUB_RUNNER_TOKEN equals HUB_ADMIN_TOKEN — ignored. Issue a separate runner token: npm run runner:token');
    else runnerTokenHashes.push(createHash('sha256').update(env.HUB_RUNNER_TOKEN).digest('hex'));
  }
  const team = (env.CF_ACCESS_TEAM_DOMAIN ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return {
    adminToken,
    runnerTokenHashes,
    problems,
    remoteRunner: env.HUB_REMOTE_RUNNER === '1',
    sessionDays: Math.max(1, Number(env.HUB_SESSION_DAYS ?? 30)),
    publicUrl: env.HUB_PUBLIC_URL ?? '',
    allowedOrigins: (env.HUB_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
    cf: team
      ? {
          teamDomain: team,
          aud: env.CF_ACCESS_AUD ?? '',
          certsUrl: env.CF_ACCESS_CERTS_URL || `https://${team}/cdn-cgi/access/certs`,
          allowedEmails: (env.CF_ACCESS_ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
          enforce: env.CF_ACCESS_ENFORCE === '1',
        }
      : null,
  };
}

export const safeEq = (a: string, b: string) => {
  if (!a || !b) return false;
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
};

/** Token from the Authorization header only (URLs end up in logs, history and Referer). */
export const headerToken = (req: FastifyRequest) => {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
};

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const FORWARD_HEADERS = ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'cf-ray', 'x-forwarded-host'];
const isLoopback = (a: string | undefined) => !!a && (a === '::1' || a.startsWith('127.') || a === '::ffff:127.0.0.1' || /^::ffff:127\./.test(a));

/** Direct connection from this machine (not through a tunnel / reverse proxy). */
export function isLocalRequest(req: { headers: Record<string, unknown>; socket: { remoteAddress?: string } }) {
  return isLoopback(req.socket.remoteAddress) && !FORWARD_HEADERS.some((h) => req.headers[h] !== undefined);
}

// ------------------------------------------------------------- Cloudflare Access

type Jwk = { kid: string; kty: string; n: string; e: string; alg?: string };

export class CfAccessVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(private cfg: NonNullable<AuthConfig['cf']>) {}

  private async refresh(force = false) {
    if (!force && Date.now() - this.fetchedAt < 60 * 60_000 && this.keys.size) return;
    if (force && Date.now() - this.fetchedAt < 30_000) return; // unknown kid storms
    this.inflight ??= (async () => {
      try {
        const r = await fetch(this.cfg.certsUrl, { signal: AbortSignal.timeout(10_000) });
        if (!r.ok) throw new Error(`JWKS HTTP ${r.status}`);
        const j = (await r.json()) as { keys: Jwk[] };
        const next = new Map<string, KeyObject>();
        for (const k of j.keys ?? []) if (k.kty === 'RSA' && k.kid) next.set(k.kid, createPublicKey({ key: k as any, format: 'jwk' }));
        this.keys = next;
        this.fetchedAt = Date.now();
      } finally {
        this.inflight = null;
      }
    })();
    await this.inflight;
  }

  /** Verified identity (email) or an error message. */
  async verify(token: string): Promise<{ email: string } | { error: string }> {
    const parts = token.split('.');
    if (parts.length !== 3) return { error: 'malformed token' };
    let header: any;
    let payload: any;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    } catch {
      return { error: 'malformed token' };
    }
    if (header.alg !== 'RS256') return { error: `unsupported alg ${header.alg}` };
    try {
      await this.refresh();
      if (!this.keys.has(header.kid)) await this.refresh(true);
    } catch (e) {
      return { error: `cannot load Cloudflare Access keys: ${(e as Error).message}` };
    }
    const key = this.keys.get(header.kid);
    if (!key) return { error: 'unknown signing key' };
    const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) return { error: 'bad signature' };
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp < now - 30) return { error: 'expired' };
    if (typeof payload.nbf === 'number' && payload.nbf > now + 30) return { error: 'not yet valid' };
    if (payload.iss !== `https://${this.cfg.teamDomain}`) return { error: 'wrong issuer' };
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!this.cfg.aud || !aud.includes(this.cfg.aud)) return { error: 'wrong audience' };
    const email = String(payload.email ?? '').toLowerCase();
    if (!email) return { error: 'no identity (service tokens are not accepted for the UI)' };
    if (this.cfg.allowedEmails.length && !this.cfg.allowedEmails.includes(email)) return { error: `${email} is not allowed` };
    return { email };
  }
}

// --------------------------------------------------------------------- sessions

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export interface SessionInfo {
  id: string;
  user: string;
  method: string;
  createdAt: string;
  lastSeen: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
  current?: boolean;
}

export class Auth {
  readonly cf: CfAccessVerifier | null;
  private failures = new Map<string, { n: number; until: number }>();

  constructor(
    private db: DatabaseSync,
    readonly cfg: AuthConfig,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user TEXT NOT NULL,
      method TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT ''
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS runner_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    )`);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
    this.cf = cfg.cf ? new CfAccessVerifier(cfg.cf) : null;
  }

  /** Runner credentials: tokens issued by the hub (hash in SQLite) or from the environment. Never the admin token. */
  runnerCredentialsConfigured() {
    return this.cfg.runnerTokenHashes.length > 0 || !!this.db.prepare('SELECT 1 FROM runner_tokens WHERE revoked_at IS NULL LIMIT 1').get();
  }

  issueRunnerToken(name: string): { id: string; token: string } {
    const token = 'rnr_' + randomBytes(32).toString('base64url');
    const id = randomBytes(6).toString('hex');
    this.db.prepare('INSERT INTO runner_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name.slice(0, 100) || 'runner', hash(token), new Date().toISOString());
    return { id, token };
  }

  listRunnerTokens() {
    return (this.db.prepare('SELECT id, name, created_at, last_used_at, revoked_at FROM runner_tokens ORDER BY created_at DESC').all() as any[]).map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at ?? null,
      revokedAt: r.revoked_at ?? null,
    }));
  }

  revokeRunnerToken(id: string) {
    this.db.prepare('UPDATE runner_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id);
  }

  private runnerTokenOk(token: string): boolean {
    if (!token || safeEq(token, this.cfg.adminToken)) return false; // the admin token is never a runner credential
    const h = hash(token);
    if (this.cfg.runnerTokenHashes.some((x) => safeEq(x, h))) return true;
    const row = this.db.prepare('SELECT id, last_used_at FROM runner_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(h) as any;
    if (!row) return false;
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) this.db.prepare('UPDATE runner_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    return true;
  }

  /** https? (direct TLS, or a trusted proxy's X-Forwarded-Proto). */
  private secure(req: FastifyRequest) {
    // HTTPS directly or via a trusted proxy (X-Forwarded-Proto). HUB_COOKIE_SECURE=1 forces it (e.g. TLS terminated elsewhere).
    return req.protocol === 'https' || process.env.HUB_COOKIE_SECURE === '1';
  }

  cookieName(req: FastifyRequest) {
    return this.secure(req) ? '__Host-agent_hub' : 'agent_hub';
  }

  private ttlMs() {
    return this.cfg.sessionDays * 24 * 3600_000;
  }

  createSession(req: FastifyRequest, reply: FastifyReply, user: string, method: string) {
    const token = randomBytes(32).toString('base64url');
    const id = randomBytes(9).toString('base64url');
    const now = new Date();
    this.db
      .prepare('INSERT INTO sessions (id, token_hash, user, method, created_at, last_seen, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, hash(token), user, method, now.toISOString(), now.toISOString(), new Date(now.getTime() + this.ttlMs()).toISOString(), req.ip ?? '', String(req.headers['user-agent'] ?? '').slice(0, 300));
    const secure = this.secure(req);
    reply.header(
      'set-cookie',
      `${this.cookieName(req)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(this.ttlMs() / 1000)}${secure ? '; Secure' : ''}`,
    );
    return id;
  }

  clearCookie(req: FastifyRequest, reply: FastifyReply) {
    reply.header('set-cookie', `${this.cookieName(req)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secure(req) ? '; Secure' : ''}`);
  }

  /** Session from the cookie (sliding expiry). */
  session(req: FastifyRequest): { id: string; user: string; method: string } | null {
    const c = parseCookies(req.headers.cookie);
    const token = c['__Host-agent_hub'] ?? c['agent_hub'];
    if (!token) return null;
    const row = this.db.prepare('SELECT id, user, method, last_seen, expires_at FROM sessions WHERE token_hash = ?').get(hash(token)) as any;
    if (!row) return null;
    const now = Date.now();
    if (Date.parse(row.expires_at) < now) {
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id);
      return null;
    }
    if (now - Date.parse(row.last_seen) > 5 * 60_000) {
      this.db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id = ?').run(new Date(now).toISOString(), new Date(now + this.ttlMs()).toISOString(), row.id);
    }
    return { id: row.id, user: row.user, method: row.method };
  }

  deleteSession(id: string) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteAllSessions(except?: string) {
    this.db.prepare('DELETE FROM sessions WHERE id <> ?').run(except ?? '');
  }

  listSessions(current?: string): SessionInfo[] {
    return (this.db.prepare('SELECT * FROM sessions ORDER BY last_seen DESC').all() as any[]).map((r) => ({
      id: r.id,
      user: r.user,
      method: r.method,
      createdAt: r.created_at,
      lastSeen: r.last_seen,
      expiresAt: r.expires_at,
      ip: r.ip,
      userAgent: r.user_agent,
      current: r.id === current,
    }));
  }

  // ----------------------------------------------------------------- brute force

  loginBlocked(ip: string): number {
    const f = this.failures.get(ip);
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }

  loginFailed(ip: string) {
    const f = this.failures.get(ip) ?? { n: 0, until: 0 };
    f.n++;
    if (f.n >= 10) {
      f.until = Date.now() + 15 * 60_000;
      f.n = 0;
    }
    this.failures.set(ip, f);
  }

  loginOk(ip: string) {
    this.failures.delete(ip);
  }

  // ------------------------------------------------------------------- requests

  /** Cloudflare Access JWT from the header (set by Access) or its CF_Authorization cookie. */
  async cfIdentity(req: FastifyRequest): Promise<{ email: string } | { error: string } | null> {
    if (!this.cf) return null;
    const token = String(req.headers['cf-access-jwt-assertion'] ?? '') || parseCookies(req.headers.cookie)['CF_Authorization'] || '';
    if (!token) return { error: 'no Cloudflare Access token' };
    const cached = (req as any)._cf as { email: string } | { error: string } | undefined;
    if (cached) return cached;
    const r = await this.cf.verify(token);
    (req as any)._cf = r;
    return r;
  }

  /** CF_ACCESS_ENFORCE: proxied requests must carry a valid Access JWT (local ones are exempt). */
  async cfGate(req: FastifyRequest): Promise<string | null> {
    if (!this.cf || !this.cfg.cf!.enforce || isLocalRequest(req as any)) return null;
    const id = await this.cfIdentity(req);
    return id && 'email' in id ? null : `Cloudflare Access: ${id && 'error' in id ? id.error : 'required'}`;
  }

  /** Admin principal from bearer header, session cookie or (when configured) a verified Access JWT. */
  async admin(req: FastifyRequest): Promise<Principal> {
    if (await this.cfGate(req)) return null;
    const bearer = headerToken(req);
    if (bearer) return safeEq(bearer, this.cfg.adminToken) ? { role: 'admin', via: 'bearer', user: 'admin' } : null;
    const s = this.session(req);
    if (s) return { role: 'admin', via: 'session', user: s.user, sessionId: s.id };
    return null;
  }

  runner(req: FastifyRequest): boolean {
    if (!this.cfg.remoteRunner && !isLocalRequest(req as any)) return false;
    return this.runnerTokenOk(headerToken(req));
  }

  /** Cookie-authenticated state changes need the custom header (cross-site forms/fetch cannot send it). */
  csrfOk(req: FastifyRequest) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    return req.headers['x-agent-hub-csrf'] === '1';
  }

  /** Browser sockets: the Origin must be this site (or an explicitly allowed one). */
  originOk(req: FastifyRequest) {
    const origin = String(req.headers.origin ?? '').replace(/\/$/, '');
    if (!origin) return false;
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
    const allowed = new Set([...this.cfg.allowedOrigins, this.cfg.publicUrl.replace(/\/$/, '')].filter(Boolean));
    try {
      const o = new URL(origin);
      if (o.host === host) return true;
    } catch {
      return false;
    }
    return allowed.has(origin);
  }
}
