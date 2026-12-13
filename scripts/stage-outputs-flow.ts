// Owner edits the expected outputs of an unfinished stage of a running workflow (no reset), path patterns with *.
// Reproduces two stages expecting the same "MANIFEST.sha256" (the second one is a snapshot path).
//   npx tsx scripts/stage-outputs-flow.ts
// No real CLI: the runner uses scripts/noop-agent.mjs; projects are paused right after the workflow start.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9850 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'outs-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-outs-'));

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

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // The situation from the field: both stages expect the same root file name.
  const T = await api('POST', '/api/workflow-templates', {
    name: 'Shorts v22-like',
    stages: [
      { key: 'research', name: 'Research', outputs: ['OTHER: MANIFEST.sha256'], requiresReview: true, requiresApproval: true },
      { key: 'script', name: 'Scriptwriting', inputStages: ['research'], outputs: ['OTHER: MANIFEST.sha256'], requiresReview: true, requiresApproval: true },
      { key: 'next', name: 'Storyboarding', inputStages: ['script'], outputs: ['STORYBOARD: storyboard.md'] },
    ],
  });
  const project = (await api('POST', '/api/projects', { name: 'Applause doors', kind: 'production', autonomy: 'review', workflowTemplateId: T.id, goal: 'x' })).project;
  const P = `/api/projects/${project.id}`;
  const wd: string = await until(async () => (await st(project.id)).project.repoPath, 'workdir');
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const arch = team.find((a: any) => a.role === 'architect').token;
  const exe = team.find((a: any) => a.role === 'executor').token;
  await api('POST', `${P}/workflow/start`);
  await api('PATCH', P, { status: 'paused' });
  const put = (rel: string, body: string) => {
    mkdirSync(join(wd, ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(wd, ...rel.split('/')), body);
  };
  const deliver = async (title: string, files: string[], review = true) => {
    await tool(arch, 'create_task', { title, description: 'x' });
    const t = (await st(project.id)).tasks.find((x: any) => x.title === title);
    await tool(exe, 'claim_task', { taskId: t.id });
    const s = await tool(exe, 'submit_for_review', { taskId: t.id, summary: 'x', files });
    if (s.isError) throw new Error(s.text);
    if (review) {
      const r = await tool(arch, 'review_task', { taskId: t.id, decision: 'APPROVED', assessment: 'ok', score: 9 });
      if (r.isError) throw new Error(r.text);
    }
    return t.id as string;
  };

  // Research accepted with the root MANIFEST.sha256.
  put('MANIFEST.sha256', 'research manifest\n');
  await deliver('Research', ['MANIFEST.sha256']);
  await tool(arch, 'complete_stage', { summary: 'research' });
  const research = await stageOf(project.id, 'research');
  await api('POST', `/api/workflow/stages/${research.id}/decision`, { decision: 'approve' });
  const researchDone = await stageOf(project.id, 'research');
  assert(researchDone.status === 'COMPLETED', 'Research completed with the root MANIFEST.sha256');

  console.log('\n  the blocker');
  put('episodes/short-017-applause-doors/versions/script-v1/MANIFEST.sha256', 'script manifest\n');
  await deliver('Script', ['episodes/short-017-applause-doors/versions/script-v1/MANIFEST.sha256']);
  let r = await tool(arch, 'complete_stage', { summary: 'script' });
  assert(r.isError && /required outputs missing/.test(r.text) && r.text.includes('MANIFEST.sha256'), 'Scriptwriting manifest at the snapshot path does not satisfy "OTHER: MANIFEST.sha256"');

  console.log('\n  who may change the expected outputs');
  const script = await stageOf(project.id, 'script');
  const NEW = ['OTHER: */versions/script-*/MANIFEST.sha256'];
  assert((await call('PUT', `/api/workflow/stages/${script.id}/outputs`, { outputs: NEW }, arch)).status === 401, 'architect token cannot change expected outputs');
  assert((await call('PUT', `/api/workflow/stages/${script.id}/outputs`, { outputs: NEW }, RUNNER_TOKEN)).status === 401, 'runner token cannot change expected outputs');
  const toolNames = [...(await mcp(arch, 'tools/list')).tools, ...(await mcp(exe, 'tools/list')).tools].map((t: any) => t.name);
  assert(!toolNames.some((n: string) => /output|stage_def|edit_stage/.test(n)), 'no MCP tool changes expected outputs');
  assert((await call('PUT', `/api/workflow/stages/${researchDone.id}/outputs`, { outputs: ['OTHER: */versions/research-*/MANIFEST.sha256'] })).status === 409, 'a completed stage cannot be changed');

  console.log('\n  fix the active stage without a reset');
  const before = await st(project.id);
  await api('PUT', `/api/workflow/stages/${script.id}/outputs`, { outputs: NEW });
  const after = await st(project.id);
  const w0 = before.workflow;
  const w1 = after.workflow;
  assert(w1.run.id === w0.run.id && w1.run.status === w0.run.status && w1.run.templateVersion === w0.run.templateVersion, 'same workflow run (not restarted), same template version');
  assert(w1.run.stages[1].outputs.join() === NEW.join() && w1.run.stages[0].outputs.join() === 'OTHER: MANIFEST.sha256', 'only the active stage changed in the run copy');
  const sAfter = w1.stages.find((s: any) => s.key === 'script');
  assert(sAfter.status === script.status && sAfter.attempt === script.attempt, 'active stage keeps its status and attempt');
  assert(JSON.stringify(w1.stages.find((s: any) => s.key === 'research')) === JSON.stringify(w0.stages.find((s: any) => s.key === 'research')), 'completed stage untouched (approved versions with SHA-256)');
  assert(JSON.stringify(after.tasks) === JSON.stringify(before.tasks) && JSON.stringify(after.artifacts) === JSON.stringify(before.artifacts) && JSON.stringify(after.approvals) === JSON.stringify(before.approvals) && JSON.stringify(after.runs) === JSON.stringify(before.runs), 'tasks, artifacts, versions, approvals and run history untouched');
  const note = after.messages.at(-1);
  assert(note.from === 'system' && note.body.includes('Scriptwriting') && note.body.includes('OTHER: MANIFEST.sha256') && note.body.includes(NEW[0]), 'the change (before → after) is recorded in the project history');
  assert((await api('GET', `/api/workflow-templates/${T.id}`)).stages[1].outputs[0] === 'OTHER: MANIFEST.sha256', 'the template itself is unchanged (future releases use the template editor)');

  console.log('\n  checks still apply');
  put('episodes/short-017-applause-doors/versions/script-v2/MANIFEST.sha256', 'script manifest v2\n');
  await deliver('Script v2', ['episodes/short-017-applause-doors/versions/script-v2/MANIFEST.sha256'], false);
  r = await tool(arch, 'complete_stage', { summary: 'script' });
  assert(r.isError && /not ready/.test(r.text), 'a task still waiting for its mandatory review blocks completion');
  const t2 = (await st(project.id)).tasks.find((x: any) => x.title === 'Script v2');
  await tool(arch, 'review_task', { taskId: t2.id, decision: 'APPROVED', assessment: 'ok', score: 9 });
  r = await tool(arch, 'complete_stage', { summary: 'script ready' });
  const sDone = await stageOf(project.id, 'script');
  assert(!r.isError && sDone.status === 'WAITING_APPROVAL', 'with the new pattern the stage completes and waits for the owner’s approval');
  assert(sDone.outputVersions.some((o: any) => /versions\/script-v1\/MANIFEST\.sha256$/.test(o.path)) && sDone.outputVersions.some((o: any) => /script-v2/.test(o.path)), 'snapshot manifests matched by */versions/script-*/MANIFEST.sha256');
  assert((await call('PUT', `/api/workflow/stages/${sDone.id}/outputs`, { outputs: ['OTHER: x'] })).status === 409, 'cannot change outputs while the stage waits at its approval gate');

  console.log('\n  research pattern (for the template)');
  const T2 = await api('POST', '/api/workflow-templates', { name: 'Research pattern', stages: [{ key: 'research', name: 'Research', outputs: ['OTHER: */versions/research-*/MANIFEST.sha256'], requiresReview: false }] });
  const p2 = (await api('POST', '/api/projects', { name: 'Pattern check', kind: 'production', workflowTemplateId: T2.id, goal: 'x' })).project;
  const wd2: string = await until(async () => (await st(p2.id)).project.repoPath, 'workdir 2');
  const team2 = await api('GET', `/api/runner/projects/${p2.id}/agents`);
  const arch2 = team2.find((a: any) => a.role === 'architect').token;
  const exe2 = team2.find((a: any) => a.role === 'executor').token;
  await api('POST', `/api/projects/${p2.id}/workflow/start`);
  await api('PATCH', `/api/projects/${p2.id}`, { status: 'paused' });
  mkdirSync(join(wd2, 'MANIFEST_root'), { recursive: true });
  writeFileSync(join(wd2, 'MANIFEST.sha256'), 'root\n');
  await tool(arch2, 'create_task', { title: 'root only', description: 'x' });
  let t = (await st(p2.id)).tasks.find((x: any) => x.title === 'root only');
  await tool(exe2, 'claim_task', { taskId: t.id });
  await tool(exe2, 'submit_for_review', { taskId: t.id, summary: 'x', files: ['MANIFEST.sha256'] });
  r = await tool(arch2, 'complete_stage', { summary: 'x' });
  assert(r.isError && /required outputs missing/.test(r.text), 'root MANIFEST.sha256 does not satisfy */versions/research-*/MANIFEST.sha256');
  mkdirSync(join(wd2, 'episodes', 'e', 'versions', 'research-v3'), { recursive: true });
  writeFileSync(join(wd2, 'episodes', 'e', 'versions', 'research-v3', 'MANIFEST.sha256'), 'r3\n');
  await tool(arch2, 'create_task', { title: 'snapshot', description: 'x' });
  t = (await st(p2.id)).tasks.find((x: any) => x.title === 'snapshot');
  await tool(exe2, 'claim_task', { taskId: t.id });
  await tool(exe2, 'submit_for_review', { taskId: t.id, summary: 'x', files: ['episodes/e/versions/research-v3/MANIFEST.sha256'] });
  r = await tool(arch2, 'complete_stage', { summary: 'x' });
  assert(!r.isError, 'episodes/e/versions/research-v3/MANIFEST.sha256 satisfies */versions/research-*/MANIFEST.sha256');

  console.log('\nSTAGE OUTPUTS FLOW OK');
} catch (e) {
  console.error('\nSTAGE OUTPUTS FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
