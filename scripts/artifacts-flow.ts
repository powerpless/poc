// Tests for the artifact registry (production projects).
//   npx tsx scripts/artifacts-flow.ts          no LLM
//   npx tsx scripts/artifacts-flow.ts --live   + a real claude executor registers artifacts itself
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/hub/src/db.ts';
import { Runner } from '../packages/runner/src/runner.ts';
import type { HubEvent } from '../packages/shared/src/index.ts';

const LIVE = process.argv.includes('--live');
const PORT = 9300 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'art-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-art-'));
const WS = join(dir, 'ws');
const HUB_LIMIT_MB = 3;

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + what);
}

// ---- migration
{
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, requested_by TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
  `);
  old.close();
  const db = openDb(path);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as any[]).map((r) => r.name);
  const tcols = (db.prepare('PRAGMA table_info(tasks)').all() as any[]).map((c) => c.name);
  const acols = (db.prepare('PRAGMA table_info(approvals)').all() as any[]).map((c) => c.name);
  assert(tables.includes('artifacts') && tables.includes('artifact_versions') && tcols.includes('artifact_versions') && acols.includes('artifact_versions'), 'migration: artifact tables + version refs on tasks/approvals');
  db.close();
}

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), HUB_ARTIFACT_MAX_MB: String(HUB_LIMIT_MB), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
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
const mcp = async (token: string, method: string, params: unknown = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method, params }),
  });
  return ((await r.json()) as any).result;
};
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await mcp(token, 'tools/call', { name, arguments: args });
  return { text: res.content[0].text as string, isError: !!res.isError };
};
const download = async (id: string, v: number) => {
  const r = await fetch(`${BASE}/artifacts/${id}/versions/${v}/file?download=1`, { headers: { authorization: `Bearer ${ADMIN}` } });
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()), headers: r.headers };
};

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: WS, log: LIVE ? (m) => console.log('    [runner]', m) : () => {} });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  const events: HubEvent[] = [];
  const ws = new (WebSocket as any)(`${BASE.replace('http', 'ws')}/ws`, { headers: { authorization: `Bearer ${ADMIN}` } }) as WebSocket;
  ws.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const { project } = await api('POST', '/api/projects', { name: 'Тест Артефакты', goal: 'x', kind: 'production', autonomy: 'auto' });
  const P = `/api/projects/${project.id}`;
  const wd: string = await until(async () => (await api('GET', P)).project.repoPath, 'workdir');
  assert(basename(wd).startsWith('test-artefakty-p_'), 'fix: Cyrillic project name is transliterated in the folder name');
  await until(async () => (await api('GET', P)).messages.some((m: any) => m.body.startsWith('Рабочая папка')), 'prepared');

  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const gpt = agents.find((a: any) => a.role === 'architect').token;
  const claude = agents.find((a: any) => a.role === 'executor').token;

  // ---- contracts
  const exeTools = (await mcp(claude, 'tools/list')).tools.map((t: any) => t.name);
  const archTools = (await mcp(gpt, 'tools/list')).tools.map((t: any) => t.name);
  assert(['register_artifact', 'create_artifact_version', 'list_artifacts', 'get_artifact'].every((t) => exeTools.includes(t)), 'executor has all artifact tools');
  assert(archTools.includes('list_artifacts') && archTools.includes('get_artifact'), 'architect reads artifacts');
  const archReg = await tool(gpt, 'register_artifact', { path: 'docs/none.md', type: 'DOCUMENT' });
  assert(archReg.isError && /only while the current workflow stage/.test(archReg.text), 'architect cannot register outside its own workflow stages (see test:architect-artifacts)');

  // ---- register
  mkdirSync(join(wd, 'docs'), { recursive: true });
  writeFileSync(join(wd, 'docs', 'brief.md'), '# Бриф v1\n');
  await tool(gpt, 'create_task', { title: 'Brief task', description: 'x' });
  const task = (await api('GET', P)).tasks[0];
  const reg = await tool(claude, 'register_artifact', { path: 'docs/brief.md', type: 'DOCUMENT', name: 'Бриф', description: 'Описание кофейни', taskId: task.id });
  assert(!reg.isError && reg.text.includes('v1'), 'register_artifact → v1');
  let arts = await api('GET', `${P}/artifacts`);
  const a = arts[0];
  const v1 = a.versions[0];
  assert(
    a.name === 'Бриф' && a.type === 'DOCUMENT' && a.author === 'claude' && a.taskId === task.id && v1.version === 1 && v1.mime === 'text/markdown' && v1.size === Buffer.byteLength('# Бриф v1\n') && v1.sha256 === sha('# Бриф v1\n'),
    'metadata: name, type, author, task, MIME, size, SHA-256',
  );
  assert(v1.storedOnHub && existsSync(join(dir, 'artifacts', project.id, v1.sha256)), 'file uploaded to the hub blob store');
  const snap1 = join(wd, ...v1.snapshotPath.split('/'));
  assert(existsSync(snap1) && readFileSync(snap1, 'utf8') === '# Бриф v1\n' && !(statSync(snap1).mode & 0o200), 'immutable read-only snapshot on the runner');
  assert(readFileSync(join(wd, '.agent-hub', '.gitignore'), 'utf8').includes('*'), 'snapshots are git-ignored (no media in git)');
  assert(events.some((e) => e.type === 'artifact.updated'), 'artifact.updated event for the UI');

  const dup = await tool(claude, 'register_artifact', { path: 'docs/brief.md', type: 'DOCUMENT' });
  assert(dup.isError && dup.text.includes('create_artifact_version'), 'registering the same file twice → use create_artifact_version');

  // ---- versions
  const same = await tool(claude, 'create_artifact_version', { artifactId: a.id });
  assert(!same.isError && same.text.startsWith('Unchanged'), 'unchanged content → no new version');
  writeFileSync(join(wd, 'docs', 'brief.md'), '# Бриф v2\nновый текст\n');
  const ver = await tool(claude, 'create_artifact_version', { artifactId: a.id, note: 'добавил текст' });
  assert(!ver.isError && ver.text.includes('v2'), 'create_artifact_version → v2');
  arts = await api('GET', `${P}/artifacts`);
  assert(arts[0].latestVersion === 2 && arts[0].versions.length === 2 && arts[0].versions[0].note === 'добавил текст', 'history keeps both versions');
  assert(readFileSync(snap1, 'utf8') === '# Бриф v1\n', 'v1 snapshot untouched after the file changed');
  const d1 = await download(a.id, 1);
  const d2 = await download(a.id, 2);
  assert(d1.body.toString() === '# Бриф v1\n' && d2.body.toString() === '# Бриф v2\nновый текст\n', 'download returns the exact bytes of each version');
  assert((d1.headers.get('content-disposition') ?? '').startsWith('attachment') && d1.headers.get('content-type') === 'text/markdown', 'download headers (attachment, MIME)');
  assert((await fetch(`${BASE}/artifacts/${a.id}/versions/1/file`)).status === 401, 'download requires the token');

  const g1 = await tool(gpt, 'get_artifact', { artifactId: a.id, version: 1, include_text: true });
  assert(g1.text.includes('requested version:\n  v1') && g1.text.includes('# Бриф v1') && g1.text.includes(v1.snapshotPath), 'get_artifact: specific version, inline text, exact-copy path');
  const g2 = await tool(gpt, 'get_artifact', { artifactId: a.id });
  assert(g2.text.includes('requested version:\n  v2'), 'get_artifact defaults to the latest version');

  // ---- binary, sizes, hub limit
  const img = randomBytes(1024 * 1024);
  mkdirSync(join(wd, 'images'), { recursive: true });
  writeFileSync(join(wd, 'images', 'cover.png'), img);
  await tool(claude, 'register_artifact', { path: 'images/cover.png', type: 'IMAGE' });
  const big = randomBytes((HUB_LIMIT_MB + 1) * 1024 * 1024);
  mkdirSync(join(wd, 'video'), { recursive: true });
  writeFileSync(join(wd, 'video', 'clip.mp4'), big);
  const bigReg = await tool(claude, 'register_artifact', { path: 'video/clip.mp4', type: 'VIDEO' });
  assert(!bigReg.isError, 'large binary registered');
  arts = await api('GET', `${P}/artifacts`);
  const cover = arts.find((x: any) => x.path === 'images/cover.png');
  const clip = arts.find((x: any) => x.path === 'video/clip.mp4');
  assert((await download(cover.id, 1)).body.equals(img) && cover.versions[0].mime === 'image/png', 'binary upload streamed and verified (1 MB)');
  const streamed = await download(clip.id, 1);
  assert(!clip.versions[0].storedOnHub && clip.versions[0].sha256 === sha(big) && streamed.status === 200 && sha(streamed.body) === sha(big), `over the hub limit (${HUB_LIMIT_MB} MB): file stays on the runner and is streamed from it on demand`);
  assert((await api('GET', `${P}/artifacts?type=IMAGE`)).length === 1 && (await api('GET', `${P}/artifacts?taskId=${task.id}`)).length === 1, 'filter by type and task');
  assert((await tool(gpt, 'list_artifacts', { type: 'VIDEO' })).text.includes('video/clip.mp4'), 'list_artifacts with type filter');

  const bad = await fetch(`${BASE}/api/runner/blobs/${project.id}/${'0'.repeat(64)}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/octet-stream' },
    body: 'tampered',
  });
  assert(bad.status === 422, 'hub rejects a blob whose content does not match its sha256');

  // ---- path safety
  for (const [p, why] of [
    ['../outside.txt', 'traversal'],
    ['C:/Windows/win.ini', 'absolute'],
    ['.git/config', '.git'],
    ['.agent-hub/versions/x', 'internal folder'],
    ['docs/missing.md', 'missing file'],
    ['docs', 'directory'],
  ]) {
    const r = await tool(claude, 'register_artifact', { path: p, type: 'OTHER' });
    assert(r.isError, `rejected: ${why} (${p})`);
  }
  const outside = join(dir, 'outside-secret');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  symlinkSync(outside, join(wd, 'link'), 'junction');
  const esc = await tool(claude, 'register_artifact', { path: 'link/secret.txt', type: 'TEXT' });
  assert(esc.isError && esc.text.includes('за пределы'), 'rejected: symlink/junction escape out of the workdir');

  // ---- submit binds exact versions; acceptance in review mode keeps them
  writeFileSync(join(wd, 'docs', 'faq.md'), '# FAQ');
  await api('PATCH', P, { autonomy: 'review' });
  const sub = await tool(claude, 'submit_for_review', { taskId: task.id, summary: 'ok', files: ['docs/brief.md', 'docs/faq.md'] });
  assert(!sub.isError && sub.text.includes('docs/faq.md →'), 'submit auto-registers new deliverables');
  let st = await api('GET', P);
  const t = st.tasks.find((x: any) => x.id === task.id);
  const faq = st.artifacts.find((x: any) => x.path === 'docs/faq.md');
  assert(faq && faq.type === 'DOCUMENT' && t.artifactVersions.length === 2 && t.artifactVersions.find((r: any) => r.path === 'docs/brief.md').version === 2, 'task bound to exact versions (brief v2, faq v1)');
  await tool(gpt, 'review_task', { taskId: task.id, decision: 'approve', notes: 'ok' });
  st = await api('GET', P);
  const appr = st.approvals.find((x: any) => x.taskId === task.id && x.status === 'pending');
  assert(appr.artifactVersions.length === 2 && appr.details.includes('v2 (sha256'), 'acceptance approval bound to artifact versions');

  // fix 1: the architect is woken when the human accepts (it has not seen the decision)…
  await api('PATCH', P, { status: 'running' });
  const beforeHuman = events.length;
  await api('POST', `/api/approvals/${appr.id}`, { decision: 'approved' });
  await sleep(200);
  await api('PATCH', P, { status: 'paused' });
  assert(
    events.slice(beforeHuman).some((e) => e.type === 'agent.wake' && e.agent === 'gpt' && /accepted/.test((e as any).reason)),
    'fix: human acceptance wakes the architect',
  );
  await api('PATCH', P, { autonomy: 'auto' });
  await tool(gpt, 'create_task', { title: 'Auto task', description: 'x' });
  st = await api('GET', P);
  const t2 = st.tasks.find((x: any) => x.title === 'Auto task');
  await tool(claude, 'submit_for_review', { taskId: t2.id, summary: 'ok', files: ['docs/faq.md'] });
  await api('PATCH', P, { status: 'running' });
  const before = events.length;
  await tool(gpt, 'review_task', { taskId: t2.id, decision: 'approve', notes: 'ok' });
  await sleep(200);
  await api('PATCH', P, { status: 'paused' });
  const after = events.slice(before).filter((e) => e.type === 'agent.wake' && e.agent === 'gpt' && /accepted/.test((e as any).reason));
  assert((await api('GET', P)).tasks.find((x: any) => x.id === t2.id).status === 'done' && after.length === 0, 'fix: no extra architect wake-up after its own approval (auto)');
  const faqAfter = (await api('GET', P)).artifacts.find((x: any) => x.path === 'docs/faq.md');
  assert(faqAfter.latestVersion === 1 && (await api('GET', P)).tasks.find((x: any) => x.id === t2.id).artifactVersions[0].version === 1, 'resubmitting an unchanged file reuses its version');

  // ---- development projects unaffected
  const dev = (await api('POST', '/api/projects', { name: 'Dev', goal: 'x' })).project;
  const devTok = (await api('GET', `/api/runner/projects/${dev.id}/agents`)).find((x: any) => x.role === 'executor').token;
  assert(!(await mcp(devTok, 'tools/list')).tools.some((x: any) => x.name.includes('artifact')), 'development projects get no artifact tools');

  // ---- cleanup with the project
  await api('DELETE', P);
  assert(!existsSync(join(dir, 'artifacts', project.id)), 'hub blobs removed with the project');

  if (LIVE) {
    console.log('\n  live: claude executor registers and versions artifacts…');
    const { project: live } = await api('POST', '/api/projects', { name: 'Live Artifacts', kind: 'production', autonomy: 'auto', maxRuns: 1, goal: 'demo' });
    const LP = `/api/projects/${live.id}`;
    await until(async () => (await api('GET', LP)).project.repoPath, 'live workdir');
    await api('POST', `${LP}/tasks`, {
      title: 'Research + script',
      description:
        'Create research/coffee.md (3 facts about coffee, RESEARCH) and scripts/promo.txt (a 2-line promo script, SCRIPT). Register both artifacts with proper types. Then edit scripts/promo.txt (add a third line) and register a new version of it. Finally submit_for_review with both files.',
    });
    await api('PATCH', LP, { status: 'running' });
    const s = await until(
      async () => {
        const s = await api('GET', LP);
        return s.tasks[0]?.status === 'review' && s.agents.every((x: any) => x.state !== 'running') && s;
      },
      'live submit',
      8 * 60_000,
    );
    await api('PATCH', LP, { status: 'paused' });
    for (const x of s.artifacts) console.log(`    ${x.type} ${x.path} v${x.latestVersion} by ${x.author}`);
    const promo = s.artifacts.find((x: any) => x.path === 'scripts/promo.txt');
    const research = s.artifacts.find((x: any) => x.path === 'research/coffee.md');
    assert(research?.type === 'RESEARCH' && promo?.type === 'SCRIPT', 'live: agent chose the requested artifact types');
    assert(promo.latestVersion >= 2, 'live: agent created a new version after editing');
    assert(s.tasks[0].artifactVersions.length === 2, 'live: submission bound to exact versions');
  }

  ws.close();
  console.log('\nARTIFACTS FLOW OK');
} catch (e) {
  console.error('\nARTIFACTS FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
