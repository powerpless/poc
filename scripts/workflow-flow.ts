// Workflow engine & approval gates — full cycle with mock agents (no LLM).
//   npx tsx scripts/workflow-flow.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';
import type { HubEvent } from '../packages/shared/src/index.ts';

const PORT = 9800 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'wf-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-wf-'));
const LOG = join(dir, 'mock.log');
process.env.MOCK_LOG = LOG;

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
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + what);
}
const runsOf = (project: string) =>
  (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((r: any) => r.project === project);

let hub: ChildProcess;
const startHub = () => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  return until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
};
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
const wf = async (pid: string) => (await api('GET', `/api/projects/${pid}`)).workflow;
const stage = async (pid: string, key: string) => (await wf(pid)).stages.find((s: any) => s.key === key);
const idle = async (pid: string) => (await api('GET', `/api/projects/${pid}`)).agents.every((a: any) => !['running', 'queued'].includes(a.state));
const waitStage = (pid: string, key: string, status: string, ms?: number) =>
  until(async () => {
    const s = await stage(pid, key);
    return s.status === status && (await idle(pid)) && s;
  }, `${key} ${status}`, ms);

const TEMPLATE = {
  name: 'Test 4 stages',
  description: 'concept → script → storyboard → final',
  stages: [
    { key: 'concept', name: 'Concept', role: 'architect', requiresReview: false, requiresApproval: true, acceptanceCriteria: 'ясная идея' },
    { key: 'script', name: 'Script', role: 'executor', inputStages: ['concept'], outputs: ['SCRIPT: script.md'], requiresReview: true, requiresApproval: true, acceptanceCriteria: 'по концепции' },
    { key: 'storyboard', name: 'Storyboard', role: 'executor', inputStages: ['script'], requiresReview: true, requiresApproval: false },
    { key: 'final', name: 'Final', role: 'executor', inputStages: ['storyboard'], requiresReview: false, requiresApproval: true },
  ],
};

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
try {
  await startHub();
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');
  const events: HubEvent[] = [];
  const ws = new (WebSocket as any)(`${BASE.replace('http', 'ws')}/ws`, { headers: { authorization: `Bearer ${ADMIN}` } }) as WebSocket;
  ws.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));

  // ================= templates
  console.log('\n  templates');
  const builtin = (await api('GET', '/api/workflow-templates')).find((t: any) => t.builtinKey === 'media-production');
  assert(
    builtin && builtin.stages.length === 12 && builtin.stages.map((s: any) => s.key).join(',') === 'concept,research,script,storyboard,assets,audio,animation,preview,qa,final,metadata,export',
    'built-in "Media Production" template with 12 stages',
  );
  assert(builtin.stages.some((s: any) => s.requiresApproval) && !JSON.stringify(builtin).match(/youtube|tiktok|instagram/i), 'configurable approval gates; not tied to a channel/platform');
  assert((await call('POST', '/api/workflow-templates', { name: 'bad', stages: [{ key: 'a', name: 'A', inputStages: ['b'] }, { key: 'b', name: 'B' }] })).status === 400, 'dependencies on later stages rejected');
  const T = await api('POST', '/api/workflow-templates', TEMPLATE);
  assert(T.version === 1 && T.stages[2].inputStages[0] === 'script', 'custom template created');

  // ================= A. full cycle
  console.log('\n  A. full cycle (gates, rejection + rework, options, changes requested)');
  const A = (await api('POST', '/api/projects', { name: 'WF A', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: '[reject:script] [options] ролик для кофейни' })).project;
  await until(async () => (await api('GET', `/api/projects/${A.id}`)).project.repoPath, 'workdir A');
  let w = await wf(A.id);
  assert(w.run.status === 'PENDING' && w.stages.every((s: any) => s.status === 'PENDING') && w.run.templateVersion === 1, 'run created PENDING with a frozen template copy');

  // Editing the template does not touch the run.
  await api('PUT', `/api/workflow-templates/${T.id}`, { stages: [...TEMPLATE.stages, { key: 'extra', name: 'Extra' }] });
  w = await wf(A.id);
  assert(w.run.stages.length === 4 && w.stages.length === 4 && (await api('GET', `/api/workflow-templates/${T.id}`)).version === 2, 'editing the template creates v2; the existing run keeps v1');

  await api('POST', `/api/projects/${A.id}/workflow/start`);
  assert((await call('POST', `/api/projects/${A.id}/workflow/start`)).status === 409, 'starting twice is rejected');
  const concept = await waitStage(A.id, 'concept', 'WAITING_APPROVAL');
  assert(concept.options.length === 2 && concept.resultText.includes('концепция'), 'architect stage: result written by the architect, 2 options offered');
  let st = await api('GET', `/api/projects/${A.id}`);
  const gate1 = st.approvals.find((a: any) => a.kind === 'stage' && a.status === 'pending');
  assert(gate1 && gate1.stageId === concept.id, 'approval gate created (existing approvals, kind "stage")');
  const runsAtGate = runsOf(A.id).length;
  await sleep(4000);
  assert(runsOf(A.id).length === runsAtGate, 'no agent runs while waiting for approval');
  assert((await call('POST', `/api/workflow/stages/${concept.id}/decision`, { decision: 'approve' })).status === 400, 'with several options the user must choose one');
  await api('POST', `/api/workflow/stages/${concept.id}/decision`, { decision: 'approve', option: 'opt2', comment: 'берём B' });
  assert((await stage(A.id, 'concept')).chosenOption === 'opt2', 'option chosen');
  assert((await call('POST', `/api/workflow/stages/${concept.id}/decision`, { decision: 'approve', option: 'opt2' })).status === 409, 'a decided gate cannot be decided again');

  const script1 = await waitStage(A.id, 'script', 'WAITING_APPROVAL');
  st = await api('GET', `/api/projects/${A.id}`);
  const scriptTasks = st.tasks.filter((t: any) => t.stageId === script1.id);
  const scriptReviews = st.reviews.filter((r: any) => scriptTasks.some((t: any) => t.id === r.taskId));
  assert(scriptTasks.length === 1 && scriptReviews.map((r: any) => r.decision).join(',') === 'CHANGES_REQUESTED,APPROVED', 'stage task created automatically, rejected once, reworked, approved');
  assert(script1.outputVersions.length === 1 && script1.outputVersions[0].version === 2, 'gate bound to the reworked artifact version (v2)');

  // Request changes at the gate → stage reruns.
  await api('POST', `/api/workflow/stages/${script1.id}/decision`, { decision: 'changes', comment: 'добавь концовку' });
  const script2 = await stage(A.id, 'script');
  assert(script2.status === 'RUNNING' && script2.attempt === 2 && script2.comment === 'добавь концовку', 'changes requested → stage back to RUNNING (attempt 2) with the comment');
  const script3 = await waitStage(A.id, 'script', 'WAITING_APPROVAL');
  st = await api('GET', `/api/projects/${A.id}`);
  assert(st.tasks.filter((t: any) => t.stageId === script3.id).length === 2, 'rework done through a new task (old results alone were not accepted)');
  await api('POST', `/api/workflow/stages/${script3.id}/decision`, { decision: 'approve', comment: 'ок' });

  const fin = await waitStage(A.id, 'final', 'WAITING_APPROVAL');
  st = await api('GET', `/api/projects/${A.id}`);
  const sb = st.workflow.stages.find((s: any) => s.key === 'storyboard');
  const finTasks = st.tasks.filter((t: any) => t.stageId === fin.id);
  assert(sb.status === 'COMPLETED' && !st.approvals.some((a: any) => a.stageId === sb.id), 'stage without a gate completed and the next started automatically');
  assert(finTasks.length === 1 && !st.reviews.some((r: any) => r.taskId === finTasks[0].id), 'stage without review: result accepted without a review');
  await api('POST', `/api/approvals/${st.approvals.find((a: any) => a.stageId === fin.id && a.status === 'pending').id}`, { decision: 'approved', response: 'финал ок' });
  w = await wf(A.id);
  assert(w.run.status === 'COMPLETED' && w.stages.every((s: any) => s.status === 'COMPLETED'), 'workflow COMPLETED after the last gate (via the generic approval card)');
  const titles = st.tasks.map((t: any) => t.title);
  assert(new Set(titles).size === titles.length, 'no duplicate tasks');
  await api('PATCH', `/api/projects/${A.id}`, { status: 'paused' });

  // ================= B. stale inputs, restart, reject, recovery after hub restart
  console.log('\n  B. stale dependents, reject, hub restart');
  const B = (await api('POST', '/api/projects', { name: 'WF B', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: 'ролик' })).project;
  await until(async () => (await api('GET', `/api/projects/${B.id}`)).project.repoPath, 'workdir B');
  await api('POST', `/api/projects/${B.id}/workflow/start`);
  await api('POST', `/api/workflow/stages/${(await waitStage(B.id, 'concept', 'WAITING_APPROVAL')).id}/decision`, { decision: 'approve' });
  const bScript = await waitStage(B.id, 'script', 'WAITING_APPROVAL');
  await api('POST', `/api/workflow/stages/${bScript.id}/decision`, { decision: 'approve' });
  await until(async () => ['RUNNING', 'IN_REVIEW'].includes((await stage(B.id, 'storyboard')).status) || (await stage(B.id, 'storyboard')).status === 'COMPLETED', 'storyboard started');
  await api('POST', `/api/projects/${B.id}/workflow/pause`);
  await until(() => idle(B.id), 'B idle');
  await api('POST', `/api/projects/${B.id}/workflow/resume`);
  await waitStage(B.id, 'final', 'WAITING_APPROVAL');
  await api('PATCH', `/api/projects/${B.id}`, { status: 'paused' });

  // Change the APPROVED script artifact → script and its dependents become STALE.
  const tokB = (await api('GET', `/api/runner/projects/${B.id}/agents`)).find((a: any) => a.role === 'executor').token;
  const scriptArt = (await stage(B.id, 'script')).approvedVersions[0];
  const wdB = (await api('GET', `/api/projects/${B.id}`)).project.repoPath;
  writeFileSync(join(wdB, ...scriptArt.path.split('/')), 'изменённый сценарий');
  const nv = await tool(tokB, 'create_artifact_version', { artifactId: scriptArt.artifactId, note: 'правка после утверждения' });
  w = await wf(B.id);
  const sOf = (k: string) => w.stages.find((s: any) => s.key === k);
  assert(!nv.isError && sOf('script').status === 'STALE' && sOf('storyboard').status === 'STALE' && sOf('final').status === 'STALE' && sOf('concept').status === 'COMPLETED', 'changed approved input → that stage and all dependents STALE');
  st = await api('GET', `/api/projects/${B.id}`);
  assert(w.run.status === 'PAUSED' && w.run.reason.includes('Script') && st.approvals.find((a: any) => a.stageId === sOf('final').id).status === 'superseded', 'run paused with a reason; the pending gate is superseded');
  assert((await call('POST', `/api/workflow/stages/${sOf('final').id}/decision`, { decision: 'approve' })).status === 409, 'a superseded gate cannot be approved (no bypass)');
  assert((await call('POST', `/api/workflow/stages/${sOf('storyboard').id}/restart`)).status === 409, 'later stages cannot restart before the earliest stale one');
  assert((await call('POST', `/api/workflow/stages/${sOf('concept').id}/restart`)).status === 409, 'a COMPLETED stage is never re-run');

  // Hub restart while paused with STALE stages: state survives.
  const before = JSON.stringify(await wf(B.id));
  hub.kill();
  await sleep(800);
  await startHub();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner reconnected', 30_000);
  assert(JSON.stringify(await wf(B.id)) === before, 'workflow state restored after hub restart');

  await api('POST', `/api/workflow/stages/${sOf('script').id}/restart`, { comment: 'учти правку' });
  const bScript2 = await waitStage(B.id, 'script', 'WAITING_APPROVAL');
  assert(bScript2.attempt === 2, 'stale stage re-run (attempt 2) and back at its gate');
  // Reject the result → stage FAILED, run paused.
  await api('POST', `/api/workflow/stages/${bScript2.id}/decision`, { decision: 'reject', comment: 'не то' });
  w = await wf(B.id);
  assert(w.stages.find((s: any) => s.key === 'script').status === 'FAILED' && w.run.status === 'PAUSED', 'reject → stage FAILED, run paused');
  await api('POST', `/api/workflow/stages/${bScript2.id}/restart`, { comment: 'ещё раз' });
  await api('POST', `/api/workflow/stages/${(await waitStage(B.id, 'script', 'WAITING_APPROVAL')).id}/decision`, { decision: 'approve' });
  await until(async () => (await wf(B.id)).run.status === 'PAUSED' && (await idle(B.id)), 'B pauses at the next stale stage');
  w = await wf(B.id);
  assert(w.run.reason.includes('Storyboard') && w.stages.find((s: any) => s.key === 'storyboard').status === 'STALE', 'after the source stage, the next STALE dependent requires an explicit restart');
  await api('POST', `/api/workflow/stages/${w.stages.find((s: any) => s.key === 'storyboard').id}/restart`);
  await until(async () => (await wf(B.id)).run.status === 'PAUSED' && (await stage(B.id, 'storyboard')).status === 'COMPLETED' && (await idle(B.id)), 'storyboard re-done');
  assert((await wf(B.id)).run.reason.includes('Final'), 'each stale dependent is re-checked explicitly (Final next)');
  await api('POST', `/api/workflow/stages/${(await stage(B.id, 'final')).id}/restart`);
  const bFinal = await waitStage(B.id, 'final', 'WAITING_APPROVAL');
  // Hub restart while waiting at a gate, then approve.
  hub.kill();
  await sleep(800);
  await startHub();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner reconnected', 30_000);
  await api('POST', `/api/workflow/stages/${bFinal.id}/decision`, { decision: 'approve' });
  const wB = await wf(B.id);
  assert(wB.run.templateVersion === 2 && wB.stages.length === 5 && wB.stages.find((s: any) => s.key === 'final').status === 'COMPLETED' && ['RUNNING', 'IN_REVIEW', 'COMPLETED'].includes(wB.stages.find((s: any) => s.key === 'extra').status), 'continued after a hub restart at the gate (B uses template v2: the next stage "Extra" started)');
  await api('POST', `/api/projects/${B.id}/workflow/cancel`);

  // ================= C. guards
  console.log('\n  C. guards & duplicates');
  const C = (await api('POST', '/api/projects', { name: 'WF C', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: 'x' })).project;
  await until(async () => (await api('GET', `/api/projects/${C.id}`)).project.repoPath, 'workdir C');
  const tokC = await api('GET', `/api/runner/projects/${C.id}/agents`);
  const archC = tokC.find((a: any) => a.role === 'architect').token;
  const exeC = tokC.find((a: any) => a.role === 'executor').token;
  assert((await tool(archC, 'create_task', { title: 'early', description: 'x' })).isError, 'no tasks before the workflow starts');
  assert((await tool(exeC, 'complete_stage', { summary: 'x' })).isError, 'executor cannot complete stages');
  assert((await call('POST', '/api/projects', { name: 'bad', workflowTemplateId: 'wft_nope' })).status === 404, 'unknown template rejected on project creation');
  assert((await call('POST', `/api/projects/${C.id}/workflow`, { templateId: T.id })).status === 409, 'only one active workflow per project');
  await api('POST', `/api/projects/${C.id}/workflow/cancel`);
  w = await wf(C.id);
  assert(w.run.status === 'CANCELLED' && w.stages.every((s: any) => s.status === 'CANCELLED'), 'cancel → run and stages CANCELLED');

  // Duplicate create_task within a running stage returns the same task.
  const D = (await api('POST', '/api/projects', { name: 'WF D', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: 'x' })).project;
  await until(async () => (await api('GET', `/api/projects/${D.id}`)).project.repoPath, 'workdir D');
  await api('POST', `/api/projects/${D.id}/workflow/start`);
  await api('POST', `/api/workflow/stages/${(await waitStage(D.id, 'concept', 'WAITING_APPROVAL')).id}/decision`, { decision: 'approve' });
  await api('PATCH', `/api/projects/${D.id}`, { status: 'paused' });
  const archD = (await api('GET', `/api/runner/projects/${D.id}/agents`)).find((a: any) => a.role === 'architect').token;
  const c1 = await tool(archD, 'create_task', { title: 'Dup task', description: 'x' });
  const c2 = await tool(archD, 'create_task', { title: 'dup task ', description: 'x' });
  assert(c1.text.match(/t_\w+/)?.[0] === c2.text.match(/t_\w+/)?.[0], 'repeated create_task in a stage returns the existing task');
  assert((await tool(archD, 'complete_stage', { summary: 'x' })).isError, 'complete_stage refused while stage tasks are open');
  const duplicateStarts = events.filter((e) => e.type === 'agent.wake' && (e as any).reason.includes('"Concept" started') && (e as any).projectId === A.id).length;
  assert(duplicateStarts === 1, 'each stage start wakes the architect exactly once');

  ws.close();
  console.log('\nWORKFLOW FLOW OK');
} catch (e) {
  console.error('\nWORKFLOW FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
