// Tests for project kinds (development / production).
//   npx tsx scripts/production-flow.ts          no LLM
//   npx tsx scripts/production-flow.ts --live   + real architect (codex) and executor (claude) finish a production task
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/hub/src/db.ts';
import { buildInvocation } from '../packages/runner/src/agents.ts';
import { Runner } from '../packages/runner/src/runner.ts';
import { assertSafeWorkdir } from '../packages/runner/src/workdir.ts';
import { DEFAULT_PROVIDER_SETTINGS, type HubEvent } from '../packages/shared/src/index.ts';
import { PRODUCTION_RESPONSIBILITIES } from '../packages/shared/src/prompt.ts';

const LIVE = process.argv.includes('--live');
const PORT = 9200 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'prod-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-prod-'));
const WS = join(dir, 'ws');

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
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

// ---- migration: databases from before project kinds
{
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main', autonomy TEXT NOT NULL DEFAULT 'review', status TEXT NOT NULL DEFAULT 'paused',
      max_runs INTEGER NOT NULL DEFAULT 60, run_count INTEGER NOT NULL DEFAULT 0, max_iterations INTEGER NOT NULL DEFAULT 3, created_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      assignee TEXT, created_by TEXT NOT NULL, iterations INTEGER NOT NULL DEFAULT 0, review_notes TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO projects (id, name, created_at) VALUES ('p_old', 'old', '2026-01-01');
    INSERT INTO tasks (id, project_id, title, status, created_by, created_at, updated_at) VALUES ('t1', 'p_old', 'x', 'done', 'gpt', 'a', 'a');
  `);
  old.close();
  const db = openDb(path);
  const p = db.prepare('SELECT kind FROM projects').get() as any;
  const t = db.prepare('SELECT deliverables FROM tasks').get() as any;
  assert(p.kind === 'development' && t.deliverables === '[]', 'migration: existing projects → development, tasks get empty deliverables');
  db.close();
}

// ---- runner-side workdir isolation
{
  const check = { workspace: WS, otherProjectDirs: [join(dir, 'other-project')] };
  assert(throws(() => assertSafeWorkdir(parse(dir).root, check)), 'workdir: drive root rejected');
  assert(throws(() => assertSafeWorkdir(homedir(), check)), 'workdir: whole home dir rejected');
  assert(throws(() => assertSafeWorkdir(WS, check)) && throws(() => assertSafeWorkdir(join(WS, 'repos'), check)) && throws(() => assertSafeWorkdir(join(WS, 'worktrees', 'p_x'), check)), 'workdir: runner service folders rejected');
  assert(throws(() => assertSafeWorkdir(join(dir, 'other-project', 'sub'), check)) && throws(() => assertSafeWorkdir(dir, check)), 'workdir: nested in / parent of another project rejected');
  assert(!throws(() => assertSafeWorkdir(join(dir, 'fresh-project'), check)) && !throws(() => assertSafeWorkdir(join(WS, 'projects', 'x-p_1'), check)), 'workdir: separate folders accepted');
}

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: (await r.json()) as any };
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
  const res = ((await r.json()) as any).result;
  return { text: res.content[0].text as string, isError: !!res.isError };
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

  // ---- creation
  const dev = (await api('POST', '/api/projects', { name: 'Dev default', goal: 'x' })).project;
  assert(dev.kind === 'development', 'kind defaults to development');
  assert((await call('POST', '/api/projects', { name: 'x', kind: 'production', repoUrl: 'https://github.com/a/b.git' })).status === 400, 'production + git URL rejected');
  assert((await call('POST', '/api/projects', { name: 'x', kind: 'weird' })).status === 400, 'unknown kind rejected');

  const { project } = await api('POST', '/api/projects', { name: 'Brief Studio', goal: 'docs', kind: 'production', autonomy: 'auto' });
  const P = `/api/projects/${project.id}`;
  const prepared = await until(async () => {
    const s = await api('GET', P);
    return s.messages.some((m: any) => m.body.startsWith('Рабочая папка проекта готова')) && s;
  }, 'workdir prepared');
  const workdir: string = prepared.project.repoPath;
  assert(existsSync(workdir) && workdir.includes(join('ws', 'projects')) && !existsSync(join(workdir, '.git')), 'runner created an isolated workdir in workspace/projects, no git forced');

  // Hub-side overlap check (another project's dir, nested).
  const nested = await call('POST', '/api/projects', { name: 'Nested', kind: 'production', repoPath: join(workdir, 'inner') });
  assert(nested.status === 409, 'hub rejects a workdir nested in another project');
  const explicitDir = join(dir, 'explicit-workdir');
  const explicit = (await api('POST', '/api/projects', { name: 'Explicit', kind: 'production', repoPath: explicitDir })).project;
  await until(async () => (await api('GET', `/api/projects/${explicit.id}`)).messages.some((m: any) => m.body.startsWith('Рабочая папка проекта готова')), 'explicit workdir');
  assert(existsSync(explicitDir), 'explicit workdir created if missing');
  // The home dir contains the other projects' folders here, so the hub already refuses it (overlap).
  const badHome = await call('POST', '/api/projects', { name: 'Home', kind: 'production', repoPath: homedir() });
  assert(badHome.status === 409, 'hub refuses a parent folder of other projects (home dir)');
  // A dir the hub cannot judge (no overlap) but the runner refuses: the runner's own workspace folder.
  const svc = (await api('POST', '/api/projects', { name: 'Service', kind: 'production', repoPath: join(WS, 'worktrees') })).project;
  await until(async () => (await api('GET', `/api/projects/${svc.id}`)).messages.some((m: any) => m.body.includes('Репозиторий не готов') && m.body.includes('служебная папка')), 'service folder rejected by runner');
  assert(true, 'runner refuses its service folder and reports it in the chat');
  await api('DELETE', `/api/projects/${svc.id}`);

  // ---- MCP context
  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const gpt = agents.find((a: any) => a.role === 'architect');
  const claude = agents.find((a: any) => a.role === 'executor');
  const ctx = (await tool(gpt.token, 'get_context')).text;
  assert(ctx.includes('Project type: production') && ctx.includes(`Working directory (on the runner): ${workdir}`) && ctx.includes('register_artifact') && ctx.includes('never modify the executor'), 'get_context: type, working directory, architect access');
  assert((await tool(claude.token, 'get_context')).text.includes('Your access: read and write'), 'get_context: executor access');

  // ---- lifecycle without git (auto mode)
  await api('PATCH', P, { status: 'paused' });
  await tool(gpt.token, 'create_task', { title: 'Write brief', description: 'docs/brief.md' });
  let st = await api('GET', P);
  const t1 = st.tasks[0];
  await tool(claude.token, 'claim_task', { taskId: t1.id });
  // The runner verifies deliverables exist in the workdir (artifact registration).
  mkdirSync(join(workdir, 'docs'), { recursive: true });
  mkdirSync(join(workdir, 'images'), { recursive: true });
  writeFileSync(join(workdir, 'docs', 'brief.md'), '# brief');
  writeFileSync(join(workdir, 'docs', 'faq.md'), '# faq');
  writeFileSync(join(workdir, 'images', 'cover.png'), Buffer.from([137, 80, 78, 71]));
  const noFiles = await tool(claude.token, 'submit_for_review', { taskId: t1.id, summary: 'done' });
  assert(noFiles.isError && noFiles.text.includes('files'), 'production submit requires files');
  const escape = await tool(claude.token, 'submit_for_review', { taskId: t1.id, summary: 'done', files: ['../secret.txt'] });
  assert(escape.isError, 'deliverable paths outside the project are rejected');
  const absolute = await tool(claude.token, 'submit_for_review', { taskId: t1.id, summary: 'done', files: ['C:/Windows/win.ini'] });
  assert(absolute.isError, 'absolute deliverable paths are rejected');
  const ok = await tool(claude.token, 'submit_for_review', { taskId: t1.id, summary: 'brief written', files: ['./docs\\brief.md', 'docs/brief.md', 'images/cover.png'] });
  assert(!ok.isError, 'submit with files accepted');
  st = await api('GET', P);
  assert(JSON.stringify(st.tasks[0].deliverables) === JSON.stringify(['docs/brief.md', 'images/cover.png']), 'deliverables normalized and de-duplicated');
  assert((await tool(gpt.token, 'read_inbox')).text.includes('- docs/brief.md'), 'reviewer gets the file list');
  assert((await tool(gpt.token, 'list_tasks')).text.includes('deliverables: docs/brief.md, images/cover.png'), 'list_tasks shows deliverables');

  const mergesBefore = events.filter((e) => e.type === 'task.merge').length;
  await tool(gpt.token, 'review_task', { taskId: t1.id, decision: 'approve', notes: 'good' });
  st = await api('GET', P);
  assert(st.tasks[0].status === 'done' && st.messages.some((m: any) => m.body.startsWith('Task "Write brief" accepted.')), 'auto mode: approve → done (accepted)');
  assert(events.filter((e) => e.type === 'task.merge').length === mergesBefore, 'no git merge requested for production');
  assert(!existsSync(join(WS, 'worktrees', project.id)), 'no worktrees for production projects');

  // ---- review mode: human acceptance through the existing approvals
  await api('PATCH', P, { autonomy: 'review' });
  await tool(gpt.token, 'create_task', { title: 'Write FAQ', description: 'docs/faq.md' });
  st = await api('GET', P);
  const t2 = st.tasks.find((t: any) => t.title === 'Write FAQ');
  await tool(claude.token, 'submit_for_review', { taskId: t2.id, summary: 'faq', files: ['docs/faq.md'] });
  await tool(gpt.token, 'review_task', { taskId: t2.id, decision: 'reject', notes: 'add 2 more questions' });
  st = await api('GET', P);
  assert(st.tasks.find((t: any) => t.id === t2.id).status === 'todo', 'reject → back to todo with notes');
  await tool(claude.token, 'submit_for_review', { taskId: t2.id, summary: 'faq v2', files: ['docs/faq.md'] });
  await tool(gpt.token, 'review_task', { taskId: t2.id, decision: 'approve', notes: 'ok' });
  st = await api('GET', P);
  const appr = st.approvals.find((a: any) => a.taskId === t2.id && a.status === 'pending');
  assert(appr && appr.title === 'Accept result of "Write FAQ"' && appr.details.includes('- docs/faq.md'), 'review mode: approval "Accept result" with files');
  await api('POST', `/api/approvals/${appr.id}`, { decision: 'approved' });
  st = await api('GET', P);
  assert(st.tasks.find((t: any) => t.id === t2.id).status === 'done' && events.filter((e) => e.type === 'task.merge').length === mergesBefore, 'human acceptance → done, still no merge');

  // ---- CLI invocation per kind
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const proj = (await api('GET', P)).project;
  const inv = (name: string, isGit = false) =>
    buildInvocation({
      project: proj,
      agent: team.find((a: any) => a.name === name),
      team,
      cwd: workdir,
      repoGitDir: '',
      workdirIsGit: isGit,
      mcpUrl: 'http://hub/mcp',
      reasons: ['x'],
      notes: [],
      settings: DEFAULT_PROVIDER_SETTINGS,
    });
  const arch = inv('gpt');
  assert(
    arch.args.join(' ').includes('-s workspace-write') && !arch.args.includes('--add-dir') && arch.args.includes('approval_policy="never"') && arch.stdin.includes('Type: production') && arch.stdin.includes('create your own files'),
    'codex architect: writes confined to the workdir, no approval prompts + production protocol',
  );
  assert(arch.stdin.includes(PRODUCTION_RESPONSIBILITIES.architect) && !arch.stdin.includes('git diff'), 'architect: production default responsibilities, no git review');
  const exe = inv('claude');
  assert(exe.stdin.includes(`Working directory (shared by the whole team, project type: production): ${workdir}`) && exe.stdin.includes('No git commit or merge is required'), 'executor: shared workdir + no-git completion');
  assert(exe.args.includes('Bash(git init:*)') && exe.stdin.includes('Git is optional'), 'executor: git optional (init allowed)');
  assert(inv('claude', true).stdin.includes('This directory is a git repository'), 'prompt adapts when the workdir is a git repo');
  const codexExe = buildInvocation({ ...({} as any), project: proj, agent: { ...team.find((a: any) => a.name === 'claude'), provider: 'codex' }, team, cwd: workdir, repoGitDir: '', mcpUrl: 'x', reasons: [], notes: [], settings: DEFAULT_PROVIDER_SETTINGS });
  assert(codexExe.args.join(' ').includes('-s workspace-write') && !codexExe.args.includes('--add-dir'), 'codex executor: writes confined to the workdir (no extra dirs)');

  // ---- development unchanged
  const devPrompt = await api('GET', `/api/projects/${dev.id}/agents/gpt/prompt`);
  assert(devPrompt.system.includes('Type: development') && devPrompt.system.includes('git diff') && devPrompt.system.includes('worktree'), 'development prompt keeps the git workflow');

  if (LIVE) {
    console.log('\n  live: codex architect + claude executor on a production project…');
    const { project: live } = await api('POST', '/api/projects', {
      name: 'Live Brief',
      kind: 'production',
      autonomy: 'auto',
      maxRuns: 6,
      goal: 'Produce ONE deliverable: docs/brief.md — a product brief for a small coffee-shop mobile app, in Russian, with a title and exactly 5 bullet points. Plan it as a single task. When it is accepted, tell the human it is done.',
    });
    const LP = `/api/projects/${live.id}`;
    await until(async () => (await api('GET', LP)).project.repoPath, 'live workdir');
    await api('PATCH', LP, { status: 'running' });
    const fin = await until(
      async () => {
        const s = await api('GET', LP);
        const done = s.tasks.length > 0 && s.tasks.every((t: any) => ['done', 'cancelled'].includes(t.status)) && s.tasks.some((t: any) => t.status === 'done');
        return done && s.agents.every((a: any) => a.state !== 'running') && s;
      },
      'live task accepted',
      12 * 60_000,
    );
    await api('PATCH', LP, { status: 'paused' });
    const t = fin.tasks.find((x: any) => x.status === 'done');
    const wd = fin.project.repoPath;
    console.log('    deliverables:', t.deliverables, '· runs:', fin.project.runCount);
    const brief = existsSync(join(wd, 'docs', 'brief.md')) ? readFileSync(join(wd, 'docs', 'brief.md'), 'utf8') : '';
    console.log('    docs/brief.md:\n' + brief.split('\n').map((l) => '      ' + l).join('\n'));
    assert(t.deliverables.includes('docs/brief.md') && brief.length > 0, 'live: executor produced the file and reported it');
    assert(fin.messages.some((m: any) => m.body.includes('accepted')), 'live: architect reviewed and the task was accepted without merge');
    assert(!existsSync(join(WS, 'worktrees', live.id)) && !readdirSync(wd).includes('.git'), 'live: no worktrees, no forced git');
  }

  ws.close();
  console.log('\nPRODUCTION FLOW OK');
} catch (e) {
  console.error('\nPRODUCTION FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
