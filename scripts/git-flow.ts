// End-to-end test of remote repositories without LLMs:
// a local bare repo plays "GitHub"; a real Runner clones it, merges an approved task, pushes,
// and pulls commits made by someone else.
// Usage: npx tsx scripts/git-flow.ts
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Runner } from '../packages/runner/src/runner.ts';
import { remoteEnv } from '../packages/runner/src/git.ts';
import { DEFAULT_GIT_SETTINGS } from '../packages/shared/src/index.ts';

const PORT = 8890 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'gitflow-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-gitflow-'));
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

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
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + what);
}

// "GitHub": a bare repo with one commit on main.
const remote = join(dir, 'remote.git');
g(dir, 'init', '--bare', '-b', 'main', remote);
const seed = join(dir, 'seed');
g(dir, 'clone', remote, seed);
writeFileSync(join(seed, 'README.md'), '# demo\n');
g(seed, 'add', '-A');
g(seed, 'commit', '-m', 'seed');
g(seed, 'push', 'origin', 'main');
const remoteUrl = pathToFileURL(remote).href;

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {} });

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
let rpc = 0;
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j: any = await r.json();
  if (j.error || j.result?.isError) throw new Error(`${name}: ${JSON.stringify(j.error ?? j.result)}`);
  return j.result.content[0].text as string;
};

try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');

  // Token auth goes through env, scoped to the remote origin — never into argv/URL.
  const env = remoteEnv('https://github.com/a/b.git', { ...DEFAULT_GIT_SETTINGS, token: 'secret123' });
  assert(env.GIT_CONFIG_KEY_0 === 'http.https://github.com/.extraheader' && env.GIT_CONFIG_VALUE_0?.includes(Buffer.from('x-access-token:secret123').toString('base64')), 'token becomes an origin-scoped auth header via env');
  assert(!remoteEnv('git@github.com:a/b.git', { ...DEFAULT_GIT_SETTINGS, token: 'x' }).GIT_CONFIG_COUNT, 'token not used for ssh remotes');

  const bad = await fetch(`${BASE}/api/projects`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x', repoUrl: '--upload-pack=evil' }),
  });
  assert(bad.status === 400, 'option-like repo URL rejected');

  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner online');

  // Clone, asking for a branch that does not exist → falls back to the remote default.
  const { project } = await api('POST', '/api/projects', { name: 'Remote Demo', goal: 'test', repoUrl: remoteUrl, baseBranch: 'develop', autoPush: true, autonomy: 'auto' });
  const cloned = await until(async () => {
    const s = await api('GET', `/api/projects/${project.id}`);
    return s.messages.find((m: any) => m.body.includes('склонирован')) && s;
  }, 'clone message');
  assert(cloned.project.repoPath && cloned.project.baseBranch === 'main', 'cloned into workspace, base fell back to main');
  assert(cloned.messages.some((m: any) => m.body.includes('ветки "develop" нет')), 'fallback reported in chat');
  const repo = cloned.project.repoPath;
  assert(g(repo, 'log', '--oneline', '-1').includes('seed'), 'clone has remote history');
  assert(!g(repo, 'remote', 'get-url', 'origin').includes('@'), 'no credentials in origin URL');

  // Executor work on hub/claude, then approve → merge + push.
  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const gpt = agents.find((a: any) => a.role === 'architect');
  const claude = agents.find((a: any) => a.role === 'executor');
  g(repo, 'branch', 'hub/claude', 'main');
  const wt = join(dir, 'wt-claude');
  g(repo, 'worktree', 'add', wt, 'hub/claude');
  writeFileSync(join(wt, 'app.txt'), 'feature\n');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-m', 'feature');

  await tool(gpt.token, 'create_task', { title: 'Add app.txt', description: 'x' });
  const task = (await api('GET', `/api/projects/${project.id}`)).tasks[0];
  await tool(claude.token, 'submit_for_review', { taskId: task.id, summary: 'done' });
  await tool(gpt.token, 'review_task', { taskId: task.id, decision: 'approve', notes: 'ok' });
  const done = await until(async () => {
    const s = await api('GET', `/api/projects/${project.id}`);
    return s.tasks[0].status === 'done' && s;
  }, 'merge');
  assert(done.messages.some((m: any) => m.body.includes('отправлено')), 'merge result mentions push');
  const remoteLog = g(remote, 'log', '--oneline', 'main');
  assert(remoteLog.includes('Merge hub/claude') && g(remote, 'show', 'main:app.txt') === 'feature', 'merged work pushed to the remote');

  // Someone else pushes to the remote → "Получить изменения" pulls it in.
  g(seed, 'pull', 'origin', 'main');
  writeFileSync(join(seed, 'other.txt'), 'from human\n');
  g(seed, 'add', '-A');
  g(seed, 'commit', '-m', 'human change');
  g(seed, 'push', 'origin', 'main');
  await api('POST', `/api/projects/${project.id}/sync`, { push: false });
  await until(async () => (await api('GET', `/api/projects/${project.id}`)).messages.some((m: any) => m.body.includes('Получение: получено')), 'pull message');
  assert(g(repo, 'log', '--oneline', '-1').includes('human change'), 'remote commits pulled into base');

  // Diverged: local merge pending push while remote moved → push retries after pulling.
  writeFileSync(join(seed, 'more.txt'), 'x\n');
  g(seed, 'add', '-A');
  g(seed, 'commit', '-m', 'another human change');
  g(seed, 'push', 'origin', 'main');
  g(repo, 'commit', '--allow-empty', '-m', 'local only');
  await api('POST', `/api/projects/${project.id}/sync`, { push: true });
  await until(async () => (await api('GET', `/api/projects/${project.id}`)).messages.some((m: any) => m.body.includes('Отправка: отправлено')), 'push message');
  const after = g(remote, 'log', '--oneline', 'main');
  assert(after.includes('local only') && after.includes('another human change'), 'diverged history reconciled and pushed');

  // A bad URL surfaces as a chat error instead of a silent failure.
  const { project: broken } = await api('POST', '/api/projects', { name: 'Broken', repoUrl: pathToFileURL(join(dir, 'nope.git')).href });
  await until(async () => (await api('GET', `/api/projects/${broken.id}`)).messages.some((m: any) => m.body.includes('Репозиторий не готов')), 'clone error message');
  assert(true, 'clone failure reported in chat');

  console.log('\nGIT FLOW OK');
} catch (e) {
  console.error('\nGIT FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 200);
}
