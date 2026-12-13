// Returning a running workflow to an earlier completed stage (owner via UI/API, architect via MCP request).
// Synthetic project; no real model: runner uses scripts/noop-agent.mjs, the "paid" voiceover is scripts/mock-tool.mjs.
//   npx tsx scripts/stage-return-flow.ts
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 10000 + Math.floor(Math.random() * 50);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'ret-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-return-'));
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
const st = (pid: string) => api('GET', `/api/projects/${pid}`);
const stageOf = async (pid: string, key: string) => (await st(pid)).workflow.stages.find((s: any) => s.key === key);
const execs = async (pid: string, toolId: string) => (await api('GET', `/api/tool-executions?projectId=${pid}`)).filter((e: any) => e.toolId === toolId);
const idle = async (pid: string) => (await st(pid)).agents.every((a: any) => !['running', 'queued'].includes(a.state));

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');
  const toolDef = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id,
    description: 'test',
    command: process.execPath,
    args: [MOCK_TOOL, '--mode', '{mode}', '--out', '{output}', { if: 'seconds', args: ['--seconds', '{seconds}'] }],
    params: [
      { name: 'mode', type: 'enum', enum: ['ok', 'sleep'], required: true },
      { name: 'output', type: 'output_path', required: true },
      { name: 'seconds', type: 'integer', required: false, min: 1, max: 60 },
    ],
    outputs: [{ path: '{output}', type: 'AUDIO', register: true, required: true }],
    timeoutSec: 60,
    roles: ['executor'],
    progress: 'none',
    ...extra,
  });
  await api('POST', '/api/production-tools', toolDef('voice_paid', { paid: true }));
  await api('POST', '/api/production-tools', toolDef('slow_free', {}));

  const T = await api('POST', '/api/workflow-templates', {
    name: 'Return WF',
    autoRecoverStale: true,
    stages: [
      { key: 'storyboard', name: 'Storyboarding', outputs: ['STORYBOARD: storyboard.md'], requiresReview: true },
      { key: 'voice', name: 'Voiceover & Alignment', inputStages: ['storyboard'], outputs: ['AUDIO: *.mp3'], requiresReview: true },
      { key: 'anim', name: 'Animation', inputStages: ['voice'], outputs: [] },
    ],
  });
  const mk = async (name: string, approvalPolicy = 'MANUAL') => {
    const project = (await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'auto', approvalPolicy, workflowTemplateId: T.id, goal: 'x' })).project;
    const wd: string = await until(async () => (await st(project.id)).project.repoPath, 'workdir ' + name);
    const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
    await api('POST', `/api/projects/${project.id}/workflow/start`);
    await api('PATCH', `/api/projects/${project.id}`, { status: 'paused' });
    await until(() => idle(project.id), 'idle after start');
    return { id: project.id, wd, arch: team.find((a: any) => a.role === 'architect'), exe: team.find((a: any) => a.role === 'executor') };
  };
  const put = (p: { wd: string }, rel: string, body: string) => {
    mkdirSync(join(p.wd, ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(p.wd, ...rel.split('/')), body);
  };
  /** Executor delivers files for the current stage; the architect approves; the stage is completed. */
  const deliver = async (p: Awaited<ReturnType<typeof mk>>, title: string, files: string[], complete = true) => {
    const c = await tool(p.arch.token, 'create_task', { title, description: 'x' });
    if (c.isError) throw new Error(c.text);
    const t = (await st(p.id)).tasks.find((x: any) => x.title === title && x.status !== 'cancelled');
    await tool(p.exe.token, 'claim_task', { taskId: t.id });
    const s = await tool(p.exe.token, 'submit_for_review', { taskId: t.id, summary: 'x', files });
    if (s.isError) throw new Error(s.text);
    const r = await tool(p.arch.token, 'review_task', { taskId: t.id, decision: 'APPROVED', assessment: 'ok', score: 9 });
    if (r.isError) throw new Error(r.text);
    if (complete) {
      const done = await tool(p.arch.token, 'complete_stage', { summary: 'done' });
      if (done.isError) throw new Error(done.text);
    }
    return t.id as string;
  };

  // ================================================================ setup: storyboard done, voiceover in progress
  const A = await mk('Return A');
  put(A, 'storyboard.md', '# storyboard v1\n');
  await deliver(A, 'Storyboard', ['storyboard.md']);
  assert((await stageOf(A.id, 'storyboard')).status === 'COMPLETED' && (await stageOf(A.id, 'voice')).status === 'RUNNING', 'storyboard completed, voiceover running');
  await tool(A.arch.token, 'create_task', { title: 'Voiceover', description: 'x' });
  const voiceTask = (await st(A.id)).tasks.find((x: any) => x.title === 'Voiceover');
  await tool(A.exe.token, 'claim_task', { taskId: voiceTask.id });
  await tool(A.exe.token, 'run_production_tool', { tool_id: 'voice_paid', params: { mode: 'ok', output: 'audio/voice.mp3' }, task_id: voiceTask.id });
  await until(async () => (await execs(A.id, 'voice_paid'))[0]?.status === 'COMPLETED', 'paid voiceover');
  const mp3 = (await api('GET', `/api/projects/${A.id}/artifacts`)).find((a: any) => a.path === 'audio/voice.mp3');
  await tool(A.exe.token, 'submit_for_review', { taskId: voiceTask.id, summary: 'voice', files: ['audio/voice.mp3'] });
  await tool(A.exe.token, 'ask_human', { question: 'Нужен ли другой голос?', context: 'x' }).catch(() => null);
  const storyboardStage = await stageOf(A.id, 'storyboard');

  console.log('\n  owner: preview and blockers');
  assert((await call('POST', `/api/projects/${A.id}/workflow/return`, { stageId: storyboardStage.id, reason: 'x' }, A.arch.token)).status === 401, 'agent token cannot use the owner API');
  const exeTools = (await mcp(A.exe.token, 'tools/list')).tools.map((t: any) => t.name);
  assert(!exeTools.includes('request_stage_return') && (await mcp(A.arch.token, 'tools/list')).tools.some((t: any) => t.name === 'request_stage_return'), 'only the architect has request_stage_return');
  const pv = await api('GET', `/api/projects/${A.id}/workflow/return-preview?stageId=${storyboardStage.id}`);
  assert(pv.stages.map((x: any) => x.name).join() === 'Storyboarding,Voiceover & Alignment' && pv.tasks.some((t: any) => t.title === 'Voiceover'), 'preview: stages to re-run and their open tasks');
  assert(pv.artifacts.some((a: any) => a.path === 'audio/voice.mp3') && pv.artifacts.some((a: any) => a.path === 'storyboard.md') && pv.blockers.length === 0, 'preview: files kept (storyboard, mp3); nothing blocks');
  const voice = await stageOf(A.id, 'voice');
  assert((await call('POST', `/api/projects/${A.id}/workflow/return`, { stageId: voice.id, reason: 'current stage' })).status === 409, 'the current stage is not a return target');
  await tool(A.exe.token, 'run_production_tool', { tool_id: 'slow_free', params: { mode: 'sleep', seconds: 3, output: 'tmp/slow.mp3' }, task_id: voiceTask.id }).catch(() => null);
  const pvBusy = await api('GET', `/api/projects/${A.id}/workflow/return-preview?stageId=${storyboardStage.id}`);
  const rBusy = await call('POST', `/api/projects/${A.id}/workflow/return`, { stageId: storyboardStage.id, reason: 'busy test' });
  assert(pvBusy.blockers.length > 0 && rBusy.status === 409, 'a running tool blocks the return');
  await until(async () => (await execs(A.id, 'slow_free')).every((e: any) => !['QUEUED', 'RUNNING'].includes(e.status)), 'slow tool done', 30_000);

  console.log('\n  owner: return to Storyboarding');
  const before = await st(A.id);
  const artsBefore = JSON.stringify((await api('GET', `/api/projects/${A.id}/artifacts`)).map((a: any) => [a.id, a.latestVersion, a.versions.map((v: any) => v.sha256)]));
  const paidBefore = (await execs(A.id, 'voice_paid')).length;
  await api('POST', `/api/projects/${A.id}/workflow/return`, { stageId: storyboardStage.id, reason: 'раскадровка не совпадает с озвучкой' });
  const after = await st(A.id);
  const sb = after.workflow.stages.find((x: any) => x.key === 'storyboard');
  const vo = after.workflow.stages.find((x: any) => x.key === 'voice');
  assert(sb.status === 'RUNNING' && sb.attempt === 2 && after.workflow.run.currentIndex === 0 && after.workflow.run.status === 'RUNNING', 'Storyboarding running again (attempt 2)');
  assert(vo.status === 'STALE' && /раскадровка не совпадает/.test(vo.reason), 'Voiceover marked STALE with the reason');
  const vt = after.tasks.find((t: any) => t.id === voiceTask.id);
  assert(vt && vt.status === 'cancelled' && after.tasks.length === before.tasks.length, 'open task cancelled, not deleted');
  assert(after.approvals.some((a: any) => a.kind === 'question' && a.status === 'pending'), 'a question to the owner that is not tied to these stages stays open');
  assert(JSON.stringify((await api('GET', `/api/projects/${A.id}/artifacts`)).map((a: any) => [a.id, a.latestVersion, a.versions.map((v: any) => v.sha256)])) === artsBefore, 'artifacts, versions and SHA-256 unchanged');
  assert((await execs(A.id, 'voice_paid')).length === paidBefore, 'paid operation history kept, nothing re-run');
  const note = after.messages.find((m: any) => m.from === 'system' && /возвращён к этапу 1 «Storyboarding»/.test(m.body));
  assert(note && note.body.includes('раскадровка не совпадает с озвучкой') && note.body.includes('audio/voice.mp3'), 'reason and kept files recorded in the history');

  console.log('\n  re-run without paying again');
  put(A, 'storyboard.md', '# storyboard v2\n');
  await deliver(A, 'Storyboard v2', ['storyboard.md']);
  const vo2 = await stageOf(A.id, 'voice');
  assert(vo2.status === 'RUNNING' && vo2.attempt === 2, 'automatic recovery re-runs Voiceover after Storyboarding');
  await deliver(A, 'Voiceover again', ['audio/voice.mp3']);
  const vo3 = await stageOf(A.id, 'voice');
  const ref = vo3.approvedVersions.find((r: any) => r.path === 'audio/voice.mp3');
  assert(vo3.status === 'COMPLETED' && ref.artifactId === mp3.id && ref.version === mp3.latestVersion && (await execs(A.id, 'voice_paid')).length === paidBefore, 'the existing MP3 (same version, SHA-256) satisfies Voiceover — no second paid generation');

  console.log('\n  architect request — MANUAL policy');
  let r = await tool(A.arch.token, 'request_stage_return', { stage: 'voice', reason: 'озвучка обрезана в конце, нужно переделать' });
  let ap = (await st(A.id)).approvals.find((a: any) => a.kind === 'rollback' && a.status === 'pending');
  assert(!r.isError && /waiting for the owner/.test(r.text) && ap && (await stageOf(A.id, 'voice')).status === 'COMPLETED', 'MANUAL: request becomes an owner approval, nothing changes yet');
  assert((await tool(A.arch.token, 'request_stage_return', { stage: 'voice', reason: 'повторный запрос того же самого' })).isError, 'a second request while one is waiting is refused');
  await api('POST', `/api/approvals/${ap.id}`, { decision: 'rejected', response: 'не нужно' });
  assert((await stageOf(A.id, 'voice')).status === 'COMPLETED', 'owner rejects → nothing changes');
  await tool(A.arch.token, 'request_stage_return', { stage: '2', reason: 'озвучка обрезана в конце, нужно переделать' });
  ap = (await st(A.id)).approvals.find((a: any) => a.kind === 'rollback' && a.status === 'pending');
  await api('POST', `/api/approvals/${ap.id}`, { decision: 'approved', response: 'ок' });
  const vo4 = await stageOf(A.id, 'voice');
  assert(vo4.status === 'RUNNING' && vo4.attempt === 3 && (await stageOf(A.id, 'anim')).status === 'STALE', 'owner approves → returned to Voiceover; Animation STALE');

  console.log('\n  architect request — AUTOMATIC policy');
  const B = await mk('Return B', 'AUTOMATIC');
  put(B, 'storyboard.md', '# sb\n');
  put(B, 'audio/voice.mp3', 'mp3');
  await deliver(B, 'Storyboard B', ['storyboard.md']);
  r = await tool(B.arch.token, 'request_stage_return', { stage: 'storyboard', reason: 'раскадровка требует правки сцены 2' });
  assert(!r.isError && /automatically/.test(r.text) && (await stageOf(B.id, 'storyboard')).status === 'RUNNING', 'AUTOMATIC + safe: returned at once (1/2)');
  await deliver(B, 'SB fix', ['storyboard.md']);
  r = await tool(B.arch.token, 'request_stage_return', { stage: 'storyboard', reason: 'ещё одна правка раскадровки' });
  assert(/automatically/.test(r.text) && /2\/2/.test(r.text), 'second automatic return (2/2)');
  await deliver(B, 'SB fix 2', ['storyboard.md']);
  r = await tool(B.arch.token, 'request_stage_return', { stage: 'storyboard', reason: 'и снова правка раскадровки' });
  assert(/waiting for the owner/.test(r.text) && /лимит автоматических возвратов/.test(r.text), 'limit reached → the owner decides (no endless loop)');
  const apB = (await st(B.id)).approvals.find((a: any) => a.kind === 'rollback' && a.status === 'pending');
  await api('POST', `/api/approvals/${apB.id}`, { decision: 'rejected' });
  await tool(B.exe.token, 'ask_human', { question: 'Вопрос владельцу?', context: 'x' });
  r = await tool(B.arch.token, 'request_stage_return', { stage: 'storyboard', reason: 'правка при ожидающем вопросе' });
  assert(/waiting for the owner/.test(r.text) && /ждут решения владельца/.test(r.text), 'an open owner decision (question) → the owner decides');

  console.log('\n  other cases');
  const plain = (await api('POST', '/api/projects', { name: 'No WF', kind: 'production', goal: 'x' })).project;
  assert((await call('GET', `/api/projects/${plain.id}/workflow/return-preview?stageId=x`)).status === 404, 'project without workflow → 404');

  console.log('\nSTAGE RETURN FLOW OK');
} catch (e) {
  console.error('\nSTAGE RETURN FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
