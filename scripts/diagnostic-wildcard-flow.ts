// 1) Diagnostic production tools before the workflow starts. 2) Wildcards in required workflow outputs and reuse of
// a current artifact of an earlier stage. Agents are driven through MCP; the runner uses a no-op agent command,
// so no real CLI ever starts; projects are paused right after a workflow start.
//   npx tsx scripts/diagnostic-wildcard-flow.ts
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9750 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'diag-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-diag-'));
const MOCK_TOOL = resolve('scripts/mock-tool.mjs');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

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
const startPaused = async (pid: string) => {
  await api('POST', `/api/projects/${pid}/workflow/start`);
  await api('PATCH', `/api/projects/${pid}`, { status: 'paused' });
};
const toolDef = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Mock ${id}`,
  description: 'status check',
  command: process.execPath,
  args: [MOCK_TOOL, '--mode', 'ok', '--out', '{output}'],
  params: [{ name: 'output', type: 'output_path', required: true, description: 'report' }],
  outputs: [{ path: '{output}', type: 'REPORT', register: true, required: true }],
  timeoutSec: 30,
  roles: ['executor'],
  progress: 'none',
  ...extra,
});

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const mk = async (name: string, templateId: string) => {
    const project = (await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'auto', workflowTemplateId: templateId, goal: 'x' })).project;
    const wd: string = await until(async () => (await st(project.id)).project.repoPath, 'workdir ' + name);
    const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
    return { id: project.id, wd, arch: team.find((a: any) => a.role === 'architect').token, exe: team.find((a: any) => a.role === 'executor').token };
  };

  // ================================================================ 1. diagnostic tools
  console.log('\n  diagnostic production tools');
  const plain = await api('POST', '/api/production-tools', toolDef('status_plain'));
  assert(!plain.diagnostic, 'not diagnostic by default');
  assert((await call('POST', '/api/production-tools', toolDef('status_paid', { diagnostic: true, paid: true }))).status === 400, 'paid tool cannot be diagnostic');
  const diag = await api('POST', '/api/production-tools', toolDef('episode_status', { diagnostic: true }));
  assert(diag.diagnostic === true, 'owner marks a tool diagnostic');
  assert((await call('PUT', '/api/production-tools/episode_status', { paid: true })).status === 400, 'a diagnostic tool cannot be switched to paid');
  await api('POST', '/api/production-tools', toolDef('arch_status', { diagnostic: true, roles: ['architect'] }));

  const TD = await api('POST', '/api/workflow-templates', { name: 'Diag', stages: [{ key: 's', name: 'S', outputs: [] }] });
  const D = await mk('Diag', TD.id);
  assert((await call('PUT', '/api/production-tools/status_plain', { diagnostic: true }, D.exe)).status === 401, 'agents cannot change the diagnostic flag (admin API only)');
  const listed = await tool(D.exe, 'list_production_tools');
  assert(/episode_status .*\[diagnostic/.test(listed.text), 'agents see which tools are diagnostic');

  const before = await st(D.id);
  let r = await tool(D.exe, 'run_production_tool', { tool_id: 'status_plain', params: { output: 'reports/plain.txt' } });
  assert(r.isError && /has not been started yet/.test(r.text), 'regular tool still needs a started workflow');
  r = await tool(D.exe, 'run_production_tool', { tool_id: 'episode_status', params: { output: 'reports/status.txt' }, task_id: 'task_x' });
  assert(r.isError, 'diagnostic run before the start cannot be attached to a task');
  r = await tool(D.arch, 'run_production_tool', { tool_id: 'episode_status', params: { output: 'reports/status.txt' } });
  assert(r.isError && /not allowed for the architect role/.test(r.text), 'role restrictions still apply');
  r = await tool(D.exe, 'run_production_tool', { tool_id: 'episode_status', params: { output: '../outside.txt' } });
  assert(r.isError, 'working-directory restrictions still apply');
  r = await tool(D.exe, 'run_production_tool', { tool_id: 'episode_status', params: { output: 'reports/status.txt' } });
  assert(!r.isError, 'diagnostic tool runs before the workflow starts');
  const execId = /tx_[a-z0-9]+/.exec(r.text)![0];
  const done = await until(async () => {
    const x = await api('GET', `/api/tool-executions/${execId}`);
    return x && ['COMPLETED', 'FAILED'].includes(x.status) && x;
  }, 'diagnostic run');
  assert(done.status === 'COMPLETED' && done.stageId === null && done.taskId === null, 'completed, recorded in the Production Tools history (no stage, no task)');
  const got = await tool(D.exe, 'get_tool_execution', { execution_id: execId });
  assert(!got.isError && got.text.includes(execId) && /COMPLETED/.test(got.text), 'result returned to the agent through MCP');
  const after = await st(D.id);
  assert(after.tasks.length === 0 && after.artifacts.length === 0, 'no tasks created, no outputs registered');
  assert(
    after.workflow.run.status === 'PENDING' && after.workflow.stages.every((s: any) => s.status === 'PENDING') && JSON.stringify(after.workflow.run) === JSON.stringify(before.workflow.run),
    'workflow state unchanged',
  );
  r = await tool(D.exe, 'run_production_tool', { tool_id: 'episode_status', params: { output: 'reports/status.txt' } });
  assert(!r.isError && /tx_/.test(r.text) && !r.text.includes(execId), 'a repeated status check runs again (no stale cached result)');
  await startPaused(D.id);
  r = await tool(D.exe, 'run_production_tool', { tool_id: 'status_plain', params: { output: 'reports/plain.txt' } });
  assert(!r.isError, 'after the start regular tools work as before');

  // ================================================================ 2. wildcards in required outputs
  console.log('\n  wildcard required outputs');
  const TW = await api('POST', '/api/workflow-templates', {
    name: 'Wild',
    stages: [
      { key: 'render', name: 'Render', outputs: ['AUDIO: *.mp3', 'VIDEO: *_draft-*.mp4', 'DOCUMENT: notes.md'], requiresReview: false, requiresApproval: false },
      { key: 'export', name: 'Export', inputStages: ['render'], outputs: ['VIDEO: *_draft-*.mp4'], requiresReview: false, requiresApproval: false },
    ],
  });
  const W = await mk('Wild', TW.id);
  const O = await mk('Other project', TW.id);
  const put = (p: { wd: string }, rel: string, body: string) => {
    mkdirSync(join(p.wd, ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(p.wd, ...rel.split('/')), body);
  };
  const submitTask = async (p: Awaited<ReturnType<typeof mk>>, title: string, files: string[]) => {
    await tool(p.arch, 'create_task', { title, description: 'x' });
    const t = (await st(p.id)).tasks.find((x: any) => x.title === title);
    await tool(p.exe, 'claim_task', { taskId: t.id });
    const s = await tool(p.exe, 'submit_for_review', { taskId: t.id, summary: 'x', files });
    if (s.isError) throw new Error(s.text);
    return t.id;
  };
  await startPaused(W.id);
  await startPaused(O.id);
  // The other project has a matching draft — it must not count for W.
  put(O, 'video/ep_draft-1.mp4', 'other project video');
  await submitTask(O, 'O draft', ['video/ep_draft-1.mp4']);

  put(W, 'audio/voice.mp3', 'mp3 bytes');
  put(W, 'notes.md', '# notes\n');
  await submitTask(W, 'Audio + notes', ['audio/voice.mp3', 'notes.md']);
  r = await tool(W.arch, 'complete_stage', { summary: 'x' });
  assert(r.isError && /required outputs missing/.test(r.text) && r.text.includes('*_draft-*.mp4') && !r.text.includes('*.mp3') && !r.text.includes('notes.md'), '*.mp3 and exact notes.md satisfied; *_draft-*.mp4 missing (the other project’s file does not count)');
  put(W, 'video/short_draft-2.mp4', 'draft v1');
  await submitTask(W, 'Draft', ['video/short_draft-2.mp4']);
  const draftArt = (await api('GET', `/api/projects/${W.id}/artifacts`)).find((a: any) => a.path === 'video/short_draft-2.mp4');
  put(W, 'video/short_draft-2.mp4', 'draft v2 (not submitted)');
  await tool(W.exe, 'create_artifact_version', { artifactId: draftArt.id });
  r = await tool(W.arch, 'complete_stage', { summary: 'x' });
  assert(r.isError && /v2 exists and was not reviewed/.test(r.text), 'a newer, unsubmitted version makes the accepted one outdated → refused');
  await submitTask(W, 'Draft v2', ['video/short_draft-2.mp4']);
  r = await tool(W.arch, 'complete_stage', { summary: 'render done' });
  const render = await stageOf(W.id, 'render');
  const draftRef = render.approvedVersions.find((x: any) => x.path === 'video/short_draft-2.mp4');
  assert(!r.isError && render.status === 'COMPLETED' && draftRef.version === 2 && draftRef.sha256 === sha('draft v2 (not submitted)'), '*_draft-*.mp4 matched the current version (v2, SHA-256)');

  console.log('\n  reusing a current artifact of the previous stage (Export)');
  const versionsBefore = (await api('GET', `/api/projects/${W.id}/artifacts`)).find((a: any) => a.id === draftArt.id).latestVersion;
  await submitTask(W, 'Export', ['video/short_draft-2.mp4']);
  r = await tool(W.arch, 'complete_stage', { summary: 'export done' });
  const exp = await stageOf(W.id, 'export');
  const expRef = exp.approvedVersions.find((x: any) => x.artifactId === draftArt.id);
  const versionsAfter = (await api('GET', `/api/projects/${W.id}/artifacts`)).find((a: any) => a.id === draftArt.id).latestVersion;
  assert(!r.isError && exp.status === 'COMPLETED' && expRef.version === 2 && versionsAfter === versionsBefore, 'Export completed with the already registered current draft (same v2, no new version)');

  console.log('\nDIAGNOSTIC + WILDCARD FLOW OK');
} catch (e) {
  console.error('\nDIAGNOSTIC + WILDCARD FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
