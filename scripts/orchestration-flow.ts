// Orchestration efficiency, iteration 1: synchronous wait for production tools, dropping redundant wake reasons,
// per-run token telemetry. No real model: the runner uses scripts/noop-agent.mjs; agent turns are opened /
// closed through the runner API where a running turn is needed.
//   npx tsx scripts/orchestration-flow.ts
import assert0 from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';
import { usageCollector } from '../packages/runner/src/usage.ts';

const PORT = 9950 + Math.floor(Math.random() * 40);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'orch-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-orch-'));
const MOCK_TOOL = resolve('scripts/mock-tool.mjs');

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
    await sleep(200);
  }
  throw new Error('timeout waiting for ' + what);
}

// ================================================================ telemetry parser (no hub)
console.log('\n  usage collector');
{
  const c = usageCollector('claude');
  for (const l of [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', model: 'claude-sonnet-5-5', content: [] } }),
    JSON.stringify({ type: 'result', duration_ms: 4200, total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { a: { inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 300, cacheReadInputTokens: 4000, costUSD: 0.12 }, b: { inputTokens: 5, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 100, costUSD: 0.01 } } }),
  ])
    c.feed(l);
  const u = c.result()!;
  assert0.deepEqual([u.inputTokens, u.outputTokens, u.cacheCreationTokens, u.cacheReadTokens, u.requests, u.durationMs, u.model], [15, 21, 300, 4100, 2, 4200, 'claude-sonnet-5-5']);
  assert(Math.abs((u.costUsd ?? 0) - 0.13) < 1e-9, 'Claude: per-model totals summed, distinct API responses counted, CLI cost and duration kept');
  const c2 = usageCollector('claude');
  c2.feed(JSON.stringify({ type: 'result', usage: { input_tokens: 7, output_tokens: 8 } }));
  const u2 = c2.result()!;
  assert(u2.inputTokens === 7 && u2.cacheCreationTokens === null && u2.cacheReadTokens === null && u2.costUsd === null && u2.requests === null, 'missing values stay null (not 0)');
  const x = usageCollector('codex');
  x.feed(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } }));
  const ux = x.result()!;
  assert(ux.inputTokens === 200 && ux.cacheReadTokens === 800 && ux.outputTokens === 50 && ux.cacheCreationTokens === null && ux.requests === null && ux.costUsd === null, 'Codex: uncached input + cache read; cache write, requests and cost not available');
  const none = usageCollector('codex');
  none.feed('plain text');
  assert(none.result() === null, 'nothing reported → no usage (null), not zeros');
}

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const call = async (method: string, path: string, body?: unknown, token = tokenFor(path)) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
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
const tool = async (token: string, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  const res = ((await r.json()) as any).result;
  return { text: res.content[0].text as string, isError: !!res.isError };
};
const st = (pid: string) => api('GET', `/api/projects/${pid}`);
const toolMsgs = async (pid: string, to: string) => (await st(pid)).messages.filter((m: any) => m.from === 'system' && m.to === to && /Tool execution/.test(m.body));
const startTurn = async (pid: string, agent: string) => (await api('POST', '/api/runner/runs', { projectId: pid, agent, reason: 'test turn' })).run;
const endTurn = (id: string) => api('POST', `/api/runner/runs/${id}/finish`, { status: 'ok' });

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');
  const mock = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Mock ${id}`,
    description: 'test',
    command: process.execPath,
    args: [MOCK_TOOL, '--mode', '{mode}', '--out', '{output}', { if: 'seconds', args: ['--seconds', '{seconds}'] }],
    params: [
      { name: 'mode', type: 'enum', enum: ['ok', 'sleep'], required: true },
      { name: 'output', type: 'output_path', required: true },
      { name: 'seconds', type: 'integer', required: false, min: 1, max: 60 },
    ],
    outputs: [{ path: '{output}', type: 'TEXT', register: true, required: true }],
    timeoutSec: 60,
    roles: ['executor'],
    progress: 'none',
    ...extra,
  });
  await api('POST', '/api/production-tools', mock('quick'));
  await api('POST', '/api/production-tools', mock('paid_quick', { paid: true }));

  // ================================================================ 1. synchronous wait
  console.log('\n  synchronous wait for production tools');
  const project = (await api('POST', '/api/projects', { name: 'Orch', kind: 'production', autonomy: 'auto', goal: 'x' })).project;
  const P = project.id;
  await until(async () => (await st(P)).project.repoPath, 'workdir');
  const team = await api('GET', `/api/runner/projects/${P}/agents`);
  const exe = team.find((a: any) => a.role === 'executor');
  await api('PATCH', `/api/projects/${P}`, { status: 'running' });
  let turn = await startTurn(P, exe.name);

  let r = await tool(exe.token, 'run_production_tool', { tool_id: 'quick', params: { mode: 'ok', output: 'out/a.txt' }, wait_timeout_seconds: 30 });
  assert(!r.isError && /result delivered in this call/.test(r.text) && /COMPLETED/.test(r.text) && /registered artifacts: out\/a\.txt/.test(r.text), 'short tool: full result (status, outputs, artifacts) returned in the same call');
  await sleep(500);
  assert((await toolMsgs(P, exe.name)).length === 0, 'no "tool finished" message for a result already delivered');
  const agentNow = (await st(P)).agents.find((a: any) => a.name === exe.name);
  assert(agentNow.state === 'running', 'no extra wake-up queued');
  const ex = (await api('GET', `/api/tool-executions?projectId=${P}`)).filter((e: any) => e.toolId === 'quick');
  assert(ex.length === 1, 'tool executed once');

  r = await tool(exe.token, 'run_production_tool', { tool_id: 'quick', params: { mode: 'ok', output: 'out/a.txt' }, wait_timeout_seconds: 30 });
  assert(!r.isError && /already exists — not started again/.test(r.text) && /COMPLETED/.test(r.text) && (await api('GET', `/api/tool-executions?projectId=${P}`)).filter((e: any) => e.toolId === 'quick').length === 1, 'identical completed run: existing result returned, not executed again');

  console.log('\n  timeout → asynchronous mode');
  r = await tool(exe.token, 'run_production_tool', { tool_id: 'quick', params: { mode: 'sleep', seconds: 4, output: 'out/slow.txt' }, wait_timeout_seconds: 1 });
  assert(!r.isError && /still (RUNNING|QUEUED) after 1s/.test(r.text) && /not restarted/.test(r.text), 'timeout: continues asynchronously');
  await until(async () => (await toolMsgs(P, exe.name)).length === 1, 'async notification after timeout', 20_000);
  assert((await api('GET', `/api/tool-executions?projectId=${P}`)).filter((e: any) => e.params?.output === 'out/slow.txt').length === 1, 'the slow tool ran once and its result came as the usual notification');

  console.log('\n  the turn ends while waiting → result is not lost');
  const before = (await toolMsgs(P, exe.name)).length;
  const waiting = tool(exe.token, 'run_production_tool', { tool_id: 'quick', params: { mode: 'sleep', seconds: 2, output: 'out/ended.txt' }, wait_timeout_seconds: 10 });
  await sleep(500);
  await endTurn(turn.id);
  const res = await waiting;
  assert(/still/.test(res.text) || /delivered/.test(res.text), 'the waiting call returns');
  await until(async () => (await toolMsgs(P, exe.name)).length === before + 1, 'notification after the turn ended', 20_000);
  assert(true, 'turn ended before completion → normal message + wake (not swallowed)');

  console.log('\n  the call is aborted while waiting → result is not lost');
  turn = await startTurn(P, exe.name);
  const before2 = (await toolMsgs(P, exe.name)).length;
  const ac = new AbortController();
  const aborted = tool(exe.token, 'run_production_tool', { tool_id: 'quick', params: { mode: 'sleep', seconds: 2, output: 'out/aborted.txt' }, wait_timeout_seconds: 20 }, ac.signal).catch(() => 'aborted');
  await sleep(600);
  ac.abort();
  await aborted;
  await until(async () => (await toolMsgs(P, exe.name)).length === before2 + 1, 'notification after an aborted call', 20_000);
  assert(true, 'MCP call aborted → the result comes as the usual notification');

  console.log('\n  paid tools are not waited on');
  const limits = (await api('GET', '/api/settings')).limits ?? (await api('GET', '/api/settings')).settings?.limits;
  await api('PUT', '/api/settings/limits', { ...limits, paidApproval: 'always' });
  r = await tool(exe.token, 'run_production_tool', { tool_id: 'paid_quick', params: { mode: 'ok', output: 'out/paid.txt' }, wait_timeout_seconds: 30 });
  assert(!r.isError && /waiting for the user's permission/.test(r.text), 'paid tool waiting for permission: returns at once, nothing executed');
  assert((await st(P)).approvals.some((a: any) => a.kind === 'tool' && a.status === 'pending'), 'paid approval still required');
  await api('PUT', '/api/settings/limits', limits);
  await endTurn(turn.id);

  // ================================================================ 2. redundant wake reasons
  console.log('\n  redundant wake reasons');
  runner.stop(); // from here on turns are simulated through the runner API only
  const T = await api('POST', '/api/workflow-templates', { name: 'Orch WF', stages: [{ key: 's', name: 'Stage', outputs: [] }] });
  const w = (await api('POST', '/api/projects', { name: 'Orch WF', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: 'x' })).project;
  const wteam = await api('GET', `/api/runner/projects/${w.id}/agents`);
  const arch = wteam.find((a: any) => a.role === 'architect');
  await api('POST', `/api/projects/${w.id}/workflow/start`);
  const STAGE_START = 'workflow stage 1/1 "Stage" started (workflow started) — plan its tasks';
  let s = await api('POST', '/api/runner/runs', { projectId: w.id, agent: arch.name, reason: STAGE_START, reasons: [STAGE_START] });
  assert(s.run && s.reasons[0] === STAGE_START, 'no task yet → "plan its tasks" turn runs');
  const ct = await tool(arch.token, 'create_task', { title: 'Task one', description: 'x' });
  if (ct.isError) throw new Error(ct.text);
  await endTurn(s.run.id);
  s = await api('POST', '/api/runner/runs', { projectId: w.id, agent: arch.name, reason: STAGE_START, reasons: [STAGE_START, STAGE_START] });
  assert(s.run === null && s.skipped === true, 'task already created → the queued "plan its tasks" turn is skipped');
  assert((await st(w.id)).agents.find((a: any) => a.name === arch.name).state === 'idle', 'architect back to idle; nothing started');
  const runsBefore = (await st(w.id)).project.runCount;
  s = await api('POST', '/api/runner/runs', { projectId: w.id, agent: arch.name, reason: '', reasons: [STAGE_START, 'new message from human', 'new message from human', 'tool execution tx_1 finished: COMPLETED'] });
  assert(s.run && JSON.stringify(s.reasons) === JSON.stringify(['new message from human', 'tool execution tx_1 finished: COMPLETED']), 'mixed reasons: stale stage-start dropped, duplicates merged, messages and tool results kept');
  assert((await st(w.id)).project.runCount === runsBefore + 1, 'a skipped turn does not count as a run');
  await endTurn(s.run.id);
  s = await api('POST', '/api/runner/runs', { projectId: w.id, agent: arch.name, reason: 'legacy runner' });
  assert(s.run, 'older runners (no reasons list) are handled as before');
  await endTurn(s.run.id);

  // ================================================================ 3. telemetry
  console.log('\n  per-run token telemetry');
  const t1 = await startTurn(w.id, arch.name);
  await api('POST', `/api/runner/runs/${t1.id}/finish`, { status: 'ok', usage: { provider: 'codex', inputTokens: 200, outputTokens: 50, cacheCreationTokens: null, cacheReadTokens: 800, requests: null, durationMs: null, costUsd: null } });
  const exeW = wteam.find((a: any) => a.role === 'executor');
  const t2 = await startTurn(w.id, exeW.name);
  await api('POST', `/api/runner/runs/${t2.id}/finish`, { status: 'ok', usage: { provider: 'claude', inputTokens: 10, outputTokens: 20, cacheCreationTokens: 300, cacheReadTokens: 4000, requests: 3, durationMs: 5000, costUsd: 0.12, model: 'claude-sonnet-5-5' } });
  const t3 = await startTurn(w.id, exeW.name);
  await endTurn(t3.id);
  const runs = (await st(w.id)).runs;
  const r1 = runs.find((x: any) => x.id === t1.id);
  const r3 = runs.find((x: any) => x.id === t3.id);
  assert(r1.usage.cacheReadTokens === 800 && r1.usage.cacheCreationTokens === null && r1.usage.costUsd === null, 'usage stored per run; unavailable values stay null');
  assert(r3.usage === null && r1.stageId === (await st(w.id)).workflow.stages[0].id, 'run without reported usage → null; run linked to its workflow stage');
  const u = await api('GET', `/api/projects/${w.id}/usage`);
  const ua = u.byAgent.find((a: any) => a.agent === exeW.name).totals;
  assert(ua.runs >= 2 && ua.withData === 1 && ua.outputTokens === 20 && ua.cacheReadTokens === 4000 && ua.requests === 3 && Math.abs(ua.costUsd - 0.12) < 1e-9, 'totals per agent (runs with / without data counted separately)');
  const stg = u.byStage.find((x: any) => x.stage.startsWith('1.'));
  assert(stg && stg.byProvider.codex.cacheReadTokens === 800 && stg.byProvider.claude.cacheReadTokens === 4000, 'totals per workflow stage, Claude and Codex kept apart');
  const pu = (await api('GET', '/api/usage/projects')).find((x: any) => x.projectId === w.id);
  assert(pu.byProvider.claude.costUsd > 0 && pu.byProvider.codex.costUsd === null, 'totals per project; Codex cost "not available", not 0');

  console.log('\n  runner → hub: usage taken from the CLI event stream');
  // A fake "codex" that only prints the CLI's turn.completed event (no model, no network).
  const fake = `process.stdin.resume();process.stdin.on('data',()=>{});setTimeout(()=>{console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1500,cached_input_tokens:1200,output_tokens:42}}));process.exit(0)},300)`;
  const runner2 = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: ['-e', fake] } });
  await runner2.start();
  try {
    await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner 2');
    const before3 = (await st(w.id)).runs.length;
    await api('POST', `/api/projects/${w.id}/agents/${arch.name}/wake`);
    const got = await until(async () => {
      const rs = (await st(w.id)).runs;
      return rs.length > before3 && rs[0].status !== 'running' && rs[0];
    }, 'fake codex turn', 30_000);
    assert(got.usage && got.usage.provider === 'codex' && got.usage.inputTokens === 300 && got.usage.cacheReadTokens === 1200 && got.usage.outputTokens === 42 && got.usage.cacheCreationTokens === null, 'runner parsed the CLI event and the hub stored it with the run');
  } finally {
    runner2.stop();
  }

  console.log('\nORCHESTRATION FLOW OK');
} catch (e) {
  console.error('\nORCHESTRATION FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
