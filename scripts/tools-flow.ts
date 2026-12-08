// Production tools: registry, MCP, runner execution (queue, limits, timeouts, cancel, restart recovery),
// artifacts and workflow integration. Local mock tools + real ffprobe/ffmpeg, no paid APIs.
//   npx tsx scripts/tools-flow.ts
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';
import { expandArgs, validateParams } from '../apps/hub/src/tools.ts';

const PORT = 9500 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'tools-admin-token-xyz';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-tools-'));
const LOG = join(dir, 'mock.log');
process.env.MOCK_LOG = LOG;
const MOCK_TOOL = resolve('scripts/mock-tool.mjs');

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
  if (j.error) return { text: String(j.error.message), isError: true };
  return { text: j.result.content[0].text as string, isError: !!j.result.isError };
};
const txId = (s: string) => s.match(/tx_\w+/)?.[0] ?? '';
const exec = (id: string) => api('GET', `/api/tool-executions/${id}`);
const waitExec = (id: string, statuses: string[], ms?: number) => until(async () => {
  const e = await exec(id);
  return statuses.includes(e.status) && e;
}, `${id} → ${statuses}`, ms);
const state = (pid: string) => api('GET', `/api/projects/${pid}`);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const mockLog = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

let hub: ChildProcess;
const startHub = async () => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
};
const mkRunner = () => new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
let runner = mkRunner();

const mockDef = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Mock ${id}`,
  description: 'test tool',
  command: process.execPath,
  args: [MOCK_TOOL, '--mode', '{mode}', '--out', '{output}', { if: 'text', args: ['--text', '{text}'] }, { if: 'seconds', args: ['--seconds', '{seconds}'] }, { if: 'pidfile', args: ['--pidfile', '{pidfile}'] }],
  params: [
    { name: 'mode', type: 'enum', enum: ['ok', 'echo', 'fail', 'sleep', 'env', 'nooutput'], required: true },
    { name: 'output', type: 'output_path', required: true, description: 'result file' },
    { name: 'text', type: 'string', required: false },
    { name: 'seconds', type: 'integer', required: false, min: 1, max: 120 },
    { name: 'pidfile', type: 'output_path', required: false },
  ],
  outputs: [{ path: '{output}', type: 'TEXT', register: true, required: true }],
  timeoutSec: 60,
  roles: ['executor'],
  progress: 'lines',
  ...extra,
});

try {
  // ============================================================ unit
  console.log('\n  argument templates');
  const t0: any = { params: mockDef('x').params };
  const vals = validateParams(t0, { mode: 'echo', output: 'out/a.txt', text: 'a; rm -rf / & echo $(x)' });
  const argv = expandArgs(mockDef('x').args as any, vals);
  assert(argv.includes('a; rm -rf / & echo $(x)') && !argv.includes('--seconds'), 'values stay single argv entries; optional groups dropped');
  for (const bad of [{ output: '../x' }, { output: 'C:/Windows/x' }, { output: '/etc/passwd' }, { output: '.git/config' }, { mode: 'rm' }, { seconds: 'abc' }, { seconds: 500 }, { extra: 1 }]) {
    let threw = false;
    try {
      validateParams(t0, { mode: 'ok', output: 'a.txt', ...bad });
    } catch {
      threw = true;
    }
    assert(threw, `rejected: ${JSON.stringify(bad)}`);
  }

  await startHub();
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // ============================================================ registry
  console.log('\n  registry');
  let tools = await api('GET', '/api/production-tools');
  assert(['ffprobe', 'ffmpeg_frames', 'ffmpeg_contact_sheet', 'ffmpeg_preview', 'elevenlabs_tts'].every((id) => tools.some((t: any) => t.id === id && t.builtin)), 'built-in tools: FFprobe, FFmpeg (frames, contact sheet, preview), ElevenLabs');
  tools = await until(async () => {
    const l = await api('GET', '/api/production-tools');
    return l.every((t: any) => t.availability !== 'unknown') && l;
  }, 'availability');
  assert(tools.find((t: any) => t.id === 'ffprobe').availability === 'available' && tools.find((t: any) => t.id === 'elevenlabs_tts').availability === 'unavailable', 'runner reports availability (ffprobe found; ElevenLabs disabled in Settings)');
  for (const d of [mockDef('mock'), mockDef('mock_gpu', { resources: { gpu: true, heavy: false } }), mockDef('mock_arch', { roles: ['architect'] }), mockDef('mock_paid', { paid: true })]) await api('POST', '/api/production-tools', d);
  assert((await call('POST', '/api/production-tools', mockDef('bad', { command: 'C:/x/run.bat' }))).status === 400, '.bat/.cmd commands rejected (would need a shell)');
  assert((await call('POST', '/api/production-tools', mockDef('bad2', { args: ['{nope}'] }))).status === 400, 'arguments must reference declared params');
  assert((await call('POST', '/api/production-tools', mockDef('Bad Id'))).status === 400, 'tool id validated');
  const { project } = await api('POST', '/api/projects', { name: 'Tools', kind: 'production', autonomy: 'auto', goal: '[noop] tools' });
  const P = project.id;
  await until(async () => (await state(P)).project.repoPath, 'workdir');
  const wd = (await state(P)).project.repoPath;
  const agents = await api('GET', `/api/runner/projects/${P}/agents`);
  const ARCH = agents.find((a: any) => a.role === 'architect').token;
  const EXE = agents.find((a: any) => a.role === 'executor').token;
  assert((await call('POST', '/api/production-tools', mockDef('agent_tool'), EXE)).status === 401, 'registration is admin-only (agent token rejected)');
  await until(async () => (await api('GET', '/api/production-tools/mock')).availability === 'available', 'mock available');
  await api('PATCH', `/api/projects/${P}`, { status: 'running' });

  // ============================================================ MCP
  console.log('\n  MCP');
  const list = await tool(EXE, 'list_production_tools');
  assert(list.text.includes('mock —') && list.text.includes('ffprobe') && !list.text.includes('mock_arch'), 'list_production_tools: only tools allowed for the role');
  const desc = await tool(EXE, 'get_production_tool', { tool_id: 'mock' });
  assert(desc.text.includes('- mode (enum, required, one of ok|echo|fail|sleep|env|nooutput)') && desc.text.includes('{output} → TEXT'), 'get_production_tool: typed params and outputs');
  assert((await tool(EXE, 'run_production_tool', { tool_id: 'mock_arch', params: {} })).isError, 'role not allowed → refused');

  const task = (await tool(ARCH, 'create_task', { title: 'Сделать файл', description: 'x' })).text.match(/t_\w+/)![0];
  const weird = `a; echo PWNED & del x | $(rm -rf /) "q" 'z' %PATH% \`id\``;
  const t1 = Date.now();
  const r1 = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'echo', output: 'out/echo.json', text: weird }, task_id: task });
  assert(!r1.isError && /Queued tx_/.test(r1.text) && Date.now() - t1 < 2000, 'run_production_tool returns at once (asynchronous)');
  const e1 = await waitExec(txId(r1.text), ['COMPLETED', 'FAILED']);
  const echoed = JSON.parse(readFileSync(join(wd, 'out', 'echo.json'), 'utf8')).argv;
  assert(e1.status === 'COMPLETED' && echoed[echoed.indexOf('--text') + 1] === weird, 'parameters passed exactly, as one argument — no shell interpolation');
  assert(e1.artifacts.length === 1 && e1.artifacts[0].path === 'out/echo.json' && e1.taskId === task, 'output registered as an artifact, linked to the task');
  let S = await state(P);
  const art = S.artifacts.find((a: any) => a.path === 'out/echo.json');
  assert(art && art.taskId === task && art.type === 'TEXT' && !S.reviews.length && S.tasks.find((t: any) => t.id === task).status !== 'done', 'result is NOT approved automatically (no review, task still open)');
  await until(async () => (await state(P)).runs.some((r: any) => r.agent === 'claude' && r.reason.includes(e1.id)), 'agent woken');
  assert(true, 'requesting agent woken by the completion event (no polling)');
  const g = await tool(EXE, 'get_tool_execution', { execution_id: e1.id });
  assert(g.text.includes('COMPLETED') && g.text.includes('out/echo.json →'), 'get_tool_execution: status, artifacts, log');

  // progress
  const rp = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/ok.txt' } });
  const ep = await waitExec(txId(rp.text), ['COMPLETED']);
  assert(ep.progress === 1 && ep.log.includes('step 0.5') && !ep.log.includes('PROGRESS'), 'progress parsed from the tool output; stdout/stderr logged');

  // duplicates
  console.log('\n  duplicates');
  const d1 = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 2, output: 'out/dup.txt' } });
  const d2 = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { output: 'out/dup.txt', seconds: 2, mode: 'sleep' } });
  assert(txId(d1.text) && d2.text.includes('already exists') && d2.text.includes(txId(d1.text)), 'identical run while active → the existing execution');
  await waitExec(txId(d1.text), ['COMPLETED']);
  const d3 = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 2, output: 'out/dup.txt' } });
  assert(d3.text.includes('already exists') && d3.text.includes('COMPLETED'), 'identical completed run → returned, not re-run');
  const d4 = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 2, output: 'out/dup.txt' }, rerun: true });
  assert(/Queued tx_/.test(d4.text) && txId(d4.text) !== txId(d1.text), 'rerun: true starts a new execution');
  await waitExec(txId(d4.text), ['COMPLETED']);
  const claimTwice = await call('POST', `/api/runner/tool-executions/${txId(d4.text)}/start`);
  assert(claimTwice.status === 409, 'an execution cannot be started twice');

  // errors
  console.log('\n  errors');
  const ef = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'fail', output: 'out/f.txt' } })).text), ['FAILED', 'COMPLETED']);
  assert(ef.status === 'FAILED' && ef.exitCode === 3 && ef.error.includes('boom'), 'non-zero exit → FAILED with exit code and stderr');
  const en = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'nooutput', output: 'out/none.txt' } })).text), ['FAILED', 'COMPLETED']);
  assert(en.status === 'FAILED' && en.error.includes('out/none.txt'), 'missing expected output → FAILED');
  const ei = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffprobe', params: { input: 'no/such.mp4' } })).text), ['FAILED', 'COMPLETED']);
  assert(ei.status === 'FAILED' && ei.error.includes('не найден'), 'missing input file → FAILED before start');
  for (const [params, why] of [
    [{ mode: 'ok', output: '../escape.txt' }, 'path outside the project'],
    [{ mode: 'ok', output: 'C:/Windows/evil.txt' }, 'absolute path'],
    [{ mode: 'ok', output: '.agent-hub/x.txt' }, 'service directory'],
    [{ mode: 'ok' }, 'missing required param'],
    [{ mode: 'ok', output: 'a.txt', seconds: 'x' }, 'wrong type'],
    [{ mode: 'ok', output: 'a.txt', shell: 'x' }, 'unknown param'],
  ] as const) {
    assert((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params })).isError, `refused before queuing: ${why}`);
  }
  // symlink escape (checked on the runner after resolving links)
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', join(wd, 'link-out'), dir], { stdio: 'ignore' });
    const es = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'link-out/x.txt' } })).text), ['FAILED', 'COMPLETED']);
    assert(es.status === 'FAILED' && es.error.includes('ссылк') && !existsSync(join(dir, 'x.txt')), 'output through a junction/symlink leaving the project → FAILED, nothing written');
  } catch (e) {
    if (String(e).includes('ASSERT')) throw e;
    console.log('  (junction test skipped)');
  }
  await api('PUT', '/api/production-tools/mock_arch', { enabled: false });
  assert((await tool(ARCH, 'run_production_tool', { tool_id: 'mock_arch', params: { mode: 'ok', output: 'a.txt' } })).isError, 'disabled tool → refused');

  // timeout & cancel (process trees)
  console.log('\n  timeout & cancel');
  await api('PUT', '/api/production-tools/mock', { timeoutSec: 2 });
  const et = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 30, output: 'out/t.txt', pidfile: 'pids/t.json' } })).text), ['FAILED', 'COMPLETED'], 30_000);
  const tp = JSON.parse(readFileSync(join(wd, 'pids', 't.json'), 'utf8'));
  await sleep(500);
  assert(et.status === 'FAILED' && et.error.includes('таймаут') && !alive(tp.self) && !alive(tp.child), 'timeout → FAILED; the process and its child are killed');
  await api('PUT', '/api/production-tools/mock', { timeoutSec: 60 });
  const rc = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 30, output: 'out/c.txt', pidfile: 'pids/c.json' } });
  await waitExec(txId(rc.text), ['RUNNING']);
  await until(async () => existsSync(join(wd, 'pids', 'c.json')), 'pidfile');
  const cp = JSON.parse(readFileSync(join(wd, 'pids', 'c.json'), 'utf8'));
  const cc = await tool(EXE, 'cancel_tool_execution', { execution_id: txId(rc.text) });
  const ec = await waitExec(txId(rc.text), ['CANCELLED', 'FAILED', 'COMPLETED']);
  await sleep(500);
  assert(!cc.isError && ec.status === 'CANCELLED' && !alive(cp.self) && !alive(cp.child), 'cancel_tool_execution → CANCELLED; process tree stopped');
  const queuedCancel = await api('POST', `/api/projects/${P}/tool-executions`, { toolId: 'mock_gpu', params: { mode: 'sleep', seconds: 1, output: 'out/qc.txt' } });
  await api('POST', `/api/tool-executions/${queuedCancel.execution.id}/cancel`);
  assert((await exec(queuedCancel.execution.id)).status === 'CANCELLED', 'user cancels from the UI (REST)');

  // concurrency
  console.log('\n  resource limits');
  const gpuIds = [];
  for (let i = 0; i < 3; i++) gpuIds.push(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock_gpu', params: { mode: 'sleep', seconds: 2, output: `out/gpu${i}.txt` } })).text));
  const light = [];
  for (let i = 0; i < 2; i++) light.push(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 2, output: `out/light${i}.txt` } })).text));
  const gpus = await Promise.all(gpuIds.map((id) => waitExec(id, ['COMPLETED'], 60_000)));
  const lights = await Promise.all(light.map((id) => waitExec(id, ['COMPLETED'], 60_000)));
  // Real process start/end written by the mock tool (hub timestamps include queueing and registration).
  const span = (e: any) => {
    const j = JSON.parse(readFileSync(join(wd, ...String(e.params.output).split('/')), 'utf8'));
    return [j.start, j.end];
  };
  const overlap = (a: any, b: any) => span(a)[0] < span(b)[1] && span(b)[0] < span(a)[1];
  assert(!overlap(gpus[0], gpus[1]) && !overlap(gpus[1], gpus[2]) && !overlap(gpus[0], gpus[2]), 'at most one GPU operation at a time (default limit)');
  assert(overlap(lights[0], lights[1]), 'non-GPU operations run in parallel');

  // secrets
  console.log('\n  secrets');
  await api('PUT', '/api/settings/elevenlabs', { apiKey: 'sk_secret_value_123456', enabled: false });
  const ee = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'env', output: 'out/env.txt' } })).text), ['COMPLETED']);
  const envOut = readFileSync(join(wd, 'out', 'env.txt'), 'utf8');
  assert(!envOut.includes(ADMIN) && !envOut.includes(RUNNER_TOKEN) && !envOut.includes('sk_secret_value_123456') && !envOut.includes('HUB_ADMIN_TOKEN'), 'tool processes get a minimal environment (no hub token, no keys)');
  await sleep(1500); // runner refreshes its secret list on settings.updated
  const er = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/s.txt', text: 'x' } })).text), ['COMPLETED']);
  const leak = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'echo', output: 'out/leak.json', text: `key=sk_secret_value_123456 token=${RUNNER_TOKEN}` } })).text), ['COMPLETED']);
  const leakLog = (await exec(leak.id)).log;
  assert(er && !leakLog.includes('sk_secret_value_123456') && !leakLog.includes(RUNNER_TOKEN) && leakLog.includes('***'), 'secrets are masked in logs sent to the hub');
  // (the params line echoes what the agent itself sent; everything produced by the runner must be masked)
  const mcpText =
    (await tool(EXE, 'get_tool_execution', { execution_id: leak.id })).text.split('\n').filter((l) => !l.startsWith('params:')).join('\n') +
    (await tool(EXE, 'get_tool_execution', { execution_id: ee.id })).text +
    (await tool(EXE, 'get_production_tool', { tool_id: 'elevenlabs_tts' })).text;
  assert(!mcpText.includes('sk_secret_value_123456') && !mcpText.includes(ADMIN), 'no secrets in MCP responses');

  // paid
  console.log('\n  paid operations');
  assert((await tool(EXE, 'run_production_tool', { tool_id: 'elevenlabs_tts', params: { text: 'привет', output: 'audio/a.mp3' } })).isError, 'ElevenLabs disabled in Settings → paid TTS refused');
  const { project: M } = await api('POST', '/api/projects', { name: 'Manual', kind: 'production', autonomy: 'manual', goal: '[noop] m' });
  await until(async () => (await state(M.id)).project.repoPath, 'workdir M');
  const MEXE = (await api('GET', `/api/runner/projects/${M.id}/agents`)).find((a: any) => a.role === 'executor').token;
  await api('PUT', '/api/settings/limits', { paidApproval: 'always' });
  const pr = await tool(MEXE, 'run_production_tool', { tool_id: 'mock_paid', params: { mode: 'ok', output: 'out/paid.txt' } });
  assert(pr.text.includes('waiting for the user'), 'policy "always": a paid run waits for permission');
  await sleep(1500);
  let pe = await exec(txId(pr.text));
  const ap = (await state(M.id)).approvals.find((a: any) => a.kind === 'tool' && a.status === 'pending');
  assert(pe.status === 'QUEUED' && pe.awaitingApproval && ap && ap.toolExecutionId === pe.id, 'nothing runs; an approval (existing approvals) is pending');
  await api('POST', `/api/approvals/${ap.id}`, { decision: 'approved', response: 'ok' });
  pe = await waitExec(pe.id, ['COMPLETED']);
  assert(pe.status === 'COMPLETED', 'after approval the paid run executes');
  const pr2 = await tool(MEXE, 'run_production_tool', { tool_id: 'mock_paid', params: { mode: 'ok', output: 'out/paid2.txt' } });
  const ap2 = (await state(M.id)).approvals.find((a: any) => a.kind === 'tool' && a.status === 'pending');
  await api('POST', `/api/approvals/${ap2.id}`, { decision: 'rejected', response: 'дорого' });
  assert((await exec(txId(pr2.text))).status === 'CANCELLED', 'rejected → CANCELLED');
  // Daily limit, independent of the autonomy mode (project P runs in "auto").
  await api('PUT', '/api/settings/limits', { paidApproval: 'over_limit', paidRunsPerDay: 2 });
  const p3 = await tool(EXE, 'run_production_tool', { tool_id: 'mock_paid', params: { mode: 'ok', output: 'out/paid3.txt' } });
  assert(/Queued tx_/.test(p3.text) && !p3.text.includes('waiting'), 'policy "over_limit": within the daily limit a paid run starts without approval');
  await waitExec(txId(p3.text), ['COMPLETED']);
  const p4 = await tool(EXE, 'run_production_tool', { tool_id: 'mock_paid', params: { mode: 'ok', output: 'out/paid4.txt' } });
  const ap4 = (await state(P)).approvals.find((a: any) => a.kind === 'tool' && a.status === 'pending');
  assert(p4.text.includes('waiting for the user') && ap4?.details.includes('дневной лимит'), 'daily paid limit reached → paused for approval with the reason, even in auto mode');
  await api('POST', `/api/approvals/${ap4.id}`, { decision: 'rejected', response: 'хватит' });
  await api('PUT', '/api/settings/limits', { paidRunsPerDay: 20 });

  // real ffprobe / ffmpeg
  console.log('\n  FFprobe / FFmpeg adapters');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine=duration=4', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(wd, 'clip.mp4')]);
  const fp = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffprobe', params: { input: 'clip.mp4', output: 'media-info/clip.json' } })).text), ['COMPLETED', 'FAILED']);
  const info = JSON.parse(readFileSync(join(wd, 'media-info', 'clip.json'), 'utf8'));
  assert(fp.status === 'COMPLETED' && info.streams.some((s: any) => s.width === 320) && fp.artifacts[0]?.path === 'media-info/clip.json', 'ffprobe: JSON report saved and registered (METADATA)');
  const fp2 = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffprobe', params: { input: 'clip.mp4' } })).text), ['COMPLETED', 'FAILED']);
  assert(fp2.result.includes('"codec_type": "audio"') && !fp2.artifacts.length, 'ffprobe without output: JSON returned in the result');
  const ff = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffmpeg_frames', params: { input: 'clip.mp4', out_dir: 'frames/clip', fps: 1 } })).text), ['COMPLETED', 'FAILED']);
  assert(ff.status === 'COMPLETED' && ff.outputs.length >= 4 && ff.outputs.every((o: any) => /^frames\/clip\/frame_\d{4}\.png$/.test(o.path)) && !ff.artifacts.length && ff.progress === 1, 'ffmpeg frames: extracted, progress reported, not registered by default');
  const cs = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffmpeg_contact_sheet', params: { input: 'clip.mp4', output: 'previews/sheet.png', columns: 2, rows: 2, width: 160 } })).text), ['COMPLETED', 'FAILED']);
  const dims = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(wd, 'previews', 'sheet.png')]).toString().trim();
  assert(cs.status === 'COMPLETED' && dims === '320,180' && cs.artifacts[0]?.path === 'previews/sheet.png', `ffmpeg contact sheet: 2×2 grid (${dims}) registered`);
  const pv = await waitExec(txId((await tool(EXE, 'run_production_tool', { tool_id: 'ffmpeg_preview', params: { input: 'clip.mp4', output: 'previews/clip-120p.mp4', height: 120 } })).text), ['COMPLETED', 'FAILED']);
  const pvh = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=height', '-of', 'csv=p=0', join(wd, 'previews', 'clip-120p.mp4')]).toString().trim();
  assert(pv.status === 'COMPLETED' && pvh === '120' && pv.artifacts[0]?.path === 'previews/clip-120p.mp4', 'ffmpeg preview: scaled MP4 registered (VIDEO)');

  // restart recovery
  console.log('\n  restart recovery');
  const hr = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 5, output: 'out/hubrestart.txt' } });
  await waitExec(txId(hr.text), ['RUNNING']);
  hub.kill();
  await sleep(1000);
  await startHub();
  const ehr = await waitExec(txId(hr.text), ['COMPLETED', 'FAILED', 'INTERRUPTED'], 60_000);
  assert(ehr.status === 'COMPLETED' && ehr.artifacts.length === 1, 'hub restart during a run: the run continues and its result is recorded');
  runner.stop();
  await until(async () => !(await api('GET', '/api/settings')).runner.online, 'runner offline', 20_000);
  const lost = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/lost.txt' } });
  const waiting = await tool(EXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/waiting.txt' } });
  await api('POST', `/api/runner/tool-executions/${txId(lost.text)}/start`); // a runner claimed it and died
  hub.kill();
  await sleep(800);
  await startHub();
  assert((await exec(txId(lost.text))).status === 'RUNNING' && (await exec(txId(waiting.text))).status === 'QUEUED', 'state persisted in SQLite across a hub restart');
  runner = mkRunner();
  await runner.start();
  const elost = await waitExec(txId(lost.text), ['INTERRUPTED', 'COMPLETED', 'FAILED']);
  const ewait = await waitExec(txId(waiting.text), ['COMPLETED', 'FAILED']);
  assert(elost.status === 'INTERRUPTED' && ewait.status === 'COMPLETED', 'runner restart: lost run → INTERRUPTED, queued run executed');

  // workflow
  console.log('\n  workflow integration');
  const T = await api('POST', '/api/workflow-templates', { name: 'Tools WF', stages: [{ key: 'm', name: 'Media', outputs: ['TEXT: out/wf-*.txt'], requiresApproval: true }] });
  const { project: W } = await api('POST', '/api/projects', { name: 'Tools WF', kind: 'production', autonomy: 'auto', goal: '[noop] wf', workflowTemplateId: T.id });
  await until(async () => (await state(W.id)).project.repoPath, 'workdir W');
  const wa = await api('GET', `/api/runner/projects/${W.id}/agents`);
  const WARCH = wa.find((a: any) => a.role === 'architect').token;
  const WEXE = wa.find((a: any) => a.role === 'executor').token;
  assert((await tool(WEXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/early.txt' } })).isError, 'no tool runs while the workflow has not started');
  await api('POST', `/api/projects/${W.id}/workflow/start`);
  const wt1 = (await tool(WARCH, 'create_task', { title: 'Медиа', description: 'x' })).text.match(/t_\w+/)![0];
  const old = await tool(WEXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'sleep', seconds: 6, output: 'out/wf-old.txt' }, task_id: wt1 });
  const quick = await waitExec(txId((await tool(WEXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/wf-1.txt' }, task_id: wt1 })).text), ['COMPLETED']);
  const stage1 = (await state(W.id)).workflow.stages[0];
  assert(quick.stageId === stage1.id && quick.stageAttempt === 1 && quick.artifacts.length === 1, 'run linked to the project, task and current stage attempt');
  await tool(WEXE, 'claim_task', { taskId: wt1 });
  await tool(WEXE, 'submit_for_review', { taskId: wt1, summary: 's', files: ['out/wf-1.txt'] });
  await tool(WARCH, 'review_task', { taskId: wt1, decision: 'APPROVED', assessment: 'ok' });
  const cs1 = await tool(WARCH, 'complete_stage', { summary: 'готово' });
  assert(!cs1.isError && (await state(W.id)).workflow.stages[0].status === 'WAITING_APPROVAL', 'stage reached its gate through the normal review (tool output not auto-approved)');
  assert((await tool(WEXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/gate.txt' } })).isError, 'no tool runs while the stage waits for approval');
  await api('POST', `/api/workflow/stages/${stage1.id}/decision`, { decision: 'changes', comment: 'ещё раз' });
  const eold = await waitExec(txId(old.text), ['COMPLETED', 'FAILED'], 30_000);
  const st2 = (await state(W.id)).workflow.stages[0];
  assert(eold.stale && !eold.artifacts.length && st2.status === 'RUNNING' && st2.attempt === 2, 'run from the superseded attempt: marked stale, outputs not registered, new attempt untouched');
  await sleep(1500);
  assert(!(await state(W.id)).runs.some((r: any) => r.reason.includes(eold.id)), 'nobody is woken for a stale run');
  const wt2 = (await tool(WARCH, 'create_task', { title: 'Медиа v2', description: 'x' })).text.match(/t_\w+/)![0];
  const fresh = await waitExec(txId((await tool(WEXE, 'run_production_tool', { tool_id: 'mock', params: { mode: 'ok', output: 'out/wf-2.txt' }, task_id: wt2 })).text), ['COMPLETED']);
  assert(fresh.stageAttempt === 2 && fresh.artifacts.length === 1 && !fresh.stale, 'a run in the new attempt is recorded normally');

  // ============================================================ UI
  console.log('\n  UI (headless Chrome)');
  const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const cport = 9450 + Math.floor(Math.random() * 300);
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${cport}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'tools-chrome-'))}`, '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  try {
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
    const waitJs = (expr: string, what: string) => until(() => js(`return ${expr}`), what, 20_000);
    const shot = async (name: string) => {
      if (process.env.TOOLS_SHOTS) writeFileSync(join(process.env.TOOLS_SHOTS, name + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    };
    await cdp('Runtime.enable');
    await cdp('Page.navigate', { url: BASE });
    await sleep(1000);
    await js(`localStorage.setItem('agent-hub.auth', JSON.stringify({ hubUrl: '', token: ${JSON.stringify(ADMIN)} })); location.hash = '#tools'; location.reload();`);
    await sleep(1500);
    await waitJs(`document.querySelectorAll('.exec').length > 10`, 'executions list');
    const longRun = await api('POST', `/api/projects/${P}/tool-executions`, { toolId: 'mock', params: { mode: 'sleep', seconds: 30, output: 'out/ui.txt' } });
    await waitExec(longRun.execution.id, ['RUNNING']);
    await waitJs(`[...document.querySelectorAll('.exec.RUNNING')].length === 1`, 'running row');
    await sleep(2500);
    const runningRow = await js(`const r = document.querySelector('.exec.RUNNING'); return { text: r.innerText, bar: !!r.querySelector('[role=progressbar]') }`);
    assert(runningRow.text.includes('Mock mock') && /\d+ с/.test(runningRow.text) && runningRow.bar, 'active operation shown with duration and progress');
    await js(`document.querySelector('.exec.RUNNING .artifact-head').click()`);
    await waitJs(`(document.querySelector('.exec.RUNNING .tool-log')?.textContent ?? '').includes('$ ')`, 'log');
    await shot('executions');
    await js(`[...document.querySelectorAll('.exec.RUNNING button')].find((b) => b.textContent === 'Отменить').click()`);
    assert((await waitExec(longRun.execution.id, ['CANCELLED'])).status === 'CANCELLED', 'cancel from the UI stops the running operation');
    await waitJs(`!!document.querySelector('.exec.CANCELLED') && !document.querySelector('.exec.RUNNING')`, 'cancelled row');
    const hist = await js(`return { failed: document.querySelectorAll('.exec.FAILED').length, done: document.querySelectorAll('.exec.COMPLETED').length }`);
    assert(hist.failed > 0 && hist.done > 5, 'history with statuses');
    await js(`[...document.querySelectorAll('.tools-view [role=tab]')].find((b) => b.textContent === 'Инструменты').click()`);
    await waitJs(`document.querySelectorAll('.profile-item').length >= 9`, 'registry');
    const reg = await js(`return document.querySelector('.tools-view').innerText`);
    assert(reg.includes('FFprobe') && reg.includes('доступен') && reg.includes('недоступен') && reg.includes('GPU-задач'), 'registry: tools, availability, limits');
    await js(`[...document.querySelectorAll('.profile-item')].find((b) => b.textContent.includes('Mock mock_gpu')).click()`);
    await waitJs(`!!document.querySelector('.profile-editor textarea.mono')`, 'editor');
    await shot('registry');
    assert(pageErrors.length === 0, 'no JavaScript errors in the UI');
    ws.close();
  } finally {
    chrome.kill();
  }

  console.log('\nTOOLS FLOW OK');
} catch (e) {
  console.error('\nTOOLS FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub?.kill();
  setTimeout(() => process.exit(), 500);
}
