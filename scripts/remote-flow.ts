// Secure remote access: roles, browser sessions, CSRF, WebSocket auth, reverse proxy / tunnel behaviour,
// Cloudflare Access JWT verification, runner-only media streaming, heartbeat & reconnection, supervisor.
//   npx tsx scripts/remote-flow.ts
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9300 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'remote-admin-' + Math.random().toString(36).slice(2);
const RUNNER = 'remote-runner-' + Math.random().toString(36).slice(2);
const TEAM = 'agenthub-test.cloudflareaccess.com';
const AUD = 'aud-' + Math.random().toString(36).slice(2);
const OWNER = 'owner@example.com';
const PUBLIC_HOST = 'hub.public.test';
const dir = mkdtempSync(join(tmpdir(), 'hub-remote-'));
process.env.RUNNER_HEARTBEAT_MS = '1000';

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(200);
  }
  throw new Error('timeout waiting for ' + what);
}

// ------------------------------------------------------------ Cloudflare Access mock (JWKS + signer)
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: rogueKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-kid-1';
const jwks = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ keys: [{ ...(publicKey.export({ format: 'jwk' }) as object), kid: KID, alg: 'RS256', use: 'sig' }] }));
});
await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
const JWKS_URL = `http://127.0.0.1:${(jwks.address() as any).port}/cdn-cgi/access/certs`;
const jwt = (claims: Record<string, unknown> = {}, key: KeyObject = privateKey, kid = KID) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid, typ: 'JWT' });
  const body = b64({ iss: `https://${TEAM}`, aud: [AUD], email: OWNER, iat: now, nbf: now - 5, exp: now + 3600, sub: 'u1', ...claims });
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
};

// ------------------------------------------------------------ reverse proxy (cloudflared-like)
// Adds X-Forwarded-For / -Proto https / -Host and Cf-Connecting-Ip, keeps Host = public hostname, pipes
// WebSocket upgrades and streams bodies both ways (no buffering).
let proxy: Server;
const PROXY_PORT = 9400 + Math.floor(Math.random() * 100);
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const fwdHeaders = (h: Record<string, any>) => ({ ...h, host: PUBLIC_HOST, 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': PUBLIC_HOST, 'cf-connecting-ip': '203.0.113.7' });
proxy = createServer((req, res) => {
  const up = httpRequest({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers: fwdHeaders(req.headers) }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', () => res.destroy());
  req.pipe(up);
  res.on('close', () => up.destroy());
});
proxy.on('upgrade', (req, socket, head) => {
  const up = connect(PORT, '127.0.0.1', () => {
    const h = fwdHeaders(req.headers);
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
await new Promise<void>((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));

// ------------------------------------------------------------ hub & runner
let hub: ChildProcess;
const startHub = async () => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: {
      ...process.env,
      HUB_PORT: String(PORT),
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_RUNNER_TOKEN: RUNNER,
      HUB_DB_PATH: join(dir, 'hub.db'),
      HUB_ARTIFACT_MAX_MB: '1',
      CF_ACCESS_TEAM_DOMAIN: TEAM,
      CF_ACCESS_AUD: AUD,
      CF_ACCESS_CERTS_URL: JWKS_URL,
      CF_ACCESS_ALLOWED_EMAILS: OWNER,
      CF_ACCESS_ENFORCE: '1',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
};
const req = async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown; raw?: BodyInit } = {}) => {
  const r = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    redirect: 'manual',
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, headers: r.headers, json, text };
};
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const admin = (path: string, method = 'GET', body?: unknown) => req(BASE + path, { method, headers: bearer(ADMIN), body });
/** Try a WebSocket: 'open' (got hello) or 'rejected'. */
const wsTry = (url: string, headers: Record<string, string> = {}) =>
  new Promise<'open' | 'rejected'>((res) => {
    const ws = new (WebSocket as any)(url, { headers }) as WebSocket;
    const t = setTimeout(() => (ws.close(), res('rejected')), 5000);
    ws.onmessage = (e) => {
      if (JSON.parse(String(e.data)).type === 'hello') {
        clearTimeout(t);
        ws.close();
        res('open');
      }
    };
    ws.onerror = () => (clearTimeout(t), res('rejected'));
    ws.onclose = () => (clearTimeout(t), res('rejected'));
  });
const cookieOf = (h: Headers) => (h.get('set-cookie') ?? '').split(';')[0];

let runner = new Runner({ hubUrl: BASE, token: RUNNER, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
let sup: ChildProcess | null = null;
let chrome: ChildProcess | null = null;
try {
  await startHub();
  await runner.start();
  await until(async () => (await admin('/api/settings')).json.runner.online, 'runner online (runner token)');

  // ================================================================ roles
  console.log('\n  roles (admin / runner / agent)');
  const { json: created } = await admin('/api/projects', 'POST', { name: 'Remote', kind: 'production', goal: '[noop] remote' });
  const P = created.project.id;
  await until(async () => (await admin(`/api/projects/${P}`)).json.project.repoPath, 'workdir via runner-scoped API');
  const wd = (await admin(`/api/projects/${P}`)).json.project.repoPath;
  const agentsRes = await req(`${BASE}/api/runner/projects/${P}/agents`, { headers: bearer(RUNNER) });
  const EXE = agentsRes.json.find((a: any) => a.role === 'executor').token;
  assert((await req(`${BASE}/api/projects`)).status === 401, 'admin API without credentials → 401');
  assert((await admin('/api/projects')).status === 200, 'admin bearer header → 200');
  assert((await req(`${BASE}/api/projects?token=${ADMIN}`)).status === 401, 'admin token in the URL → refused');
  assert((await req(`${BASE}/api/projects`, { headers: bearer(RUNNER) })).status === 401, 'runner token cannot use the admin API');
  assert((await req(`${BASE}/api/projects`, { headers: bearer(EXE) })).status === 401, 'agent token cannot use the admin API');
  assert((await req(`${BASE}/api/runner/settings`, { headers: bearer(RUNNER) })).status === 200 && agentsRes.status === 200, 'runner token → runner endpoints');
  assert((await req(`${BASE}/api/runner/settings`, { headers: bearer(ADMIN) })).status === 401, 'admin token cannot act as the runner (separate HUB_RUNNER_TOKEN)');
  assert((await req(`${BASE}/api/runner/settings`, { headers: bearer(EXE) })).status === 401, 'agent token cannot act as the runner');
  const mcpList = await req(`${BASE}/mcp`, { method: 'POST', headers: { ...bearer(EXE), accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert(mcpList.status === 200 && mcpList.text.includes('submit_for_review'), 'agent token → MCP (locally)');
  assert((await req(`${BASE}/mcp`, { method: 'POST', headers: { ...bearer(ADMIN), accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })).status === 401, 'admin token is not an agent token');
  const WS = BASE.replace('http', 'ws');
  assert((await wsTry(`${WS}/ws?role=runner`, bearer(RUNNER))) === 'open', 'runner socket with the runner token (Authorization header)');
  assert((await wsTry(`${WS}/ws?role=runner`, bearer(ADMIN))) === 'rejected', 'runner socket refuses the admin token');
  assert((await wsTry(`${WS}/ws?role=runner&token=${RUNNER}`)) === 'rejected', 'runner socket refuses a token in the URL');
  assert((await wsTry(`${WS}/ws?token=${ADMIN}`)) === 'rejected' && (await wsTry(`${WS}/ws`)) === 'rejected', 'UI socket: no URL tokens, no anonymous access');
  assert((await wsTry(`${WS}/ws`, bearer(ADMIN))) === 'open', 'UI socket with the admin bearer header (scripts)');

  // ================================================================ browser sessions
  console.log('\n  browser sessions (local)');
  assert((await req(`${BASE}/auth/login`, { method: 'POST', body: { token: 'wrong' } })).status === 401, 'wrong token → 401');
  const login = await req(`${BASE}/auth/login`, { method: 'POST', body: { token: ADMIN } });
  const setCookie = login.headers.get('set-cookie') ?? '';
  const cookie = cookieOf(login.headers);
  assert(login.status === 200 && /^agent_hub=/.test(setCookie) && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie) && !/Secure/.test(setCookie), 'login → HttpOnly SameSite=Strict session cookie (not Secure over plain local HTTP)');
  assert(!setCookie.includes(ADMIN) && !login.text.includes(ADMIN), 'the admin token is not echoed into the cookie or the response');
  assert((await req(`${BASE}/api/projects`, { headers: { cookie } })).status === 200, 'session cookie → admin API');
  assert((await req(`${BASE}/api/projects`, { method: 'POST', headers: { cookie }, body: { name: 'x' } })).status === 403, 'cookie + state change without the CSRF header → 403');
  const viaCookie = await req(`${BASE}/api/projects`, { method: 'POST', headers: { cookie, 'x-agent-hub-csrf': '1' }, body: { name: 'Cookie project', kind: 'production' } });
  assert(viaCookie.status === 200, 'cookie + CSRF header → allowed');
  assert((await req(`${BASE}/auth/session`, { headers: { cookie } })).json.authenticated === true, '/auth/session reports the session');
  assert((await wsTry(`${WS}/ws`, { cookie, origin: BASE })) === 'open', 'browser socket: session cookie + same-site Origin');
  assert((await wsTry(`${WS}/ws`, { cookie, origin: 'https://evil.example' })) === 'rejected' && (await wsTry(`${WS}/ws`, { cookie })) === 'rejected', 'cross-site WebSocket (foreign / missing Origin) refused');
  const login2 = cookieOf((await req(`${BASE}/auth/login`, { method: 'POST', body: { token: ADMIN } })).headers);
  const sessions = (await req(`${BASE}/api/auth/sessions`, { headers: { cookie } })).json;
  assert(sessions.length === 2 && sessions.filter((s: any) => s.current).length === 1, 'sessions listed (current marked)');
  await req(`${BASE}/api/auth/sessions/revoke-others`, { method: 'POST', headers: { cookie, 'x-agent-hub-csrf': '1' } });
  assert((await req(`${BASE}/api/projects`, { headers: { cookie: login2 } })).status === 401 && (await req(`${BASE}/api/projects`, { headers: { cookie } })).status === 200, 'revoke other sessions');
  const out = await req(`${BASE}/auth/logout`, { method: 'POST', headers: { cookie, 'x-agent-hub-csrf': '1' } });
  assert(/Max-Age=0/.test(out.headers.get('set-cookie') ?? '') && (await req(`${BASE}/api/projects`, { headers: { cookie } })).status === 401, 'logout clears the cookie and invalidates the session on the hub');

  // ================================================================ files
  // Small file (on the hub) and a big one (> HUB_ARTIFACT_MAX_MB=1 → stays on the runner, streamed).
  const small = Buffer.from('маленький файл '.repeat(200));
  const BIG = 3 * 1024 * 1024 + 123;
  const big = Buffer.alloc(BIG);
  for (let i = 0; i < BIG; i++) big[i] = (i * 31 + (i >> 8)) & 0xff;
  mkdirSync(join(wd, 'media'), { recursive: true });
  writeFileSync(join(wd, 'media', 'small.txt'), small);
  writeFileSync(join(wd, 'media', 'big.mp4'), big);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await req(`${BASE}/mcp`, { method: 'POST', headers: { ...bearer(EXE), accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } } });
    return r.json.result.content[0].text as string;
  };
  await tool('register_artifact', { path: 'media/small.txt', type: 'TEXT' });
  await tool('register_artifact', { path: 'media/big.mp4', type: 'VIDEO' });
  const arts = (await admin(`/api/projects/${P}`)).json.artifacts;
  const smallArt = arts.find((a: any) => a.path === 'media/small.txt');
  const bigArt = arts.find((a: any) => a.path === 'media/big.mp4');
  assert(smallArt.versions[0].storedOnHub && !bigArt.versions[0].storedOnHub, 'setup: small file on the hub, big file kept on the runner only');

  // ================================================================ reverse proxy + Cloudflare Access
  console.log('\n  through a reverse proxy / tunnel (Cloudflare Access enforced)');
  const J = jwt();
  const cf = { 'cf-access-jwt-assertion': J };
  assert((await req(`${PROXY}/api/health`)).status === 200, 'public health check');
  const noJwt = await req(`${PROXY}/auth/session`);
  assert(noJwt.json.authenticated === false && /Cloudflare Access/.test(noJwt.json.error), 'without an Access token: not authenticated');
  assert((await req(`${PROXY}/api/projects`, { headers: bearer(ADMIN) })).status === 401, 'Access enforced: even the admin token is refused through the tunnel without a valid Access JWT');
  const bad: [string, string][] = [
    [jwt({}, rogueKey), 'signature by another key'],
    [jwt({ exp: Math.floor(Date.now() / 1000) - 120 }), 'expired'],
    [jwt({ aud: ['other-app'] }), 'wrong audience'],
    [jwt({ iss: 'https://evil.cloudflareaccess.com' }), 'wrong issuer'],
    [jwt({ email: 'stranger@example.com' }), 'identity not in CF_ACCESS_ALLOWED_EMAILS'],
    [jwt({}, privateKey, 'unknown-kid'), 'unknown key id'],
    [J.slice(0, -4) + 'AAAA', 'tampered token'],
  ];
  for (const [t, why] of bad) assert((await req(`${PROXY}/auth/session`, { headers: { 'cf-access-jwt-assertion': t } })).json.authenticated === false, `Access JWT rejected: ${why}`);
  assert((await req(`${PROXY}/auth/session`, { headers: { 'cf-access-authenticated-user-email': OWNER } })).json.authenticated === false, 'identity headers alone are not trusted');
  const sso = await req(`${PROXY}/auth/session`, { headers: cf });
  const ssoCookieHdr = sso.headers.get('set-cookie') ?? '';
  const pc = cookieOf(sso.headers);
  assert(sso.json.authenticated && sso.json.method === 'cf-access' && sso.json.user === OWNER, 'valid Access JWT (signature, iss, aud, exp, email) → session (SSO)');
  assert(/^__Host-agent_hub=/.test(ssoCookieHdr) && /; Secure/.test(ssoCookieHdr) && /HttpOnly/.test(ssoCookieHdr), 'behind HTTPS (X-Forwarded-Proto): __Host- cookie with Secure');
  assert((await req(`${PROXY}/api/projects`, { headers: { cookie: pc, ...cf } })).status === 200, 'API through the tunnel: session + Access JWT');
  assert((await req(`${PROXY}/api/projects`, { headers: { cookie: `${pc}; CF_Authorization=${J}` } })).status === 200, 'Access JWT also accepted from the CF_Authorization cookie');
  assert((await req(`${PROXY}/api/projects`, { headers: { cookie: pc } })).status === 401, 'session alone is not enough through the tunnel when Access is enforced');
  const pLogin = await req(`${PROXY}/auth/login`, { method: 'POST', headers: cf, body: { token: ADMIN } });
  assert(pLogin.status === 200 && /^__Host-agent_hub=/.test(pLogin.headers.get('set-cookie') ?? ''), 'token login through the tunnel (with Access) works too');
  // WebSocket through the proxy.
  const PWS = PROXY.replace('http', 'ws');
  assert((await wsTry(`${PWS}/ws`, { cookie: pc, ...cf, origin: `https://${PUBLIC_HOST}` })) === 'open', 'WebSocket through the tunnel (Upgrade, cookie, Access, same-site Origin)');
  assert((await wsTry(`${PWS}/ws`, { cookie: pc, origin: `https://${PUBLIC_HOST}` })) === 'rejected', 'WebSocket through the tunnel without Access → refused');
  const live = await new Promise<boolean>((res) => {
    const ws = new (WebSocket as any)(`${PWS}/ws`, { headers: { cookie: pc, ...cf, origin: `https://${PUBLIC_HOST}` } }) as WebSocket;
    const t = setTimeout(() => res(false), 8000);
    ws.onmessage = (e) => {
      const ev = JSON.parse(String(e.data));
      if (ev.type === 'hello') void req(`${PROXY}/api/projects`, { method: 'POST', headers: { cookie: pc, ...cf, 'x-agent-hub-csrf': '1' }, body: { name: 'Live event', kind: 'production' } });
      if (ev.type === 'project.updated' && ev.project?.name === 'Live event') (clearTimeout(t), ws.close(), res(true));
    };
  });
  assert(live, 'live events arrive over the proxied WebSocket');
  // Internal surfaces are not reachable through the tunnel.
  assert((await req(`${PROXY}/mcp`, { method: 'POST', headers: { ...bearer(EXE), ...cf, accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })).status === 403, 'MCP is local-only (403 through the tunnel)');
  assert((await req(`${PROXY}/api/runner/settings`, { headers: { ...bearer(RUNNER), ...cf } })).status === 403, 'runner endpoints are local-only (403 through the tunnel)');
  assert((await wsTry(`${PWS}/ws?role=runner`, { ...bearer(RUNNER), ...cf })) === 'rejected', 'runner socket not reachable through the tunnel');
  // Upload through the tunnel (profile reference file).
  const prof = (await req(`${PROXY}/api/profiles`, { method: 'POST', headers: { cookie: pc, ...cf, 'x-agent-hub-csrf': '1' }, body: { name: 'Remote profile' } })).json;
  const upBody = Buffer.from('reference bytes '.repeat(1000));
  const up = await req(`${PROXY}/api/profiles/${prof.id}/files?name=ref.txt`, { method: 'POST', headers: { cookie: pc, ...cf, 'x-agent-hub-csrf': '1', 'content-type': 'application/octet-stream' }, raw: upBody });
  assert(up.status === 200 && up.json.size === upBody.length, 'binary upload through the tunnel');
  const upDl = await fetch(`${PROXY}/profile-files/${up.json.id}?download=1`, { headers: { cookie: pc, ...cf } });
  assert(upDl.status === 200 && Buffer.from(await upDl.arrayBuffer()).equals(upBody), 'download through the tunnel with the session (no token in the URL)');

  // Signed links & Range through the tunnel.
  const link = async (a: any) => (await req(`${PROXY}/api/artifacts/${a.id}/versions/1/link`, { headers: { cookie: pc, ...cf } })).json;
  const sl = await link(smallArt);
  let r = await fetch(PROXY + sl.url, { headers: { ...cf, range: 'bytes=10-109' } });
  assert(r.status === 206 && Buffer.from(await r.arrayBuffer()).equals(small.subarray(10, 110)), 'signed link + Range through the tunnel (hub-stored file)');
  assert((await fetch(PROXY + sl.url)).status === 401, 'signed link without Access through the enforced tunnel → refused');
  const bl = await link(bigArt);
  assert(bl.runnerOnly === true && bl.available === true, 'big version: available, streamed from the runner');
  r = await fetch(PROXY + bl.url, { headers: { ...cf, range: 'bytes=1000000-1065535' } });
  let b = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && r.headers.get('content-range') === `bytes 1000000-1065535/${BIG}` && b.equals(big.subarray(1_000_000, 1_065_536)), 'runner-only file: Range request streamed from the runner (seek)');
  r = await fetch(PROXY + bl.url, { headers: { ...cf, range: `bytes=${BIG - 777}-` } });
  b = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && b.equals(big.subarray(BIG - 777)), 'runner-only file: open-ended range (end of file)');
  const full = await fetch(`${PROXY}/artifacts/${bigArt.id}/versions/1/file?download=1`, { headers: { cookie: pc, ...cf } });
  const fullBuf = Buffer.from(await full.arrayBuffer());
  assert(full.status === 200 && /^attachment/.test(full.headers.get('content-disposition') ?? '') && createHash('sha256').update(fullBuf).digest('hex') === bigArt.versions[0].sha256, 'original downloadable in full (session), sha256 matches');
  const head = await fetch(PROXY + bl.url, { method: 'HEAD', headers: cf });
  assert(head.status === 200 && head.headers.get('content-length') === String(BIG) && head.headers.get('accept-ranges') === 'bytes', 'HEAD: size and range support');
  const ac = new AbortController();
  const aborted = await fetch(PROXY + bl.url, { headers: cf, signal: ac.signal });
  const rd = aborted.body!.getReader();
  await rd.read();
  ac.abort();
  await sleep(500);
  r = await fetch(PROXY + bl.url, { headers: { ...cf, range: 'bytes=0-9' } });
  assert(r.status === 206 && Buffer.from(await r.arrayBuffer()).equals(big.subarray(0, 10)), 'an aborted stream (seek / closed tab) does not break later requests');
  assert((await fetch(`${BASE}/artifacts/${bigArt.id}/versions/1/file`)).status === 401, 'runner-only file needs authorization like any other');

  // ================================================================ heartbeat & reconnection
  console.log('\n  runner status & reconnection');
  const rs = (await admin('/api/settings')).json.runner;
  const m = rs.metrics;
  assert(rs.online && rs.heartbeatAt && Date.now() - Date.parse(rs.heartbeatAt) < 10_000, 'online with a recent heartbeat');
  assert(m.cpu.cores > 0 && m.memory.totalMb > 0 && m.disk?.freeMb > 0 && Array.isArray(m.gpus) && m.session === 'interactive', 'metrics: CPU, RAM, disk, GPU list, Windows session type');
  assert(typeof m.tools.running === 'number' && typeof m.agents.queued === 'number' && m.connection.connectedAt, 'metrics: agents, tool queues, connection');
  hub.kill();
  await sleep(1500);
  await startHub();
  const rs2 = await until(async () => {
    const x = (await admin('/api/settings')).json.runner;
    return x.online && x.metrics?.connection?.reconnects >= 1 && x;
  }, 'runner reconnected', 30_000);
  assert(rs2.metrics.connection.lastError !== '', 'runner reconnects after a hub restart and reports the connection error');
  r = await fetch(BASE + (await req(`${BASE}/api/artifacts/${bigArt.id}/versions/1/link`, { headers: bearer(ADMIN) })).json.url, { headers: { range: 'bytes=5-14' } });
  assert(r.status === 206 && Buffer.from(await r.arrayBuffer()).equals(big.subarray(5, 15)), 'streaming works again after reconnection');
  runner.stop();
  await until(async () => !(await admin('/api/settings')).json.runner.online, 'runner offline', 15_000);
  r = await fetch(BASE + (await req(`${BASE}/api/artifacts/${bigArt.id}/versions/1/link`, { headers: bearer(ADMIN) })).json.url);
  assert(r.status === 503 && (await r.json()).error.includes('runner'), 'runner offline → clear 503 for runner-only files');
  runner = new Runner({ hubUrl: BASE, token: RUNNER, workspace: join(dir, 'ws'), log: () => {} });
  await runner.start();
  await until(async () => (await admin('/api/settings')).json.runner.online, 'runner back');

  // ================================================================ UI login (headless Chrome)
  console.log('\n  UI');
  const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const cport = 9700 + Math.floor(Math.random() * 200);
  chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'remote-chrome-'))}`, '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  const targets: any[] = await until(async () => {
    const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json();
    return t.some((x: any) => x.type === 'page') && t;
  }, 'chrome');
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((rr) => (ws.onopen = rr));
  let cid = 0;
  const pending = new Map<number, (v: any) => void>();
  const pageErrors: string[] = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) pending.get(msg.id)!(msg.result ?? msg.error), pending.delete(msg.id);
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  };
  const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((rr) => (pending.set(++cid, rr), ws.send(JSON.stringify({ id: cid, method, params }))));
  const js = async (expr: string) => {
    const x = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (x.exceptionDetails) throw new Error('page: ' + (x.exceptionDetails.exception?.description ?? x.exceptionDetails.text));
    return x.result?.value;
  };
  const waitJs = (expr: string, what: string) => until(() => js(`return ${expr}`), what, 20_000);
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: BASE });
  await waitJs(`!!document.querySelector('.login input[type=password]')`, 'login form');
  await js(`const i = document.querySelector('.login input[type=password]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(ADMIN)}); i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.login form').requestSubmit();`);
  await waitJs(`!!document.querySelector('aside') && !document.querySelector('.login')`, 'app after login');
  const stored = await js(`return { ls: JSON.stringify(localStorage), cookie: document.cookie }`);
  assert(!stored.ls.includes(ADMIN) && !stored.cookie.includes('agent_hub'), 'after login the token is not stored in the browser; the session cookie is HttpOnly (invisible to scripts)');
  await js(`location.hash = '#settings'; location.reload();`);
  await waitJs(`(document.querySelector('.workstation')?.innerText ?? '').includes('Online')`, 'workstation card');
  const card = await js(`return document.querySelector('.workstation').innerText + ' | ' + document.querySelector('.sessions').innerText`);
  assert(card.includes('Heartbeat') && card.includes('CPU') && card.includes('RAM') && card.includes('Диск') && card.includes('текущая'), 'Settings: workstation status and sessions');
  if (process.env.REMOTE_SHOTS) writeFileSync(join(process.env.REMOTE_SHOTS, 'settings.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await js(`[...document.querySelectorAll('aside button')].find((b) => b.textContent.trim() === 'Выйти').click()`);
  await waitJs(`!!document.querySelector('.login input[type=password]')`, 'logged out');
  assert((await js(`return (await fetch('/api/projects')).status`)) === 401, 'logout from the UI ends the session on the hub');
  assert(pageErrors.length === 0, 'no JavaScript errors');
  ws.close();

  // ================================================================ brute force
  console.log('\n  login rate limit');
  let last = 0;
  for (let i = 0; i < 11; i++) last = (await req(`${BASE}/auth/login`, { method: 'POST', body: { token: 'nope' + i } })).status;
  assert(last === 429 && (await req(`${BASE}/auth/login`, { method: 'POST', body: { token: ADMIN } })).status === 429, 'repeated failures → 429 for 15 min (even with the right token)');

  // ================================================================ supervisor
  console.log('\n  supervisor (Windows autostart)');
  const SDIR = join(dir, 'sup');
  const SPORT = PORT + 500;
  const supEnv = { ...process.env, SUPERVISOR_DIR: SDIR, HUB_PORT: String(SPORT), HUB_DB_PATH: join(SDIR, 'hub.db'), HUB_ADMIN_TOKEN: ADMIN, SUPERVISOR_HEALTH_MS: '1000', SUPERVISOR_HEALTH_GRACE_MS: '30000', LOG_LEVEL: 'warn' };
  sup = spawn(process.execPath, ['scripts/supervisor.mjs', 'run', '--only', 'hub'], { env: supEnv, stdio: 'ignore' });
  const status = () => JSON.parse(readFileSync(join(SDIR, 'supervisor.json'), 'utf8'));
  await until(() => fetch(`http://127.0.0.1:${SPORT}/api/health`).then((x) => x.ok), 'supervised hub up');
  const pid1 = status().components.hub.pid;
  const second = spawn(process.execPath, ['scripts/supervisor.mjs', 'run', '--only', 'hub'], { env: supEnv, stdio: 'ignore' });
  const secondCode = await new Promise((rr) => second.on('exit', rr));
  assert(secondCode === 3, 'a second supervisor instance refuses to start');
  execFileSync('taskkill', ['/PID', String(pid1), '/T', '/F'], { stdio: 'ignore' });
  await until(async () => status().components.hub.restarts >= 1 && status().components.hub.pid !== pid1 && (await fetch(`http://127.0.0.1:${SPORT}/api/health`).then((x) => x.ok)), 'hub restarted', 30_000);
  assert(true, 'crashed hub restarted automatically and healthy again');
  const st = execFileSync(process.execPath, ['scripts/supervisor.mjs', 'status'], { env: supEnv }).toString();
  assert(/supervisor: running/.test(st) && /hub\s+running/.test(st) && /hub health .*: ok/.test(st), 'status command: components and health');
  const pid2 = status().components.hub.pid;
  execFileSync(process.execPath, ['scripts/supervisor.mjs', 'stop'], { env: supEnv });
  const supExit = await new Promise((rr) => (sup!.exitCode !== null ? rr(sup!.exitCode) : sup!.on('exit', rr)));
  const after = status();
  let pidAlive = true;
  try {
    process.kill(pid2, 0);
  } catch {
    pidAlive = false;
  }
  assert(supExit === 0 && after.state === 'stopped' && !pidAlive && after.components.hub.lastExit.code === 0, 'graceful stop: hub shut down cleanly (exit 0), supervisor exited');
  const hubLog = readFileSync(join(SDIR, 'logs', 'supervisor.log'), 'utf8');
  assert(existsSync(join(SDIR, 'logs', 'hub.log')) && /exited/.test(hubLog) && /restart in/.test(hubLog) && /stopped/.test(hubLog), 'logs written (component output, restarts, stop)');
  const dry = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/windows/install-autostart.ps1', '-DryRun', '-WithTunnel']).toString();
  assert(/at log on/.test(dry) && /WindowStyle Hidden/.test(dry) && /supervisor\.mjs run --only hub,runner,tunnel/.test(dry) && /DryRun: nothing registered/.test(dry), 'autostart installer (dry run): hidden task at log on under the user (CLI logins available)');

  console.log('\nREMOTE FLOW OK');
} catch (e) {
  console.error('\nREMOTE FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  chrome?.kill();
  sup?.kill();
  hub?.kill();
  proxy.close();
  jwks.close();
  setTimeout(() => process.exit(), 500);
}
