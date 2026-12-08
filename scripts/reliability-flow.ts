// Reliability & production readiness: runner token model, agent failure recovery (crash / CLI limits / expired
// login / network / hang), runner restart mid-turn, per-agent and task-duration limits, disk space, storage
// cleanup, cross-project isolation, diagnostics without secrets. Mock agents and tools, no paid APIs.
//   npx tsx scripts/reliability-flow.ts
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9100 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'rel-admin-' + Math.random().toString(36).slice(2);
const RUNNER_TOKEN = 'rel-runner-' + Math.random().toString(36).slice(2);
const dir = mkdtempSync(join(tmpdir(), 'hub-rel-'));
process.env.MOCK_LOG = join(dir, 'mock.log');
process.env.RUNNER_HEARTBEAT_MS = '700';
process.env.RUNNER_SIZE_SCAN_MS = '700';
process.env.RUNNER_DISK_RECHECK_MS = '700';
const MOCK_TOOL = resolve('scripts/mock-tool.mjs');

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + what);
}
const call = async (method: string, path: string, body?: unknown, token = path.includes('/api/runner/') ? RUNNER_TOKEN : ADMIN, base = BASE) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
};
const api = async (method: string, path: string, body?: unknown) => {
  const r = await call(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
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
  if (j.error) return { text: String(j.error.message), isError: true };
  return { text: j.result.content[0].text as string, isError: !!j.result.isError };
};
const state = (pid: string) => api('GET', `/api/projects/${pid}`);
const agent = async (pid: string, name: string) => (await state(pid)).agents.find((a: any) => a.name === name);
const newProject = async (name: string, goal: string, extra: Record<string, unknown> = {}) => {
  const { project } = await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'auto', goal, ...extra });
  await until(async () => (await state(project.id)).project.repoPath, 'workdir ' + name);
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  if (extra.maxTechRetries !== undefined || extra.maxTaskMinutes !== undefined) await api('PATCH', `/api/projects/${project.id}`, { maxTechRetries: extra.maxTechRetries, maxTaskMinutes: extra.maxTaskMinutes });
  await api('PATCH', `/api/projects/${project.id}`, { status: 'running' });
  return {
    id: project.id as string,
    wd: (await state(project.id)).project.repoPath as string,
    arch: team.find((a: any) => a.role === 'architect').token as string,
    exe: team.find((a: any) => a.role === 'executor').token as string,
  };
};
const taskDone = (pid: string, ms?: number) => until(async () => (await state(pid)).tasks.some((t: any) => t.status === 'done') && (await state(pid)).tasks.every((t: any) => ['done', 'cancelled'].includes(t.status)), `task done in ${pid}`, ms);
const runsOf = async (pid: string, name: string) => (await state(pid)).runs.filter((r: any) => r.agent === name);

let hub: ChildProcess;
const hubEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  HUB_PORT: String(PORT),
  HUB_ADMIN_TOKEN: ADMIN,
  HUB_RUNNER_TOKEN: RUNNER_TOKEN,
  HUB_DB_PATH: join(dir, 'hub.db'),
  HUB_RETRY_SCALE: '0.02',
  HUB_WATCHDOG_MS: '400',
  HUB_MINUTE_MS: '200',
  LOG_LEVEL: 'warn',
  ...extra,
});
const startHub = async (extra: Record<string, string> = {}) => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], { env: hubEnv(extra), stdio: ['ignore', 'inherit', 'inherit'] });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
};
const stopHub = async () => {
  hub.kill();
  await until(async () => !(await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)), 'hub down', 10_000);
};
const mkRunner = () => new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), turnTimeoutMs: 6000, log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
let runner = mkRunner();

try {
  // ============================================================ token model
  console.log('\n  runner token model');
  // A hub where HUB_RUNNER_TOKEN equals the admin token: refused, no fallback to the admin token.
  await startHub({ HUB_RUNNER_TOKEN: ADMIN });
  assert((await call('GET', '/api/runner/settings', undefined, ADMIN)).status === 401, 'HUB_RUNNER_TOKEN equal to the admin token is ignored (no shared token)');
  const d0 = await api('GET', '/api/diagnostics');
  assert(d0.problems.some((p: string) => p.includes('HUB_RUNNER_TOKEN equals HUB_ADMIN_TOKEN')) && !d0.hub.runnerCredentials, 'diagnostics explain the misconfiguration');
  const issued = await api('POST', '/api/security/runner-tokens', { name: 'test-ws' });
  assert(/^rnr_/.test(issued.token) && (await call('GET', '/api/runner/settings', undefined, issued.token)).status === 200, 'token issued by the hub works for the runner endpoints');
  const listed = await api('GET', '/api/security/runner-tokens');
  assert(listed.tokens.length === 1 && !JSON.stringify(listed).includes(issued.token), 'only the hash is stored (plaintext shown once)');
  await api('DELETE', `/api/security/runner-tokens/${issued.id}`);
  assert((await call('GET', '/api/runner/settings', undefined, issued.token)).status === 401, 'revoked runner token → 401');
  await stopHub();
  // Migration script on a copy of .env.
  const envFile = join(dir, 'test.env');
  writeFileSync(envFile, `HUB_ADMIN_TOKEN=${ADMIN}\nHUB_RUNNER_TOKEN=${ADMIN}\nHUB_TOKEN=${ADMIN}\nHUB_DB_PATH=${join(dir, 'hub.db').replace(/\\/g, '/')}\n`);
  execFileSync(process.execPath, ['scripts/runner-token.mjs', '--env', envFile, '--name', 'migrated'], { env: { ...process.env, HUB_DB_PATH: join(dir, 'hub.db') } });
  const migrated = readFileSync(envFile, 'utf8');
  const newTok = /^RUNNER_TOKEN=(rnr_\S+)$/m.exec(migrated)?.[1];
  assert(newTok && !/^HUB_TOKEN=/m.test(migrated) && !/^HUB_RUNNER_TOKEN=/m.test(migrated) && migrated.includes(`HUB_ADMIN_TOKEN=${ADMIN}`), 'migration: RUNNER_TOKEN written, shared HUB_TOKEN / HUB_RUNNER_TOKEN removed, admin token untouched');
  assert(newTok !== ADMIN, 'runner token differs from the admin token');
  await startHub({ HUB_RUNNER_TOKEN: '' });
  assert((await call('GET', '/api/runner/settings', undefined, newTok)).status === 200 && (await call('GET', '/api/runner/settings', undefined, ADMIN)).status === 401, 'after migration the runner uses its own token; the admin token no longer works for it');
  const cli = spawn(process.execPath, ['--import', 'tsx', 'packages/runner/src/cli.ts'], { env: { ...process.env, RUNNER_TOKEN: ADMIN, HUB_ADMIN_TOKEN: ADMIN, HUB_URL: BASE } });
  const cliCode = await new Promise((r) => cli.on('exit', r));
  assert(cliCode === 1, 'runner CLI refuses to start with the admin token');
  await stopHub();
  await startHub();
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner online');

  // ============================================================ agent failures
  console.log('\n  agent failures');
  const crash = await newProject('crash x2', '[exec-fail:crash:2]');
  await taskDone(crash.id);
  const cr = await runsOf(crash.id, 'claude');
  const crashErrors = cr.filter((r: any) => r.status === 'error');
  assert(crashErrors.length === 2 && cr.some((r: any) => r.status === 'ok') && (await agent(crash.id, 'claude')).failCount === 0, 'CLI crash: retried automatically with backoff, task completed, failure counter reset');
  assert(cr.some((r: any) => r.reason.startsWith('retry after a technical error (аварийное завершение CLI, attempt 1/3)')), 'retry keeps the original wake reason');

  const tech = await newProject('crash x3', '[exec-fail:crash:3]', { maxTechRetries: 2 });
  await until(async () => (await agent(tech.id, 'claude')).state === 'paused', 'paused after retries');
  const ta = await agent(tech.id, 'claude');
  assert(ta.pauseKind === 'tech_errors' && ta.pausedReason.includes('3 технических ошибок подряд') && ta.pausedReason.includes('panic'), 'over the retry limit → agent paused with a clear reason');
  const before = (await runsOf(tech.id, 'claude')).length;
  await api('POST', `/api/projects/${tech.id}/agents/gpt/wake`);
  await sleep(1500);
  assert((await runsOf(tech.id, 'claude')).length === before, 'a paused agent is not started');
  await api('POST', `/api/projects/${tech.id}/agents/claude/resume`);
  await taskDone(tech.id);
  assert(true, 'after "Continue" the agent finished the task');

  const lim = await newProject('limit', '[exec-fail:limit:1]');
  const la = await until(async () => {
    const a = await agent(lim.id, 'claude');
    return a.state === 'paused' && a;
  }, 'limit pause');
  assert(la.pauseKind === 'cli_limit' && la.pausedUntil && la.pausedReason.includes('лимит Claude Code'), 'CLI usage limit → paused until the reported reset time');
  await taskDone(lim.id);
  assert((await agent(lim.id, 'claude')).state !== 'paused', 'continued automatically after the reset time');

  const lim2 = await newProject('limit no reset', '[exec-fail:limit-noreset:1]');
  await until(async () => (await agent(lim2.id, 'claude')).state === 'paused', 'limit pause 2');
  await sleep(2000);
  const l2 = await agent(lim2.id, 'claude');
  assert(l2.state === 'paused' && !l2.pausedUntil && l2.pausedReason.includes('Время сброса неизвестно'), 'limit without a reset time stays paused for the user');
  await api('POST', `/api/projects/${lim2.id}/agents/claude/resume`);
  await taskDone(lim2.id);

  const auth = await newProject('auth', '[exec-fail:auth:1]');
  await until(async () => (await agent(auth.id, 'claude')).state === 'paused', 'auth pause');
  const aa = await agent(auth.id, 'claude');
  assert(aa.pauseKind === 'cli_auth' && aa.pausedReason.includes('Войдите заново'), 'expired CLI login → paused until the user logs in again (no retry storm)');
  await sleep(1500);
  assert((await runsOf(auth.id, 'claude')).filter((r: any) => r.status === 'error').length === 1, 'no repeated attempts while the login is invalid');
  await api('POST', `/api/projects/${auth.id}/agents/claude/resume`);
  await taskDone(auth.id);

  const net = await newProject('network', '[exec-fail:network:1]');
  await taskDone(net.id);
  const nr = await runsOf(net.id, 'claude');
  assert(nr.some((r: any) => r.status === 'error') && (await agent(net.id, 'claude')).state !== 'paused', 'network loss during a turn → retried automatically');

  const hang = await newProject('hang', '[exec-fail:hang:1]');
  await taskDone(hang.id, 120_000);
  assert((await state(hang.id)).runs.some((r: any) => r.status === 'error'), 'hung CLI → killed at the turn timeout, retried, completed');

  // Runner restart in the middle of a turn.
  const rr = await newProject('runner restart', '[exec-fail:hang:1]');
  await until(async () => (await agent(rr.id, 'claude')).state === 'running', 'executor running');
  runner.stop();
  await until(async () => !(await api('GET', '/api/settings')).runner.online, 'runner offline', 15_000);
  runner = mkRunner();
  await runner.start();
  await taskDone(rr.id, 120_000);
  const lostRun = (await runsOf(rr.id, 'claude')).find((r: any) => r.status === 'error');
  assert(lostRun, 'runner restart mid-turn: the lost turn is closed and the work is resumed by the new runner');

  // ============================================================ limits
  console.log('\n  limits');
  const rl = await newProject('run limit', 'run limit test');
  await api('PATCH', `/api/projects/${rl.id}/agents/gpt`, { maxRuns: 2 });
  await until(async () => (await agent(rl.id, 'gpt')).state === 'paused', 'run limit pause');
  const rla = await agent(rl.id, 'gpt');
  assert(rla.pauseKind === 'run_limit' && rla.pausedReason.includes('лимит запусков агента (2)'), 'per-agent run limit → paused with the reason');
  await api('POST', `/api/projects/${rl.id}/agents/gpt/resume`);
  await taskDone(rl.id);
  assert((await agent(rl.id, 'gpt')).runCount <= 2, '"Continue" allows another batch of runs; the task completed');

  const dur = await newProject('duration', '[noop] duration', { maxTaskMinutes: 5 });
  const dt = (await tool(dur.arch, 'create_task', { title: 'Долгая', description: 'x' })).text.match(/t_\w+/)![0];
  await tool(dur.exe, 'claim_task', { taskId: dt });
  const paused = await until(async () => {
    const s = await state(dur.id);
    return s.tasks.find((t: any) => t.id === dt).status === 'paused' && s;
  }, 'duration pause', 20_000);
  const esc = paused.approvals.find((a: any) => a.kind === 'escalation' && a.taskId === dt && a.status === 'pending');
  assert(esc && paused.tasks.find((t: any) => t.id === dt).pausedReason.includes('Превышена максимальная продолжительность'), 'task over the maximum duration → paused with an escalation');
  await api('POST', `/api/approvals/${esc.id}`, { decision: 'approved', response: 'ещё время' });
  assert((await state(dur.id)).tasks.find((t: any) => t.id === dt).status === 'todo', 'continued by the user (timer restarted)');
  await api('PATCH', `/api/projects/${dur.id}`, { maxTaskMinutes: 0 });

  // ============================================================ disk space
  console.log('\n  disk space');
  await api('POST', '/api/production-tools', {
    id: 'mock',
    name: 'Mock',
    command: process.execPath,
    args: [MOCK_TOOL, '--mode', '{mode}', '--out', '{output}'],
    params: [
      { name: 'mode', type: 'enum', enum: ['ok', 'echo', 'fail'], required: true },
      { name: 'output', type: 'output_path', required: true },
    ],
    outputs: [{ path: '{output}', type: 'TEXT', register: true, required: true }],
    roles: ['executor'],
  });
  await api('POST', '/api/production-tools', {
    id: 'mock_two',
    name: 'Mock two outputs',
    command: process.execPath,
    args: [MOCK_TOOL, '--mode', 'echo', '--out', '{output}'],
    params: [{ name: 'output', type: 'output_path', required: true }],
    outputs: [
      { path: '{output}', type: 'TEXT', register: true, required: true },
      { path: '{output}.missing', type: 'TEXT', register: true, required: true },
    ],
    roles: ['executor'],
  });
  await until(async () => (await api('GET', '/api/production-tools/mock')).availability === 'available', 'mock tool available');
  await api('PUT', '/api/settings/limits', { criticalFreeMb: 9_999_999, warnFreeMb: 9_999_999 });
  await until(async () => (await api('GET', '/api/storage')).level === 'critical', 'critical storage');
  const disk = await newProject('disk', 'disk test');
  await until(async () => (await agent(disk.id, 'gpt')).state === 'paused', 'disk pause');
  assert((await agent(disk.id, 'gpt')).pauseKind === 'disk', 'critical free space → new agent turns are paused (CLI not started)');
  const noop = await newProject('noop', '[noop] tools');
  const qt = (await tool(noop.exe, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/disk.txt' } })).text.match(/tx_\w+/)![0];
  await sleep(2000);
  const qe = await api('GET', `/api/tool-executions/${qt}`);
  assert(qe.status === 'QUEUED' && qe.log.includes('ожидание'), 'resource-intensive operations wait in the queue with the reason');
  await api('PUT', '/api/settings/limits', { criticalFreeMb: 1, warnFreeMb: 2 });
  await until(async () => (await api('GET', `/api/tool-executions/${qt}`)).status === 'COMPLETED', 'tool resumed');
  await taskDone(disk.id);
  assert(true, 'space back → the paused agent and the queued tool continue automatically');
  writeFileSync(join(noop.wd, 'big.bin'), Buffer.alloc(3 * 1024 * 1024));
  await api('PUT', '/api/settings/limits', { maxProjectsMb: 1 });
  const st = await until(async () => {
    const s = await api('GET', '/api/storage');
    return s.level === 'critical' && s;
  }, 'quota');
  assert(st.reasons.some((r: string) => r.includes('проекты занимают')) && st.projects.find((p: any) => p.projectId === noop.id).workdirBytes > 3_000_000, 'project quota exceeded → critical, per-project sizes shown');
  await api('PUT', '/api/settings/limits', { maxProjectsMb: 0 });

  // ============================================================ storage cleanup
  console.log('\n  storage cleanup');
  const cl = await newProject('cleanup', '[noop] cleanup', { autonomy: 'review' });
  const ct = (await tool(cl.arch, 'create_task', { title: 'Файл', description: 'x' })).text.match(/t_\w+/)![0];
  await tool(cl.exe, 'claim_task', { taskId: ct });
  const f = join(cl.wd, 'docs', 'a.txt');
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, 'v1');
  await tool(cl.exe, 'register_artifact', { path: 'docs/a.txt', type: 'TEXT', taskId: ct });
  await tool(cl.exe, 'submit_for_review', { taskId: ct, summary: 's', files: ['docs/a.txt'] });
  await tool(cl.arch, 'review_task', { taskId: ct, decision: 'APPROVED', assessment: 'ok' }); // review mode → acceptance approval bound to v1
  const art = (await state(cl.id)).artifacts.find((a: any) => a.path === 'docs/a.txt');
  for (const v of ['v2', 'v3']) {
    writeFileSync(f, v);
    await tool(cl.exe, 'create_artifact_version', { artifactId: art.id });
  }
  const versions = (await state(cl.id)).artifacts.find((a: any) => a.id === art.id).versions;
  const snap = (n: number) => versions.find((v: any) => v.version === n).snapshotPath;
  const left = (await tool(cl.exe, 'run_production_tool', { tool_id: 'mock_two', params: { output: 'out/left.json' } })).text.match(/tx_\w+/)![0];
  await until(async () => (await api('GET', `/api/tool-executions/${left}`)).status === 'FAILED', 'leftover run failed');
  mkdirSync(join(cl.wd, '.agent-hub', 'references'), { recursive: true });
  writeFileSync(join(cl.wd, '.agent-hub', 'references', 'ref.bin'), Buffer.alloc(100_000));
  const orphan = join(dir, 'artifacts', cl.id, 'f'.repeat(64));
  writeFileSync(orphan, 'orphan');
  const pv = await api('POST', '/api/storage/cleanup/preview', {});
  const has = (c: string, p: string) => pv.items.some((i: any) => i.category === c && i.path.endsWith(p));
  assert(has('old_snapshots', snap(2)) && !pv.items.some((i: any) => i.path === snap(1) || i.path === snap(3)), 'old snapshot of a superseded version listed; latest and approval-bound versions protected');
  assert(has('tool_leftovers', 'out/left.json') && !pv.items.some((i: any) => i.path === 'docs/a.txt'), 'failed tool output listed; current artifact file protected');
  assert(has('references', '.agent-hub/references') && has('hub_orphans', 'f'.repeat(64)), 'reference cache and orphan hub blobs listed');
  const done = await api('POST', '/api/storage/cleanup', { previewId: pv.id });
  assert(done.deleted >= 4 && !existsSync(join(cl.wd, ...snap(2).split('/'))) && existsSync(join(cl.wd, ...snap(1).split('/'))) && existsSync(join(cl.wd, ...snap(3).split('/'))), 'cleanup removed only the listed files');
  assert(!existsSync(join(cl.wd, 'out', 'left.json')) && !existsSync(orphan) && existsSync(f), 'leftovers and orphans removed; current files kept');
  const dl = await fetch(`${BASE}/artifacts/${art.id}/versions/2/file`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert(dl.status === 200 && (await dl.text()) === 'v2', 'the superseded version is still downloadable (hub copy)');
  assert((await call('POST', '/api/storage/cleanup', { previewId: pv.id })).status === 410, 'a preview is applied only once');

  // ============================================================ isolation
  console.log('\n  isolation');
  const leftExec = left;
  const x = noop;
  assert((await tool(x.exe, 'get_artifact', { artifactId: art.id })).isError, 'agent cannot read another project’s artifact');
  assert((await tool(x.exe, 'create_artifact_version', { artifactId: art.id })).isError, 'agent cannot version another project’s artifact');
  assert((await tool(x.exe, 'get_tool_execution', { execution_id: leftExec })).isError && (await tool(x.exe, 'cancel_tool_execution', { execution_id: leftExec })).isError, 'agent cannot see or cancel another project’s tool runs');
  assert((await tool(x.arch, 'review_task', { taskId: ct, decision: 'APPROVED', assessment: 'x' })).isError, 'architect cannot review another project’s task');
  assert((await tool(x.exe, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: `../${cl.wd.split(/[\\/]/).pop()}/docs/a.txt` } })).isError, 'tool paths cannot reach another project');
  const pending = (await state(cl.id)).approvals[0];
  assert(pending && (await call('POST', `/api/approvals/${pending.id}`, { decision: 'approved' }, x.arch)).status === 401, 'agents cannot resolve approvals');

  // ============================================================ diagnostics
  console.log('\n  diagnostics');
  await api('PUT', '/api/settings/providers/claude', { apiKey: 'sk-ant-test-secret-1234567890' });
  await api('PUT', '/api/settings/elevenlabs', { apiKey: 'el-secret-value-abcdef123456' });
  await api('PATCH', `/api/projects/${tech.id}/agents/claude`, { maxRuns: 1 });
  await api('POST', `/api/projects/${tech.id}/agents/gpt/wake`);
  const diag = await api('GET', '/api/diagnostics');
  assert(diag.hub && diag.runner.online && diag.tools.length && diag.storage.projects.length && diag.backup && diag.limits.paid, 'diagnostics: hub, runner, tools, storage, backups, limits');
  assert(diag.errors.turns.some((e: any) => e.failure.kind === 'cli_auth') && diag.errors.tools.some((e: any) => e.id === left), 'diagnostics: classified turn failures and failed tool runs');
  const report = await fetch(`${BASE}/api/diagnostics/report`, { headers: { authorization: `Bearer ${ADMIN}` } });
  const rtext = await report.text();
  const agentTokens = (await api('GET', `/api/runner/projects/${crash.id}/agents`)).map((a: any) => a.token);
  assert(/attachment/.test(report.headers.get('content-disposition') ?? '') && rtext.includes('"problems"'), 'report exported as a file');
  assert(![ADMIN, RUNNER_TOKEN, 'sk-ant-test-secret-1234567890', 'el-secret-value-abcdef123456', ...agentTokens].some((s) => rtext.includes(s)), 'report contains no admin / runner / agent tokens or API keys');

  console.log('\nRELIABILITY FLOW OK');
} catch (e) {
  console.error('\nRELIABILITY FLOW FAILED:', e);
  process.exitCode = 1;
  try {
    for (const p of await api('GET', '/api/projects')) {
      const s = await state(p.id);
      console.error(`--- ${p.name} [${p.status}] tasks: ${s.tasks.map((t: any) => t.status).join(',')}`);
      for (const a of s.agents) console.error(`  ${a.name} ${a.state} fail=${a.failCount} retry=${a.retryAt} runs=${a.runCount} ${a.pausedReason}`);
      for (const r of s.runs.slice(-8)) console.error(`  run ${r.agent} ${r.status} ${r.reason.slice(0, 120)}`);
    }
  } catch {}
} finally {
  runner.stop();
  hub?.kill();
  setTimeout(() => process.exit(), 500);
}
