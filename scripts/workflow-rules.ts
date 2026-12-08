// Workflow corrections: auto-recovery of STALE dependents, 3 gates in Media Production, strict
// complete_stage, attempt-scoped create_task idempotency, autonomy modes vs. gates. Mock agents only.
//   npx tsx scripts/workflow-rules.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9700 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'wf-rules';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-wfr-'));
const LOG = join(dir, 'mock.log');
process.env.MOCK_LOG = LOG;

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 120_000): Promise<T> {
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
const mcp = async (token: string, method: string, params: unknown) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method, params }),
  });
  return (await r.json()) as any;
};
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const j = await mcp(token, 'tools/call', { name, arguments: args });
  if (j.error) return { text: String(j.error.message), isError: true };
  return { text: j.result.content[0].text as string, isError: !!j.result.isError };
};
const state = (pid: string) => api('GET', `/api/projects/${pid}`);
const wf = async (pid: string) => (await state(pid)).workflow;
const stage = async (pid: string, key: string) => (await wf(pid)).stages.find((s: any) => s.key === key);
const idle = async (pid: string) => (await state(pid)).agents.every((a: any) => !['running', 'queued'].includes(a.state));
const waitStage = (pid: string, key: string, status: string, ms?: number) =>
  until(async () => {
    const s = await stage(pid, key);
    return s.status === status && (await idle(pid)) && s;
  }, `${key} ${status}`, ms);
const newProject = async (name: string, templateId: string, goal: string, autonomy = 'auto') => {
  const { project } = await api('POST', '/api/projects', { name, kind: 'production', autonomy, workflowTemplateId: templateId, goal });
  await until(async () => (await state(project.id)).project.repoPath, 'workdir ' + name);
  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  return {
    id: project.id as string,
    wd: (await state(project.id)).project.repoPath as string,
    arch: agents.find((a: any) => a.role === 'architect').token as string,
    exe: agents.find((a: any) => a.role === 'executor').token as string,
  };
};
const tid = (text: string) => text.match(/t_\w+/)?.[0];

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
try {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // ======================= 2. Media Production: three gates, auto-recovery on
  console.log('\n  2. Media Production gates');
  const media = (await api('GET', '/api/workflow-templates')).find((t: any) => t.builtinKey === 'media-production');
  assert(
    media.stages.filter((s: any) => s.requiresApproval).map((s: any) => s.key).join(',') === 'concept,storyboard,final',
    'built-in Media Production: user gates only at Concept Discovery, Storyboarding, Final Render',
  );
  assert(media.autoRecoverStale === true, 'built-in Media Production: auto-recovery of STALE dependents enabled');
  const mp = await newProject('MP', media.id, '[noop] x');
  assert((await wf(mp.id)).run.autoRecoverStale === true, 'a new Media Production workflow has auto-recovery enabled');
  await api('POST', `/api/projects/${mp.id}/workflow/cancel`);
  const copy = await api('POST', `/api/workflow-templates/${media.id}/duplicate`);
  const edited = await api('PUT', `/api/workflow-templates/${copy.id}`, { stages: copy.stages.map((s: any) => (s.key === 'qa' ? { ...s, requiresApproval: true } : s)) });
  assert(edited.autoRecoverStale === true && edited.stages.filter((s: any) => s.requiresApproval).length === 4, 'user can still change the checkpoints (copy keeps auto-recovery)');
  await api('DELETE', `/api/workflow-templates/${copy.id}`);

  // ======================= 1. auto-recovery of STALE dependents
  console.log('\n  1. automatic recovery of STALE dependents');
  const R = await api('POST', '/api/workflow-templates', {
    name: 'Recovery',
    autoRecoverStale: true,
    stages: [
      { key: 'concept', name: 'Concept', role: 'architect', requiresReview: false },
      { key: 'script', name: 'Script', inputStages: ['concept'], outputs: ['TEXT: script/script.md'], requiresApproval: true },
      { key: 'music', name: 'Music', inputStages: ['concept'], outputs: ['AUDIO: audio/music.txt'] },
      { key: 'storyboard', name: 'Storyboard', inputStages: ['script'], outputs: ['STORYBOARD: storyboard/board.md'] },
      { key: 'final', name: 'Final', inputStages: ['storyboard', 'music'], outputs: ['VIDEO: render/final.*'], requiresApproval: true },
    ],
  });
  const P = await newProject('Recover', R.id, 'ролик');
  await api('POST', `/api/projects/${P.id}/workflow/start`);
  await api('POST', `/api/workflow/stages/${(await waitStage(P.id, 'script', 'WAITING_APPROVAL')).id}/decision`, { decision: 'approve' });
  const fin1 = await waitStage(P.id, 'final', 'WAITING_APPROVAL');
  assert(fin1.outputVersions.some((v: any) => v.path === 'render/final.txt'), 'all stages ran; Final waits at its gate');

  // Change the approved script.
  const scr = (await stage(P.id, 'script')).approvedVersions[0];
  writeFileSync(join(P.wd, ...scr.path.split('/')), 'исправленный сценарий');
  assert(!(await tool(P.exe, 'create_artifact_version', { artifactId: scr.artifactId, note: 'правка' })).isError, 'approved script changed (new version)');
  let w = await wf(P.id);
  const st = (k: string) => w.stages.find((s: any) => s.key === k);
  assert(st('music').status === 'COMPLETED' && st('concept').status === 'COMPLETED', 'independent stages (Concept, Music) untouched');
  assert(['RUNNING', 'IN_REVIEW'].includes(st('script').status) && st('script').attempt === 2 && w.run.status === 'RUNNING', 'changed input re-checked automatically (Script attempt 2), run not paused');
  assert(st('storyboard').status === 'STALE' && st('final').status === 'STALE', 'dependents STALE, waiting their turn');
  const s2 = await waitStage(P.id, 'script', 'WAITING_APPROVAL');
  let S = await state(P.id);
  const scriptTasks = S.tasks.filter((t: any) => t.stageId === s2.id && t.stageAttempt === 2);
  assert(scriptTasks.length === 1 && S.reviews.some((r: any) => r.taskId === scriptTasks[0].id && r.decision === 'APPROVED'), 'the re-run went through the agents\' review');
  assert((await stage(P.id, 'storyboard')).status === 'STALE', 'dependents do not start before the corrected input is approved by the user');
  const runsAtGate = runsOf(P.id).length;
  await sleep(3000);
  assert(runsOf(P.id).length === runsAtGate, 'no agent runs while the re-checked input waits for approval');
  await api('POST', `/api/workflow/stages/${s2.id}/decision`, { decision: 'approve' });
  const fin2 = await waitStage(P.id, 'final', 'WAITING_APPROVAL');
  w = await wf(P.id);
  assert(st('storyboard').status === 'COMPLETED' && st('storyboard').attempt === 2 && fin2.attempt === 2, 'after approval: Storyboard then Final re-run automatically, in order');
  assert(st('music').attempt === 1 && st('concept').attempt === 1, 'independent stages were not re-run');
  S = await state(P.id);
  assert(S.approvals.filter((a: any) => a.stageId === fin2.id && a.status === 'pending').length === 1, 'Final gate requested again (user approval kept)');
  await api('POST', `/api/workflow/stages/${fin2.id}/decision`, { decision: 'approve' });
  assert((await wf(P.id)).run.status === 'COMPLETED', 'workflow completed after recovery');

  // Toggle off per run → old behaviour (pause, manual restart).
  const P2 = await newProject('Recover off', R.id, 'ролик');
  await api('POST', `/api/projects/${P2.id}/workflow/auto-recover`, { enabled: false });
  await api('POST', `/api/projects/${P2.id}/workflow/start`);
  await api('POST', `/api/workflow/stages/${(await waitStage(P2.id, 'script', 'WAITING_APPROVAL')).id}/decision`, { decision: 'approve' });
  await waitStage(P2.id, 'final', 'WAITING_APPROVAL');
  const scr2 = (await stage(P2.id, 'script')).approvedVersions[0];
  writeFileSync(join(P2.wd, ...scr2.path.split('/')), 'правка');
  await tool(P2.exe, 'create_artifact_version', { artifactId: scr2.artifactId });
  w = await wf(P2.id);
  assert(w.run.status === 'PAUSED' && w.stages.find((s: any) => s.key === 'script').status === 'STALE', 'auto-recovery off: run pauses for a manual restart');
  await api('POST', `/api/projects/${P2.id}/workflow/auto-recover`, { enabled: true });
  await until(async () => ['RUNNING', 'IN_REVIEW', 'WAITING_APPROVAL'].includes((await stage(P2.id, 'script')).status), 'recovery after enabling');
  assert((await wf(P2.id)).run.status === 'RUNNING', 'enabling auto-recovery on a paused run continues with the earliest STALE stage');
  await api('POST', `/api/projects/${P2.id}/workflow/cancel`);
  await until(() => idle(P2.id), 'P2 idle');

  // ======================= 3. complete_stage checks outputs, versions, inputs
  console.log('\n  3. complete_stage validation');
  const Q = await api('POST', '/api/workflow-templates', {
    name: 'Strict',
    stages: [
      { key: 'doc', name: 'Doc', outputs: ['TEXT: docs/required.md — main text', 'IMAGE: img/… — pictures', 'Free-text note (not enforced)'], requiresApproval: true },
      { key: 'next', name: 'Next', inputStages: ['doc'] },
    ],
  });
  const q = await newProject('Strict', Q.id, '[noop] strict');
  await api('POST', `/api/projects/${q.id}/workflow/start`);
  const write = (rel: string, text: string) => {
    const f = join(q.wd, ...rel.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  };
  const deliver = async (title: string, files: { rel: string; type?: string }[], opts: { requestId?: string; review?: boolean } = {}) => {
    const c = await tool(q.arch, 'create_task', { title, description: 'd', ...(opts.requestId ? { request_id: opts.requestId } : {}) });
    const id = tid(c.text)!;
    await tool(q.exe, 'claim_task', { taskId: id });
    for (const f of files) {
      write(f.rel, `${title} ${Date.now()}`);
      if (f.type) await tool(q.exe, 'register_artifact', { path: f.rel, type: f.type, name: f.rel, taskId: id });
    }
    await tool(q.exe, 'submit_for_review', { taskId: id, summary: 's', files: files.map((f) => f.rel) });
    if (opts.review !== false) await tool(q.arch, 'review_task', { taskId: id, decision: 'APPROVED', assessment: 'ok' });
    return id;
  };
  await deliver('Doc', [{ rel: 'docs/required.md', type: 'TEXT' }]);
  let cs = await tool(q.arch, 'complete_stage', { summary: 'done' });
  assert(cs.isError && cs.text.includes('img/') && !cs.text.includes('Free-text'), 'finished tasks are not enough: missing required output (img/…) reported');
  await deliver('Pictures', [{ rel: 'img/a.png', type: 'IMAGE' }], { review: false });
  cs = await tool(q.arch, 'complete_stage', { summary: 'done' });
  assert(cs.isError && /open tasks/.test(cs.text), 'open (unreviewed) task blocks completion');
  const pic = tid((await tool(q.arch, 'list_tasks')).text.split('\n').find((l) => l.includes('Pictures'))!)!;
  await tool(q.arch, 'review_task', { taskId: pic, decision: 'APPROVED', assessment: 'ok' });
  // A newer, unreviewed version of a required output → not current.
  const req = (await tool(q.arch, 'list_artifacts')).text.split('\n').find((l) => l.includes(' — docs/required.md '))!.match(/^art_\w+/)![0];
  write('docs/required.md', 'unreviewed change');
  await tool(q.exe, 'create_artifact_version', { artifactId: req, note: 'silent change' });
  cs = await tool(q.arch, 'complete_stage', { summary: 'done' });
  assert(cs.isError && /was not reviewed/.test(cs.text), 'an output with a newer unreviewed version is rejected (must be current)');
  await deliver('Doc', [{ rel: 'docs/required.md' }]); // same title as a finished task → allowed, new task
  cs = await tool(q.arch, 'complete_stage', { summary: 'done' });
  const qdoc = await stage(q.id, 'doc');
  assert(!cs.isError && qdoc.status === 'WAITING_APPROVAL' && qdoc.outputVersions.length === 2, 'with all required outputs reviewed at their latest versions the stage reaches its gate');
  assert((await tool(q.arch, 'create_task', { title: 'During gate', description: 'x' })).isError, 'no new tasks while the stage waits for approval');

  // ======================= 4. create_task idempotency is scoped to the stage attempt
  console.log('\n  4. create_task idempotency');
  await api('POST', `/api/workflow/stages/${qdoc.id}/decision`, { decision: 'changes', comment: 'ещё' });
  const a1 = tid((await tool(q.arch, 'create_task', { title: 'Doc', description: 'rework' })).text);
  let tasks = (await state(q.id)).tasks.filter((t: any) => t.stageId === qdoc.id);
  assert(tasks.filter((t: any) => t.title === 'Doc').length === 3 && tasks.find((t: any) => t.id === a1).stageAttempt === 2, 'same title in a new attempt creates a new task (attempt 2)');
  assert(tid((await tool(q.arch, 'create_task', { title: ' doc ', description: 'retry' })).text) === a1, 'retry within the same attempt returns the open task');
  const r1 = tid((await tool(q.arch, 'create_task', { title: 'Keyed', description: 'x', request_id: 'req-1' })).text);
  const r1b = tid((await tool(q.arch, 'create_task', { title: 'Keyed (retry with other wording)', description: 'x', request_id: 'req-1' })).text);
  const r2 = tid((await tool(q.arch, 'create_task', { title: 'Keyed', description: 'x', request_id: 'req-2' })).text);
  assert(r1 === r1b && r2 !== r1, 'request_id: same key → same task; different key → new task even with the same title');
  tasks = (await state(q.id)).tasks;
  assert(new Set(tasks.map((t: any) => t.id)).size === tasks.length, 'no duplicate task rows');

  // ======================= 5. autonomy modes vs. mandatory gates
  console.log('\n  5. autonomy modes');
  const M = await api('POST', '/api/workflow-templates', {
    name: 'Modes',
    stages: [
      { key: 'gated', name: 'Gated', requiresReview: true, requiresApproval: true },
      { key: 'agents', name: 'Agents only', requiresReview: true, requiresApproval: false },
      { key: 'noreview', name: 'No review', requiresReview: false, requiresApproval: false },
    ],
  });
  const mcpTools = (await mcp((await newProject('tools', M.id, '[noop]')).arch, 'tools/list', {})).result.tools.map((t: any) => t.name);
  assert(!mcpTools.some((n: string) => /approv|decide|decision/i.test(n)), 'agents have no tool to resolve approvals/gates');
  const modes = ['manual', 'review', 'auto', 'bypass'] as const;
  const projects = await Promise.all(modes.map((m) => newProject(`mode ${m}`, M.id, 'modes', m)));
  for (const p of projects) await api('POST', `/api/projects/${p.id}/workflow/start`);
  // Human helper: approve task proposals and per-task acceptances, never stage gates.
  let helping = true;
  const helper = (async () => {
    while (helping) {
      for (const p of projects) {
        const s = await state(p.id).catch(() => null);
        for (const a of s?.approvals ?? []) {
          if (a.status === 'pending' && (a.kind === 'task' || a.kind === 'merge')) await call('POST', `/api/approvals/${a.id}`, { decision: 'approved', response: '' });
        }
      }
      await sleep(400);
    }
  })();
  for (const [i, m] of modes.entries()) {
    const p = projects[i];
    const g = await waitStage(p.id, 'gated', 'WAITING_APPROVAL');
    await sleep(1500);
    assert((await stage(p.id, 'gated')).status === 'WAITING_APPROVAL', `${m}: the gate is not bypassed`);
    await api('POST', `/api/workflow/stages/${g.id}/decision`, { decision: 'approve' });
  }
  for (const p of projects) await until(async () => (await wf(p.id)).run.status === 'COMPLETED' && (await idle(p.id)), 'modes completed');
  for (const [i, m] of modes.entries()) {
    const s = await state(projects[i].id);
    const byStage = (k: string) => s.workflow.stages.find((x: any) => x.key === k).id;
    const stageTaskIds = (k: string) => s.tasks.filter((t: any) => t.stageId === byStage(k)).map((t: any) => t.id);
    const merges = (k: string) => s.approvals.filter((a: any) => a.kind === 'merge' && stageTaskIds(k).includes(a.taskId)).length;
    const gates = s.approvals.filter((a: any) => a.kind === 'stage');
    const proposals = s.approvals.filter((a: any) => a.kind === 'task').length;
    assert(gates.length === 1 && merges('gated') === 0, `${m}: exactly one gate approval for the gated stage, no duplicate per-task acceptance`);
    if (m === 'manual') assert(merges('agents') === 1 && merges('noreview') === 1 && proposals === 3, 'manual: task proposals + human acceptance on stages without a gate');
    else assert(merges('agents') === 0 && merges('noreview') === 0 && proposals === 0, `${m}: stages without a gate are checked by the agents only`);
  }
  helping = false;
  await helper;

  console.log('\nWORKFLOW RULES OK');
} catch (e) {
  console.error('\nWORKFLOW RULES FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub?.kill();
  setTimeout(() => process.exit(), 300);
}
