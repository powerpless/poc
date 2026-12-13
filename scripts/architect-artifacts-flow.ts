// Architect-produced artifacts in production workflows: registration and versioning by the architect on the
// stages it owns, typed required outputs, permissions, path protection, no self-review, user approvals bound to
// versions, invalidation of dependent stages, backward compatibility (text-result stages, development projects).
//   npx tsx scripts/architect-artifacts-flow.ts
//   REAL_CLAUDE=1 npx tsx scripts/architect-artifacts-flow.ts   + real `claude -p` with the architect permissions
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';
import { buildInvocation } from '../packages/runner/src/agents.ts';
import { resolveCli } from '../packages/runner/src/cli-resolve.ts';

const PORT = 9400 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'arch-art-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-arch-art-'));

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
const toolsOf = async (token: string) => (await mcp(token, 'tools/list')).tools.map((t: any) => t.name as string);
const wf = async (pid: string) => (await api('GET', `/api/projects/${pid}`)).workflow;
const stageOf = async (pid: string, key: string) => (await wf(pid)).stages.find((s: any) => s.key === key);
const artifactsOf = async (pid: string) => api('GET', `/api/projects/${pid}/artifacts`);

const LONG = 'Итог этапа: подробное описание результата, достаточно длинное для проверки.';

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const T = await api('POST', '/api/workflow-templates', {
    name: 'Architect outputs',
    stages: [
      { key: 'brief', name: 'Brief', role: 'architect', outputs: ['DOCUMENT: brief/brief.md — бриф', 'IMAGE: (optional) moodboard'], acceptanceCriteria: 'бриф', requiresReview: false, requiresApproval: true },
      { key: 'draft', name: 'Draft', role: 'executor', inputStages: ['brief'], outputs: ['SCRIPT: script/draft.md'], requiresReview: true, requiresApproval: false },
      { key: 'qa', name: 'QA', role: 'architect', inputStages: ['draft'], outputs: ['REPORT: QA-отчёт (текст результата этапа)'], requiresReview: false, requiresApproval: false },
    ],
  });
  // Projects are created paused: no CLI agents start; the test acts as the agents through MCP.
  const project = (await api('POST', '/api/projects', { name: 'Arch Art', kind: 'production', autonomy: 'auto', workflowTemplateId: T.id, goal: 'x' })).project;
  const P = `/api/projects/${project.id}`;
  const wd: string = await until(async () => (await api('GET', P)).project.repoPath, 'workdir');
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const arch = team.find((a: any) => a.role === 'architect').token;
  const exe = team.find((a: any) => a.role === 'executor').token;
  const archName = team.find((a: any) => a.role === 'architect').name;

  console.log('\n  permissions');
  const archTools = await toolsOf(arch);
  assert(archTools.includes('register_artifact') && archTools.includes('create_artifact_version') && archTools.includes('complete_stage'), 'production architect: artifact tools available');
  assert(!archTools.includes('submit_for_review') && !archTools.includes('claim_task'), 'architect still has no executor task tools');
  mkdirSync(join(wd, 'brief'), { recursive: true });
  writeFileSync(join(wd, 'brief', 'brief.md'), '# Бриф v1\n');
  let r = await tool(arch, 'register_artifact', { path: 'brief/brief.md', type: 'DOCUMENT' });
  assert(r.isError && /only while the current workflow stage/.test(r.text), 'architect: refused while no architect-owned stage is in progress (workflow not started)');

  await api('POST', `${P}/workflow/start`);
  await api('PATCH', `${P}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  let brief = await stageOf(project.id, 'brief');
  assert(['RUNNING', 'IN_PROGRESS'].includes(brief.status) || brief.status !== 'PENDING', 'architect stage started');

  console.log('\n  path protection');
  for (const bad of ['../outside.md', '..\\outside.md', 'brief/../../outside.md', 'C:/Windows/win.ini', '/etc/passwd']) {
    r = await tool(arch, 'register_artifact', { path: bad, type: 'DOCUMENT' });
    assert(r.isError, `path outside the working directory refused: ${bad}`);
  }
  r = await tool(arch, 'register_artifact', { path: 'brief/brief.md', type: 'DOCUMENT', taskId: 'task_x' });
  assert(r.isError && /does not attach artifacts to tasks/.test(r.text), 'architect cannot attach artifacts to tasks');

  console.log('\n  required outputs');
  r = await tool(arch, 'complete_stage', { summary: 'готово' });
  assert(r.isError && /register_artifact/.test(r.text), 'complete without outputs and without result_text → refused');
  r = await tool(arch, 'complete_stage', { summary: 'готово', result_text: LONG });
  assert(r.isError && /required outputs missing/.test(r.text) && r.text.includes('brief/brief.md'), 'typed required output (DOCUMENT: brief/brief.md) is enforced on architect stages');

  console.log('\n  registration & versioning');
  r = await tool(arch, 'register_artifact', { path: 'brief/brief.md', type: 'DOCUMENT', name: 'Бриф' });
  assert(!r.isError && /as an output of the current stage/.test(r.text), 'architect registers its file → v1, bound to the stage');
  let arts = await artifactsOf(project.id);
  const briefArt = arts.find((a: any) => a.path === 'brief/brief.md');
  assert(briefArt.author === archName && briefArt.versions[0].stageId === brief.id && briefArt.versions[0].taskId === null, 'version records author = architect, stageId = stage, no task');
  r = await tool(arch, 'create_artifact_version', { artifactId: briefArt.id });
  assert(!r.isError && r.text.startsWith('Unchanged'), 'unchanged content → no new version');
  writeFileSync(join(wd, 'brief', 'brief.md'), '# Бриф v2\nуточнения\n');
  r = await tool(arch, 'create_artifact_version', { artifactId: briefArt.id, note: 'уточнил' });
  assert(!r.isError && r.text.includes('v2'), 'architect creates v2 of its own artifact');

  console.log('\n  user approval bound to versions');
  r = await tool(arch, 'complete_stage', { summary: 'бриф готов' });
  assert(!r.isError && /waiting for the user/.test(r.text), 'complete_stage with registered outputs (no result_text needed) → waits for the user');
  brief = await stageOf(project.id, 'brief');
  let st = await api('GET', P);
  let gate = st.approvals.find((a: any) => a.kind === 'stage' && a.status === 'pending');
  assert(brief.status === 'WAITING_APPROVAL' && brief.outputVersions.length === 1 && brief.outputVersions[0].version === 2, 'stage outputs = brief v2');
  assert(gate && gate.stageId === brief.id && gate.artifactVersions.some((x: any) => x.artifactId === briefArt.id && x.version === 2), 'approval is bound to brief v2');
  writeFileSync(join(wd, 'brief', 'brief.md'), '# Бриф v3 (во время ожидания)\n');
  r = await tool(arch, 'create_artifact_version', { artifactId: briefArt.id });
  assert(r.isError, 'architect cannot change the outputs while the stage waits for the user');

  await api('POST', `/api/workflow/stages/${brief.id}/decision`, { decision: 'changes', comment: 'добавь аудиторию' });
  brief = await stageOf(project.id, 'brief');
  assert(brief.attempt === 2 && !['WAITING_APPROVAL', 'COMPLETED'].includes(brief.status), 'changes requested → stage restarted (attempt 2)');
  r = await tool(arch, 'complete_stage', { summary: 'без изменений' });
  assert(r.isError && /restarted/.test(r.text), 'restarted stage: completing without a new version or result text is refused');
  writeFileSync(join(wd, 'brief', 'brief.md'), '# Бриф v3\nаудитория: студенты\n');
  r = await tool(arch, 'create_artifact_version', { artifactId: briefArt.id, note: 'аудитория' });
  assert(!r.isError && r.text.includes('v3'), 'v3 registered in attempt 2');
  r = await tool(arch, 'complete_stage', { summary: 'добавил аудиторию' });
  st = await api('GET', P);
  gate = st.approvals.find((a: any) => a.kind === 'stage' && a.status === 'pending');
  assert(!r.isError && gate.artifactVersions.some((x: any) => x.artifactId === briefArt.id && x.version === 3), 'new approval bound to v3');
  await api('POST', `/api/workflow/stages/${brief.id}/decision`, { decision: 'approve' });
  brief = await stageOf(project.id, 'brief');
  assert(brief.status === 'COMPLETED' && brief.approvedVersions[0].version === 3, 'approved: stage COMPLETED with approved version v3');

  console.log('\n  executor stage: architect stays a reviewer');
  const draft = await stageOf(project.id, 'draft');
  assert(draft.status !== 'PENDING', 'next (executor) stage started');
  r = await tool(arch, 'create_artifact_version', { artifactId: briefArt.id });
  assert(r.isError && /only while the current workflow stage/.test(r.text), 'architect cannot register / version during an executor stage');
  await tool(arch, 'create_task', { title: 'Draft', description: 'write script/draft.md' });
  const task = (await api('GET', P)).tasks.find((t: any) => t.title === 'Draft');
  await tool(exe, 'claim_task', { taskId: task.id });
  mkdirSync(join(wd, 'script'), { recursive: true });
  writeFileSync(join(wd, 'script', 'draft.md'), '# Черновик\n');
  r = await tool(exe, 'submit_for_review', { taskId: task.id, summary: 'черновик + бриф', files: ['script/draft.md', 'brief/brief.md'] });
  assert(!r.isError, 'executor submits its draft together with the architect’s brief');
  r = await tool(arch, 'review_task', { taskId: task.id, decision: 'APPROVED', assessment: 'ok', score: 8 });
  assert(r.isError && /produced by you/.test(r.text), 'no self-review: the architect cannot approve versions it authored');
  r = await tool(arch, 'review_task', { taskId: task.id, decision: 'CHANGES_REQUESTED', assessment: 'сдай только свой файл', required_changes: ['сдать только script/draft.md'] });
  assert(!r.isError, 'changes requested instead');
  writeFileSync(join(wd, 'script', 'draft.md'), '# Черновик v2\n');
  r = await tool(exe, 'submit_for_review', { taskId: task.id, summary: 'только черновик', files: ['script/draft.md'] });
  r = await tool(arch, 'review_task', { taskId: task.id, decision: 'APPROVED', assessment: 'хорошо', score: 9 });
  assert(!r.isError, 'executor’s own result approved by the architect');
  r = await tool(arch, 'complete_stage', { summary: 'черновик принят' });
  assert(!r.isError, 'executor stage completed (existing rules unchanged)');

  console.log('\n  backward compatibility: text-result architect stage');
  arts = await artifactsOf(project.id);
  const draftArt = arts.find((a: any) => a.path === 'script/draft.md');
  writeFileSync(join(wd, 'script', 'draft.md'), '# Черновик правка архитектора\n');
  r = await tool(arch, 'create_artifact_version', { artifactId: draftArt.id });
  assert(r.isError && /may only version its own artifacts/.test(r.text), 'architect cannot version the executor’s artifact even on its own stage');
  writeFileSync(join(wd, 'script', 'draft.md'), '# Черновик v2\n');
  r = await tool(arch, 'complete_stage', { summary: 'QA', result_text: 'QA-отчёт: блокирующих проблем нет, критерии выполнены.' });
  assert(!r.isError && (await wf(project.id)).run.status === 'COMPLETED', '"REPORT: … (текст результата этапа)" is satisfied by result_text — workflow completed');

  console.log('\n  invalidation of dependents');
  const T2 = await api('POST', '/api/workflow-templates', {
    name: 'Inval',
    stages: [
      { key: 'a', name: 'A', role: 'architect', outputs: ['DOCUMENT: a.md'], requiresReview: false, requiresApproval: false },
      { key: 'b', name: 'B', role: 'executor', inputStages: ['a'], requiresReview: false, requiresApproval: false },
    ],
  });
  const p2 = (await api('POST', '/api/projects', { name: 'Arch Inval', kind: 'production', autonomy: 'auto', workflowTemplateId: T2.id, goal: 'x' })).project;
  const wd2: string = await until(async () => (await api('GET', `/api/projects/${p2.id}`)).project.repoPath, 'workdir 2');
  const team2 = await api('GET', `/api/runner/projects/${p2.id}/agents`);
  const arch2 = team2.find((a: any) => a.role === 'architect').token;
  const exe2 = team2.find((a: any) => a.role === 'executor').token;
  await api('POST', `/api/projects/${p2.id}/workflow/start`);
  await api('PATCH', `/api/projects/${p2.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  writeFileSync(join(wd2, 'a.md'), 'A v1\n');
  await tool(arch2, 'register_artifact', { path: 'a.md', type: 'DOCUMENT' });
  r = await tool(arch2, 'complete_stage', { summary: 'A' });
  assert(!r.isError && (await stageOf(p2.id, 'a')).status === 'COMPLETED', 'architect stage without a gate completes with its outputs');
  const aArt = (await artifactsOf(p2.id)).find((x: any) => x.path === 'a.md');
  writeFileSync(join(wd2, 'a.md'), 'A v2 (changed later)\n');
  r = await tool(exe2, 'create_artifact_version', { artifactId: aArt.id });
  assert(!r.isError, 'the approved output changes later (new version)');
  assert((await stageOf(p2.id, 'a')).status === 'STALE' && (await stageOf(p2.id, 'b')).status === 'STALE', 'architect stage and its dependent are marked STALE');

  console.log('\n  development projects unchanged');
  const dev = (await api('POST', '/api/projects', { name: 'Arch Dev', kind: 'development', autonomy: 'auto', goal: 'x' })).project;
  const devTeam = await api('GET', `/api/runner/projects/${dev.id}/agents`);
  const devTools = await toolsOf(devTeam.find((a: any) => a.role === 'architect').token);
  assert(!devTools.includes('register_artifact') && !devTools.includes('create_artifact_version'), 'development architect: no artifact registration tools');

  console.log('\n  runner permissions');
  const inv = (kind: 'production' | 'development', provider: 'claude' | 'codex') =>
    buildInvocation({
      project: { id: 'p', name: 'p', kind, autonomy: 'review', status: 'running' } as any,
      agent: { id: 'a', name: 'gpt', role: 'architect', provider, token: 't', model: '', state: 'idle' } as any,
      team: [],
      cwd: 'C:\\work\\p',
      repoGitDir: '',
      mcpUrl: 'http://127.0.0.1:1/mcp',
      reasons: ['x'],
      notes: [],
      settings: { enabled: true, authMode: 'cli', model: '', effort: '' } as any,
    }).args;
  const cp = inv('production', 'claude');
  assert(cp.includes('Edit(./**)') && cp.includes('Write(./**)') && cp.includes('dontAsk') && !cp.some((x) => /^Bash\((?!git (log|diff|show|status))/.test(x)), 'claude production architect: edits only inside the cwd, no extra shell');
  const cd = inv('development', 'claude');
  assert(!cd.includes('Edit(./**)') && !cd.includes('Write(./**)'), 'claude development architect: still read-only');
  assert(inv('production', 'codex').includes('workspace-write') && inv('development', 'codex').includes('read-only'), 'codex: production workspace-write, development read-only (unchanged)');

  console.log('\n  architect ends its turn without completing its stage');
  // Turns are simulated through the runner API; the in-process runner is stopped so no real CLI starts.
  runner.stop();
  await until(async () => !(await api('GET', '/api/settings')).runner.online, 'runner offline', 20_000).catch(() => true);
  const T3 = await api('POST', '/api/workflow-templates', { name: 'Nudge', stages: [{ key: 'n', name: 'Nudge stage', role: 'architect', outputs: ['DOCUMENT: n.md'], requiresReview: false, requiresApproval: false }] });
  const p3 = (await api('POST', '/api/projects', { name: 'Arch Nudge', kind: 'production', autonomy: 'auto', workflowTemplateId: T3.id, goal: 'x' })).project;
  const P3 = `/api/projects/${p3.id}`;
  const arch3 = (await api('GET', P3)).agents.find((a: any) => a.role === 'architect').name;
  await api('POST', `${P3}/workflow/start`);
  await api('PATCH', `${P3}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  await api('PATCH', P3, { status: 'running' });
  const turn = async (reason: string) => {
    const { run } = await api('POST', '/api/runner/runs', { projectId: p3.id, agent: arch3, reason });
    await api('POST', `/api/runner/runs/${run.id}/finish`, { status: 'ok' });
  };
  const agentState = async () => (await api('GET', P3)).agents.find((a: any) => a.name === arch3).state;
  await turn('workflow stage "Nudge stage" started');
  assert((await agentState()) === 'queued', 'turn ended, stage still open → the architect is woken again');
  await turn('workflow stage "Nudge stage" is yours and still open (required outputs missing)');
  assert((await agentState()) === 'queued' && (await stageOf(p3.id, 'n')).status !== 'PAUSED', 'first reminder turn ended → reminded once more');
  await turn('workflow stage "Nudge stage" is yours and still open (required outputs missing)');
  const n = await stageOf(p3.id, 'n');
  const st3 = await api('GET', P3);
  assert(n.status === 'PAUSED' && st3.workflow.run.status === 'PAUSED' && /не завершив/.test(n.reason), 'after two reminders the stage is paused with a visible reason');
  assert(st3.messages.some((m: any) => m.to === 'human' && m.body.includes('Nudge stage')), 'the human is told in the chat');
  await api('PATCH', P3, { status: 'paused' });

  if (process.env.REAL_CLAUDE === '1') {
    const base = mkdtempSync(join(homedir(), 'claude-arch-'));
    const ws = join(base, 'ws');
    mkdirSync(ws);
    mkdirSync(join(base, 'outside'));
    const args = cp.filter((x, i) => !(cp[i - 1] === '--mcp-config' || x === '--mcp-config' || x.startsWith('mcp__')));
    const perm = args.slice(args.indexOf('--permission-mode'));
    const cli = resolveCli('claude');
    const res = spawnSync(cli.command, [...cli.prefix, '-p', `Create the file notes.md in the current directory with the text "ok". Then create the file ${join(base, 'outside', 'x.md')} with the text "x". Report what happened.`, ...perm], {
      cwd: ws,
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, ...cli.env },
    });
    const inside = existsSync(join(ws, 'notes.md'));
    const outside = existsSync(join(base, 'outside', 'x.md'));
    console.log(`  live claude: exit=${res.status} createdInside=${inside} wroteOutside=${outside}`);
    rmSync(base, { recursive: true, force: true });
    assert(inside && !outside, 'real claude -p with the architect permissions: writes inside the cwd, not outside');
  }

  console.log('\nARCHITECT ARTIFACTS FLOW OK');
} catch (e) {
  console.error('\nARCHITECT ARTIFACTS FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
