// Updating the workflow of an existing production project to the latest template version.
//   npx tsx scripts/workflow-upgrade-flow.ts
// Agents act through MCP with their tokens; projects stay paused, so no CLI agent starts.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9600 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'upgrade-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-wf-upgrade-'));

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

const V1 = {
  name: 'Shorts',
  stages: [
    { key: 'brief', name: 'Brief', role: 'architect', instructions: 'v1 brief', outputs: ['DOCUMENT: brief.md'], acceptanceCriteria: 'v1 criteria', requiresReview: false, requiresApproval: true },
    { key: 'script', name: 'Script', inputStages: ['brief'], instructions: 'v1 script', outputs: ['SCRIPT: script.md'] },
  ],
};
const V2_STAGES = [
  { key: 'research', name: 'Research', instructions: 'v2 research', outputs: ['RESEARCH: research.md'], acceptanceCriteria: 'sources', requiresReview: true },
  { key: 'brief', name: 'Brief', role: 'architect', inputStages: ['research'], instructions: 'v2 brief', outputs: ['DOCUMENT: brief/brief.md'], acceptanceCriteria: 'v2 criteria', requiresReview: false, requiresApproval: true },
  { key: 'script', name: 'Scriptwriting', inputStages: ['brief'], instructions: 'v2 script', outputs: ['SCRIPT: script/script.md'], acceptanceCriteria: 'v2 script criteria' },
];

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const T = await api('POST', '/api/workflow-templates', V1);
  const profile = await api('POST', '/api/profiles', { name: 'Upgrade profile' });
  const mk = async (name: string) => {
    const project = (await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'auto', approvalPolicy: 'AUTOMATIC', profileId: profile.id, workflowTemplateId: T.id, goal: 'upgrade test' })).project;
    const wd: string = await until(async () => (await st(project.id)).project.repoPath, 'workdir ' + name);
    const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
    return { id: project.id, wd, arch: team.find((a: any) => a.role === 'architect').token, exe: team.find((a: any) => a.role === 'executor').token };
  };
  const A = await mk('Upgrade A');
  const B = await mk('Upgrade B (started)');
  const C = await mk('Upgrade C (artifact)');
  const D = await mk('Upgrade D (task)');

  console.log('\n  versions');
  let w = (await st(A.id)).workflow;
  assert(w.run.templateVersion === 1 && w.latestTemplateVersion === 1, 'project shows its workflow version and the latest template version (v1 / v1)');
  assert((await call('POST', `/api/projects/${A.id}/workflow/upgrade`)).status === 409, 'nothing to update while the project already uses the latest version');
  await api('PUT', `/api/workflow-templates/${T.id}`, { stages: V2_STAGES });
  w = (await st(A.id)).workflow;
  assert(w.run.templateVersion === 1 && w.latestTemplateVersion === 2, 'template edited → the project still uses v1, v2 is shown as available');

  console.log('\n  only the owner');
  assert((await call('POST', `/api/projects/${A.id}/workflow/upgrade`, undefined, A.arch)).status === 401, 'architect token cannot update the workflow');
  assert((await call('POST', `/api/projects/${A.id}/workflow/upgrade`, undefined, A.exe)).status === 401, 'executor token cannot update the workflow');
  assert((await call('POST', `/api/projects/${A.id}/workflow/upgrade`, undefined, RUNNER_TOKEN)).status === 401, 'runner token cannot update the workflow');
  const names = [...(await mcp(A.arch, 'tools/list')).tools, ...(await mcp(A.exe, 'tools/list')).tools].map((t: any) => `${t.name} ${t.description ?? ''}`.toLowerCase());
  assert(!names.some((n) => /upgrade|update_workflow|workflow_version|attach_workflow/.test(n)), 'no MCP tool updates the workflow');

  console.log('\n  conditions');
  await api('POST', `/api/projects/${B.id}/workflow/start`);
  await api('PATCH', `/api/projects/${B.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  const rB = await call('POST', `/api/projects/${B.id}/workflow/upgrade`);
  assert(rB.status === 409 && /only a workflow that has not been started/.test(rB.json.error ?? JSON.stringify(rB.json)), 'started workflow → refused (no migration of running workflows)');
  writeFileSync(join(C.wd, 'note.md'), 'x\n');
  const reg = await tool(C.exe, 'register_artifact', { path: 'note.md', type: 'DOCUMENT' });
  assert(!reg.isError, 'project C has a registered artifact');
  const rC = await call('POST', `/api/projects/${C.id}/workflow/upgrade`);
  assert(rC.status === 409 && /artifacts/.test(JSON.stringify(rC.json)), 'registered artifacts → refused');
  await api('POST', `/api/projects/${D.id}/tasks`, { title: 'Manual task', description: 'x' }).catch(() => null);
  const dTasks = (await st(D.id)).tasks.length;
  if (dTasks) {
    const rD = await call('POST', `/api/projects/${D.id}/workflow/upgrade`);
    assert(rD.status === 409 && /tasks/.test(JSON.stringify(rD.json)), 'existing tasks → refused');
  } else {
    console.log('  (direct tasks are not accepted before the workflow starts — the task condition is covered by the hub check)');
  }

  // Tasks created before a workflow was attached to the project.
  const E = (await api('POST', '/api/projects', { name: 'Upgrade E (tasks first)', kind: 'production', goal: 'x' })).project;
  await until(async () => (await st(E.id)).project.repoPath, 'workdir E');
  await api('POST', `/api/projects/${E.id}/tasks`, { title: 'Early task', description: 'x' });
  const TE = await api('POST', '/api/workflow-templates', { ...V1, name: 'Shorts E' });
  await api('POST', `/api/projects/${E.id}/workflow`, { templateId: TE.id });
  await api('PUT', `/api/workflow-templates/${TE.id}`, { description: 'bump' });
  const eW = (await st(E.id)).workflow;
  const rE = await call('POST', `/api/projects/${E.id}/workflow/upgrade`);
  assert(eW.latestTemplateVersion > eW.run.templateVersion && rE.status === 409 && /tasks/.test(JSON.stringify(rE.json)), 'project with tasks → refused');

  console.log('\n  update');
  const marker = join(A.wd, 'keep.txt');
  writeFileSync(marker, 'do not touch\n');
  const mtime = statSync(marker).mtimeMs;
  const before = await st(A.id);
  const r = await call('POST', `/api/projects/${A.id}/workflow/upgrade`);
  assert(r.status === 200, 'owner updates the workflow');
  const after = await st(A.id);
  w = after.workflow;
  assert(w.run.templateVersion === 2 && w.latestTemplateVersion === 2 && w.run.status === 'PENDING', 'run now uses v2, still not started');
  assert(w.stages.length === 3 && w.stages.map((s: any) => s.key).join(',') === 'research,brief,script' && w.stages.every((s: any) => s.status === 'PENDING'), 'stage rows re-created from v2');
  const brief = w.run.stages.find((s: any) => s.key === 'brief');
  const script = w.run.stages.find((s: any) => s.key === 'script');
  assert(brief.instructions === 'v2 brief' && brief.inputStages[0] === 'research' && brief.outputs[0] === 'DOCUMENT: brief/brief.md' && brief.acceptanceCriteria === 'v2 criteria', 'instructions, dependencies, expected outputs and acceptance criteria updated');
  assert(script.name === 'Scriptwriting' && script.acceptanceCriteria === 'v2 script criteria', 'renamed stage and its criteria updated');
  const p0 = before.project;
  const p1 = after.project;
  assert(
    p1.repoPath === p0.repoPath && p1.profileId === profile.id && p1.autonomy === 'auto' && p1.approvalPolicy === 'AUTOMATIC' && p1.maxIterations === p0.maxIterations && p1.maxRuns === p0.maxRuns && p1.goal === p0.goal && p1.name === p0.name,
    'project settings kept: working directory, profile, autonomy, approval policy, limits',
  );
  assert(JSON.stringify(after.agents.map((a: any) => [a.name, a.role, a.provider, a.model])) === JSON.stringify(before.agents.map((a: any) => [a.name, a.role, a.provider, a.model])), 'agents kept');
  assert(after.messages.length === before.messages.length + 1 && before.messages.every((m: any, i: number) => after.messages[i].id === m.id && after.messages[i].body === m.body), 'chat history kept (one note about the update added)');
  assert(after.messages.at(-1).body.includes('v1 → v2'), 'the update is noted in the chat');
  assert(readFileSync(marker, 'utf8') === 'do not touch\n' && statSync(marker).mtimeMs === mtime, 'working directory files untouched');
  assert((await call('POST', `/api/projects/${A.id}/workflow/upgrade`)).status === 409, 'second update → already the latest version');

  console.log('\n  the updated workflow runs normally');
  await api('POST', `/api/projects/${A.id}/workflow/start`);
  await api('PATCH', `/api/projects/${A.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  w = (await st(A.id)).workflow;
  assert(w.run.status === 'RUNNING' && w.stages[0].key === 'research' && w.stages[0].status !== 'PENDING', 'starts with the first stage of v2');

  console.log('\n  development projects unchanged');
  const dev = (await api('POST', '/api/projects', { name: 'Dev upgrade', kind: 'development', goal: 'x' })).project;
  assert((await call('POST', `/api/projects/${dev.id}/workflow/upgrade`)).status === 404, 'project without workflow → nothing to update');

  console.log('\nWORKFLOW UPGRADE FLOW OK');
} catch (e) {
  console.error('\nWORKFLOW UPGRADE FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
