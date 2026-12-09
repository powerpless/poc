// Artifact Viewer: formats, versions & diff, HTTP Range, access control, sanitization / isolation,
// opening from the UI and deciding approvals from the viewer. Mock agents (no LLM) + headless Chrome.
//   npx tsx scripts/viewer-flow.ts
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';
import { diffLines, jsonTokens, viewKind } from '../apps/web/src/viewer-utils.ts';

const PORT = 9600 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'viewer-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-viewer-'));
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';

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
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + what);
}
const call = async (method: string, path: string, body?: unknown, token = tokenFor(path)) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const r = await call(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
let rpc = 0;
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j: any = await r.json();
  if (j.error) throw new Error(j.error.message);
  if (j.result.isError) throw new Error(`${name}: ${j.result.content[0].text}`);
  return j.result.content[0].text as string;
};
const state = (pid: string) => api('GET', `/api/projects/${pid}`);
const newProject = async (name: string, extra: Record<string, unknown> = {}) => {
  const { project } = await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'review', goal: '[noop] viewer test', ...extra });
  await until(async () => (await state(project.id)).project.repoPath, 'workdir');
  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  return {
    id: project.id as string,
    wd: (await state(project.id)).project.repoPath as string,
    arch: agents.find((a: any) => a.role === 'architect').token as string,
    exe: agents.find((a: any) => a.role === 'executor').token as string,
  };
};

// ------------------------------------------------------------- fixtures
const MD = `# Заголовок брифа
**жирный** текст и \`код\`.

<script>window.__pwned = 1</script>
<img src="https://example.com/track.png" alt="remote">
<img src="x" onerror="window.__pwned = 2">

[опасная](javascript:window.__pwned=3) и [обычная](https://example.com/page)

<iframe src="https://example.com"></iframe>
<div style="position:fixed;inset:0;background:red" onclick="window.__pwned=5">стиль</div>
<form action="https://evil.example"><input name="x"></form>

| a | b |
|---|---|
| 1 | 2 |
`;
const HTML = `<!doctype html><html><head><title>doc</title></head><body><h1 id="t">HTML preview</h1>
<script>try { parent.document.title = 'PWNED'; } catch (e) {} try { window.top.__pwned = 4; } catch (e) {} try { localStorage.setItem('x', 1); } catch (e) {}
document.getElementById('t').textContent = 'SCRIPT RAN';</script></body></html>`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" onload="window.top.__pwned=6"><script>window.top.__pwned=7</script><rect width="120" height="80" fill="#4f46e5"/></svg>`;
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 44>>stream
BT /F1 18 Tf 20 100 Td (Agent Hub PDF) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;
const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'pipe' });

let hub: ChildProcess;
let chrome: ChildProcess | null = null;
const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
try {
  // ================================================================ unit
  console.log('\n  viewer helpers');
  const kinds: [string, string, string][] = [
    ['text/markdown', 'a.md', 'markdown'],
    ['text/plain', 'a.txt', 'text'],
    ['application/json', 'a.json', 'json'],
    ['image/png', 'a.png', 'image'],
    ['image/jpeg', 'a.jpg', 'image'],
    ['image/webp', 'a.webp', 'image'],
    ['image/svg+xml', 'a.svg', 'svg'],
    ['audio/mpeg', 'a.mp3', 'audio'],
    ['audio/wav', 'a.wav', 'audio'],
    ['audio/ogg', 'a.ogg', 'audio'],
    ['video/mp4', 'a.mp4', 'video'],
    ['video/webm', 'a.webm', 'video'],
    ['application/pdf', 'a.pdf', 'pdf'],
    ['text/html', 'a.html', 'html'],
    ['application/zip', 'a.zip', 'none'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a.docx', 'none'],
  ];
  assert(kinds.every(([m, p, k]) => viewKind(m, p) === k), 'every required format maps to its viewer; unsupported → download');
  const j = jsonTokens('{"a":1,"b":[true,null,"x"]}');
  assert(!j.error && j.tokens.some((t) => t.t === 'key' && t.v === '"a"') && j.tokens.some((t) => t.t === 'bool') && j.tokens.map((t) => t.v).join('').includes('\n  "b"'), 'JSON is pretty-printed and tokenized');
  assert(jsonTokens('{bad').error !== null, 'invalid JSON reported, shown raw');
  const oldT = 'a\nb\nc\nd\ne';
  const newT = 'a\nB\nc\nd\ne\nf';
  const ops = diffLines(oldT, newT);
  const rebuilt = (keep: string) => ops.filter((o) => o.type === 'eq' || o.type === keep).map((o) => o.text).join('\n');
  assert(rebuilt('del') === oldT && rebuilt('add') === newT, 'diff reconstructs both versions');
  assert(ops.filter((o) => o.type === 'add').map((o) => o.text).join() === 'B,f' && ops.filter((o) => o.type === 'del').map((o) => o.text).join() === 'b', 'diff marks exactly the changed lines');

  // ================================================================ setup
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const P = await newProject('Viewer');
  const put = (rel: string, data: string | Buffer) => {
    const f = join(P.wd, ...rel.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, data);
  };
  const media = join(P.wd, 'media');
  mkdirSync(media, { recursive: true });
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=1', '-frames:v', '1', join(media, 'image.png')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=1', '-frames:v', '1', join(media, 'image.jpg')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=1', '-frames:v', '1', join(media, 'image.webp')]);
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', join(media, 'tone.mp3')]);
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', join(media, 'tone.wav')]);
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libvorbis', join(media, 'tone.ogg')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=180x320:rate=10', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(media, 'vertical.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-t', '3', '-c:v', 'libvpx', '-b:v', '200k', join(media, 'horizontal.webm')]);
  const BIG = 64 * 1024 * 1024;
  const big = Buffer.alloc(BIG);
  for (let i = 0; i < BIG; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
  put('media/big.mp4', big);
  put('docs/brief.md', MD);
  put('docs/notes.txt', 'строка 1\nстрока 2\nстрока 3\n');
  put('data/meta.json', '{"title":"Ролик","tags":["кофе","утро"],"duration":15,"draft":false,"cover":null}');
  put('docs/page.html', HTML);
  put('media/logo.svg', SVG);
  put('docs/doc.pdf', PDF);
  put('docs/archive.zip', Buffer.from('PK\x03\x04 not really a zip'));

  const files: [string, string][] = [
    ['media/image.png', 'IMAGE'],
    ['media/image.jpg', 'IMAGE'],
    ['media/image.webp', 'IMAGE'],
    ['media/logo.svg', 'IMAGE'],
    ['media/tone.mp3', 'AUDIO'],
    ['media/tone.wav', 'AUDIO'],
    ['media/tone.ogg', 'AUDIO'],
    ['media/vertical.mp4', 'VIDEO'],
    ['media/horizontal.webm', 'VIDEO'],
    ['media/big.mp4', 'VIDEO'],
    ['docs/notes.txt', 'TEXT'],
    ['data/meta.json', 'METADATA'],
    ['docs/page.html', 'DOCUMENT'],
    ['docs/doc.pdf', 'DOCUMENT'],
    ['docs/archive.zip', 'OTHER'],
  ];
  // The brief goes through a task → review → acceptance approval (existing approvals).
  const created = await tool(P.arch, 'create_task', { title: 'Бриф', description: 'Напиши бриф' });
  const taskId = created.match(/t_\w+/)![0];
  await tool(P.exe, 'claim_task', { taskId });
  await tool(P.exe, 'register_artifact', { path: 'docs/brief.md', type: 'DOCUMENT', name: 'brief.md', taskId });
  for (const [path, type] of files) await tool(P.exe, 'register_artifact', { path, type, name: path.split('/').pop() });
  put('docs/notes.txt', 'строка 1\nстрока 2 — изменена\nстрока 3\nстрока 4\n');
  await tool(P.exe, 'create_artifact_version', { artifactId: (await state(P.id)).artifacts.find((a: any) => a.path === 'docs/notes.txt').id, note: 'правка' });
  await tool(P.exe, 'submit_for_review', { taskId, summary: 'Бриф готов', files: ['docs/brief.md'] });
  await tool(P.arch, 'review_task', {
    taskId,
    decision: 'APPROVED',
    assessment: 'Хороший бриф',
    score: 8,
    comments: [{ text: 'Уточнить хронометраж', artifactId: (await state(P.id)).artifacts.find((a: any) => a.path === 'docs/brief.md').id, version: 1 }],
  });
  let S = await state(P.id);
  const art = (path: string) => S.artifacts.find((a: any) => a.path === path);
  const pendingMerge = S.approvals.find((a: any) => a.kind === 'merge' && a.status === 'pending');
  assert(pendingMerge && pendingMerge.artifactVersions[0].artifactId === art('docs/brief.md').id, 'setup: result acceptance pending for brief.md v1');

  // ================================================================ formats over HTTP
  console.log('\n  formats & isolation headers');
  const link = async (id: string, v: number) => (await api('GET', `/api/artifacts/${id}/versions/${v}/link`)).url as string;
  const get = (url: string, headers: Record<string, string> = {}) => fetch(BASE + url, { headers });
  const expect: Record<string, string> = {
    'docs/brief.md': 'text/markdown; charset=utf-8',
    'docs/notes.txt': 'text/plain; charset=utf-8',
    'data/meta.json': 'application/json; charset=utf-8',
    'media/image.png': 'image/png',
    'media/image.jpg': 'image/jpeg',
    'media/image.webp': 'image/webp',
    'media/logo.svg': 'image/svg+xml; charset=utf-8',
    'media/tone.mp3': 'audio/mpeg',
    'media/tone.wav': 'audio/wav',
    'media/tone.ogg': 'audio/ogg',
    'media/vertical.mp4': 'video/mp4',
    'media/horizontal.webm': 'video/webm',
    'docs/doc.pdf': 'application/pdf',
    'docs/page.html': 'text/html; charset=utf-8',
  };
  for (const [path, ct] of Object.entries(expect)) {
    const r = await get(await link(art(path).id, 1));
    const ok = r.status === 200 && r.headers.get('content-type') === ct && r.headers.get('x-content-type-options') === 'nosniff' && r.headers.get('accept-ranges') === 'bytes';
    await r.arrayBuffer();
    assert(ok, `${path}: served inline as ${ct}`);
  }
  const csp = async (path: string, extra = '') => (await get((await link(art(path).id, 1)) + extra)).headers.get('content-security-policy') ?? '';
  const htmlCsp = await csp('docs/page.html');
  assert(/^sandbox;/.test(htmlCsp) && htmlCsp.includes("script-src 'none'") && htmlCsp.includes("default-src 'none'"), 'HTML: opaque sandbox origin, scripts blocked, no network');
  const htmlCspScripts = await csp('docs/page.html', '&scripts=1');
  assert(htmlCspScripts.startsWith('sandbox allow-scripts;') && !htmlCspScripts.includes('allow-same-origin') && htmlCspScripts.includes("default-src 'none'"), 'HTML with scripts: still sandboxed (no same-origin, no network)');
  assert((await csp('media/logo.svg')).startsWith('sandbox;'), 'SVG: served in a sandbox');
  assert((await csp('docs/brief.md')).startsWith('sandbox;'), 'other files: sandboxed too (opening the URL directly runs nothing)');
  const zip = await get(await link(art('docs/archive.zip').id, 1));
  assert(zip.headers.get('content-type') === 'application/zip' && (await zip.arrayBuffer()).byteLength > 0, 'unsupported format: still downloadable');
  const dl = await get((await link(art('docs/archive.zip').id, 1)) + '&download=1');
  assert(/^attachment;/.test(dl.headers.get('content-disposition') ?? '') && dl.headers.get('content-type') === 'application/zip', 'download=1 forces a download (original MIME kept)');
  await dl.arrayBuffer();

  // ================================================================ versions
  console.log('\n  versions');
  const notes = art('docs/notes.txt');
  assert(notes.latestVersion === 2, 'notes.txt has 2 versions');
  const n1 = await (await get(await link(notes.id, 1))).text();
  const n2 = await (await get(await link(notes.id, 2))).text();
  assert(n1.includes('строка 2\n') && n2.includes('изменена') && n2.includes('строка 4'), 'each version link returns that exact version');
  const d = diffLines(n1, n2);
  assert(d.filter((o) => o.type === 'add').length === 2 && d.filter((o) => o.type === 'del').length === 1, 'diff v1→v2: 1 line changed, 1 added');
  const l1 = await link(notes.id, 1);
  const forged = l1.replace('/versions/1/', '/versions/2/');
  assert((await get(forged)).status === 401, 'a link signed for v1 cannot fetch v2');

  // ================================================================ range
  console.log('\n  HTTP Range');
  const bigArt = art('media/big.mp4');
  const bigUrl = await link(bigArt.id, 1);
  let r = await get(bigUrl, { range: 'bytes=0-99' });
  let body = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && r.headers.get('content-range') === `bytes 0-99/${BIG}` && r.headers.get('content-length') === '100' && body.equals(big.subarray(0, 100)), 'bytes=0-99 → 206 with the first 100 bytes');
  const t0 = Date.now();
  r = await get(bigUrl, { range: 'bytes=40000000-40065535' });
  body = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && body.equals(big.subarray(40_000_000, 40_065_536)) && Date.now() - t0 < 2000, 'a slice from the middle of a 64 MB file (seek) is served directly');
  r = await get(bigUrl, { range: `bytes=${BIG - 10}-` });
  body = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && body.length === 10 && r.headers.get('content-range') === `bytes ${BIG - 10}-${BIG - 1}/${BIG}`, 'open-ended range');
  r = await get(bigUrl, { range: 'bytes=-500' });
  body = Buffer.from(await r.arrayBuffer());
  assert(r.status === 206 && body.equals(big.subarray(BIG - 500)), 'suffix range (last 500 bytes)');
  r = await get(bigUrl, { range: `bytes=${BIG}-` });
  assert(r.status === 416 && r.headers.get('content-range') === `bytes */${BIG}`, 'unsatisfiable range → 416');
  await r.arrayBuffer();
  r = await fetch(BASE + bigUrl, { method: 'HEAD' });
  assert(r.status === 200 && r.headers.get('accept-ranges') === 'bytes' && r.headers.get('content-length') === String(BIG), 'HEAD: size and range support without a body');
  const rss = () => Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${hub.pid}).WorkingSet64`]).toString().trim());
  const before = rss();
  await Promise.all([0, 1, 2].map(async () => (await get(bigUrl)).arrayBuffer().then((b) => b.byteLength)));
  const grew = rss() - before;
  assert(grew < 120 * 1024 * 1024, `3 parallel full downloads of 64 MB are streamed (hub memory +${Math.round(grew / 1024 / 1024)} MB)`);

  // ================================================================ access
  console.log('\n  access control');
  const fileBase = `/artifacts/${notes.id}/versions/1/file`;
  assert((await get(fileBase)).status === 401, 'no credentials → 401');
  assert((await fetch(BASE + fileBase, { headers: { authorization: `Bearer ${P.exe}` } })).status === 401, 'agent token → 401 (viewer is for the user)');
  assert((await get(`${fileBase}?token=${P.arch}`)).status === 401, 'agent token in the query → 401');
  assert((await get(`${fileBase}?exp=${Date.now() + 60_000}&sig=forged`)).status === 401, 'forged signature → 401');
  const expired = l1.replace(/exp=\d+/, `exp=${Date.now() - 1000}`);
  assert((await get(expired)).status === 401, 'expired / altered expiry → 401');
  assert((await get(l1.replace(notes.id, bigArt.id))).status === 401, 'a signature for one artifact does not open another');
  assert((await call('GET', `/api/artifacts/${notes.id}/versions/1/link`, undefined, P.arch)).status === 401, 'signed links are issued to the admin only');
  assert((await call('GET', `/api/artifacts/${notes.id}/versions/1/link`, undefined, '')).status === 401, 'no anonymous links');
  const adminH = { authorization: `Bearer ${ADMIN}` };
  assert((await get(`/artifacts/..%2F..%2Fhub.db/versions/1/file`, adminH)).status === 404, 'path traversal in the id → 404');
  assert((await get(`/artifacts/art_nope/versions/1/file`, adminH)).status === 404, 'unknown artifact → 404');
  assert((await get(fileBase, adminH)).status === 200 && (await get(`${fileBase}?token=${ADMIN}`)).status === 401, 'admin: Authorization header works; a token in the URL is refused');

  // ================================================================ workflow gate (for the UI part)
  const T = await api('POST', '/api/workflow-templates', { name: 'Viewer gate', stages: [{ key: 'plan', name: 'План', outputs: ['DOCUMENT: docs/plan.md'], requiresApproval: true }] });
  const W = await newProject('Viewer WF', { workflowTemplateId: T.id, autonomy: 'auto' });
  await api('POST', `/api/projects/${W.id}/workflow/start`);
  const wt = (await tool(W.arch, 'create_task', { title: 'План', description: 'x' })).match(/t_\w+/)![0];
  await tool(W.exe, 'claim_task', { taskId: wt });
  mkdirSync(join(W.wd, 'docs'), { recursive: true });
  writeFileSync(join(W.wd, 'docs', 'plan.md'), '# План\n\n1. Съёмка\n2. Монтаж\n');
  await tool(W.exe, 'register_artifact', { path: 'docs/plan.md', type: 'DOCUMENT', name: 'План', taskId: wt });
  await tool(W.exe, 'submit_for_review', { taskId: wt, summary: 'план', files: ['docs/plan.md'] });
  await tool(W.arch, 'review_task', { taskId: wt, decision: 'APPROVED', assessment: 'ок' });
  await tool(W.arch, 'complete_stage', { summary: 'План готов' });
  const gate = (await state(W.id)).approvals.find((a: any) => a.kind === 'stage' && a.status === 'pending');
  assert(gate && gate.artifactVersions[0].version === 1, 'setup: stage gate pending for plan.md v1');

  // ================================================================ UI
  console.log('\n  viewer UI (headless Chrome)');
  const cport = 9400 + Math.floor(Math.random() * 400);
  chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'viewer-chrome-'))}`, '--window-size=1400,1000', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  const targets: any[] = await until(async () => {
    const t = await (await fetch(`http://127.0.0.1:${cport}/json`)).json();
    return t.some((x: any) => x.type === 'page') && t;
  }, 'chrome');
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let cid = 0;
  const pending = new Map<number, (v: any) => void>();
  const pageErrors: string[] = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) pending.get(m.id)!(m.result ?? m.error), pending.delete(m.id);
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((r) => (pending.set(++cid, r), ws.send(JSON.stringify({ id: cid, method, params }))));
  const js = async (expr: string) => {
    const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return r.result?.value;
  };
  const waitJs = (expr: string, what: string, ms = 20_000) => until(() => js(`return ${expr}`), what, ms);
  /** VIEWER_SHOTS=<dir>: save screenshots for a visual check. */
  const shot = async (name: string) => {
    if (!process.env.VIEWER_SHOTS) return;
    await sleep(400);
    writeFileSync(join(process.env.VIEWER_SHOTS, name + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  };
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Page.navigate', { url: BASE });
  await sleep(1000);
  await js(`localStorage.setItem('agent-hub.auth', JSON.stringify({ hubUrl: '', token: ${JSON.stringify(ADMIN)} })); location.hash = '#${P.id}'; location.reload();`);
  await sleep(1500);
  await waitJs(`!!document.querySelector('.approvals .linklike')`, 'approval card');
  const helpers = `
    window.openArt = (name) => { const row = [...document.querySelectorAll('.artifact')].find((r) => r.querySelector('.aname')?.textContent === name); row.querySelector('.view-btn').click(); };
    window.closeViewer = () => document.querySelector('.viewer-head button[aria-label="Закрыть"]')?.click();
    window.vtext = () => document.querySelector('.viewer')?.innerText ?? '';
    window.btn = (scope, label) => [...document.querySelectorAll(scope + ' button')].find((b) => b.textContent.trim() === label);`;
  await js(helpers);

  // Approval card → viewer on the pending version, sanitized Markdown.
  await js(`document.querySelector('.approvals .linklike').click()`);
  await waitJs(`!!document.querySelector('.viewer .markdown h1')`, 'markdown rendered');
  const md = await js(`const m = document.querySelector('.viewer .markdown'); return {
    h1: m.querySelector('h1').textContent, strong: !!m.querySelector('strong'), table: !!m.querySelector('table'),
    script: !!m.querySelector('script'), iframe: !!m.querySelector('iframe'), form: !!m.querySelector('form, input'), img: m.querySelectorAll('img').length,
    onattr: [...m.querySelectorAll('*')].some((e) => [...e.attributes].some((a) => a.name.startsWith('on'))), styled: !!m.querySelector('[style]'),
    jsHref: [...m.querySelectorAll('a')].some((a) => (a.getAttribute('href') || '').startsWith('javascript')),
    ext: m.querySelector('a[href="https://example.com/page"]')?.getAttribute('rel'), extTarget: m.querySelector('a[href="https://example.com/page"]')?.getAttribute('target'),
    pwned: window.__pwned ?? null, text: window.vtext() }`);
  await shot('markdown');
  assert(md.h1 === 'Заголовок брифа' && md.strong && md.table, 'Markdown rendered (headings, emphasis, tables)');
  assert(!md.script && !md.iframe && !md.form && md.img === 0 && !md.onattr && !md.styled && !md.jsHref && md.pwned === null, 'Markdown sanitized: no scripts, frames, forms, event handlers, styles, javascript: links or remote images');
  assert(md.ext === 'noopener noreferrer nofollow' && md.extTarget === '_blank', 'external links open in a new tab without opener/referrer');
  assert(md.text.includes('ждёт решения') && md.text.includes('v1') && md.text.includes('Приёмка результата'), 'opened from the approval: the pending version, with the decision box');
  assert(md.text.includes('Уточнить хронометраж') && md.text.includes('утверждено') && md.text.includes('Бриф'), 'metadata: review status, reviewer comments for this version, linked task');
  await js(`const t = document.querySelector('.viewer .gate textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'Принято из просмотрщика'); t.dispatchEvent(new Event('input', { bubbles: true }));`);
  await js(`btn('.viewer .gate', 'Утвердить').click()`);
  const merged = await until(async () => {
    const s = await state(P.id);
    const a = s.approvals.find((x: any) => x.id === pendingMerge.id);
    return a.status === 'approved' && s.tasks.find((t: any) => t.id === taskId).status === 'done' && a;
  }, 'approval resolved');
  assert(merged.response === 'Принято из просмотрщика', 'approved from the viewer through the existing approvals (with the comment); task accepted');
  await js(`closeViewer()`);

  // Versions & diff.
  await js(`openArt('notes.txt')`);
  await waitJs(`window.vtext().includes('строка 4')`, 'notes v2');
  await js(`[...document.querySelectorAll('.viewer .vrow .linklike')].find((b) => b.textContent === 'v1').click()`);
  await waitJs(`!window.vtext().includes('строка 4') && window.vtext().includes('строка 3')`, 'switched to v1');
  assert(await js(`return !!document.querySelector('.viewer') && document.querySelector('.viewer-title').textContent.includes('v1')`), 'switching versions without closing the viewer');
  // App-styled select (Radix): open the list, pick v2.
  await js(`document.querySelector('.viewer-side .select-trigger').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))`);
  await waitJs(`[...document.querySelectorAll('.select-item')].some((o) => o.textContent.trim() === 'v2')`, 'compare list');
  await js(`[...document.querySelectorAll('.select-item')].find((o) => o.textContent.trim() === 'v2').click()`);
  await waitJs(`!!document.querySelector('.viewer .diff')`, 'diff');
  const diff = await js(`return { add: document.querySelectorAll('.viewer .diff .dl.add').length, del: document.querySelectorAll('.viewer .diff .dl.del').length, txt: document.querySelector('.viewer .diff .dl.add').textContent }`);
  await shot('diff');
  assert(diff.add === 2 && diff.del === 1 && diff.txt.includes('изменена'), 'text versions compared with highlighted changes');
  await js(`closeViewer()`);

  // JSON.
  await js(`openArt('meta.json')`);
  await waitJs(`!!document.querySelector('.viewer .json .j-key')`, 'json');
  assert(await js(`return document.querySelector('.viewer .json').textContent.includes('"tags": [') && !!document.querySelector('.viewer .j-number') && !!document.querySelector('.viewer .j-bool')`), 'JSON formatted with syntax highlighting');
  await js(`closeViewer()`);

  // Images & SVG.
  for (const name of ['image.png', 'image.jpg', 'image.webp', 'logo.svg']) {
    await js(`openArt('${name}')`);
    await waitJs(`(() => { const i = document.querySelector('.viewer .image-stage img'); return i && i.complete && i.naturalWidth > 0; })()`, name);
    await js(`btn('.viewer .viewer-toolbar', '+').click()`);
    const z = await js(`return document.querySelector('.viewer .viewer-toolbar').innerText`);
    assert(z.includes('125%'), `${name}: shown with zoom`);
    await js(`closeViewer()`);
  }
  assert((await js(`return window.__pwned ?? null`)) === null, 'SVG scripts never ran');

  // Audio.
  for (const name of ['tone.mp3', 'tone.wav', 'tone.ogg']) {
    await js(`openArt('${name}')`);
    await waitJs(`document.querySelector('.viewer .media-status')?.textContent === 'Готово'`, name);
    assert(await js(`const a = document.querySelector('.viewer audio'); return a.duration > 1.5 && a.duration < 2.5`), `${name}: audio player loaded (duration 2 s)`);
    await js(`closeViewer()`);
  }

  // Video: vertical / horizontal, seek, errors.
  await js(`openArt('vertical.mp4')`);
  await waitJs(`window.vtext().includes('вертикальное')`, 'vertical video');
  const seek = await js(`const v = document.querySelector('.viewer video'); v.currentTime = 2.2; await new Promise((r) => v.addEventListener('seeked', r, { once: true })); return { t: v.currentTime, cls: document.querySelector('.media-stage').className, fs: !!btn('.viewer', '⛶ Во весь экран') }`);
  await shot('video-vertical');
  assert(seek.t > 2 && seek.cls.includes('vertical') && seek.fs, 'vertical MP4: detected orientation, seeking works, fullscreen button');
  await js(`closeViewer()`);
  await js(`openArt('horizontal.webm')`);
  await waitJs(`window.vtext().includes('горизонтальное')`, 'horizontal video');
  assert(await js(`return window.vtext().includes('320×180')`), 'horizontal WebM: resolution shown');
  await js(`closeViewer()`);
  await js(`openArt('big.mp4')`);
  await waitJs(`document.querySelector('.viewer .media-status.error') !== null`, 'playback error');
  assert((await js(`return document.querySelector('.viewer .media-status').textContent`)).startsWith('Ошибка:'), 'unplayable video: playback error shown');
  await js(`closeViewer()`);

  // PDF / HTML / unsupported.
  await js(`openArt('doc.pdf')`);
  await waitJs(`!!document.querySelector('.viewer .viewer-frame iframe')`, 'pdf frame');
  assert(await js(`return document.querySelector('.viewer .viewer-frame iframe').src.includes('sig=')`), 'PDF: embedded viewer (signed link, no admin token in the URL)');
  await js(`closeViewer()`);
  await js(`openArt('page.html')`);
  await waitJs(`!!document.querySelector('.viewer .viewer-frame iframe')`, 'html frame');
  const fr = await js(`const f = document.querySelector('.viewer .viewer-frame iframe'); return { sandbox: f.getAttribute('sandbox'), token: f.src.includes('token='), canRead: (() => { try { return !!f.contentDocument; } catch { return false; } })() }`);
  assert(fr.sandbox === '' && !fr.token && !fr.canRead, 'HTML: sandboxed iframe (no scripts, opaque origin)');
  await js(`document.querySelector('.viewer .viewer-frame input[type=checkbox]').click()`);
  await sleep(1500);
  const fr2 = await js(`const f = document.querySelector('.viewer .viewer-frame iframe'); return { sandbox: f.getAttribute('sandbox'), title: document.title, pwned: window.__pwned ?? null, canRead: (() => { try { return !!f.contentDocument; } catch { return false; } })() }`);
  assert(fr2.sandbox === 'allow-scripts' && fr2.title !== 'PWNED' && fr2.pwned === null && !fr2.canRead, 'HTML with scripts enabled: they run only inside the sandbox — no access to Agent Hub');
  await js(`closeViewer()`);
  await js(`openArt('archive.zip')`);
  await waitJs(`window.vtext().includes('не поддерживается')`, 'unsupported');
  assert(await js(`return !!btn('.viewer .viewer-main', 'Скачать')`), 'unsupported format: download offered');
  await js(`closeViewer()`);

  // Workflow: stage card and stage-gate card open the viewer; request changes from it.
  await js(`location.hash = '#${W.id}'; location.reload();`);
  await sleep(1500);
  await js(helpers);
  await waitJs(`!!document.querySelector('.wf-stage')`, 'workflow panel');
  await js(`document.querySelector('.wf-stage').click()`);
  await waitJs(`!!document.querySelector('.wf-detail .linklike')`, 'stage versions');
  await js(`document.querySelector('.wf-detail .linklike').click()`);
  await waitJs(`window.vtext().includes('Согласование этапа') && !!document.querySelector('.viewer .markdown h1')`, 'viewer from stage');
  await js(`closeViewer()`);
  await js(`document.querySelector('.approvals .linklike').click()`);
  await waitJs(`window.vtext().includes('Согласование этапа')`, 'viewer from gate card');
  await js(`const t = document.querySelector('.viewer .gate textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'Добавь пункт про звук'); t.dispatchEvent(new Event('input', { bubbles: true }));`);
  await js(`btn('.viewer .gate', 'Запросить изменения').click()`);
  const st = await until(async () => {
    const w = (await state(W.id)).workflow.stages[0];
    return w.status === 'RUNNING' && w.attempt === 2 && w;
  }, 'stage changes requested');
  assert(st.comment === 'Добавь пункт про звук', 'stage gate: changes requested from the viewer (existing workflow decision)');
  assert(pageErrors.length === 0, 'no JavaScript errors in the app');
  ws.close();

  console.log('\nVIEWER FLOW OK');
} catch (e) {
  console.error('\nVIEWER FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  chrome?.kill();
  hub?.kill();
  setTimeout(() => process.exit(), 300);
}
