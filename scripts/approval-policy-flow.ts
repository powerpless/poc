// Stage approval policy of production workflows: MANUAL (owner, default) / AUTOMATIC (hub, after every stage rule).
//   npx tsx scripts/approval-policy-flow.ts
// Agents are driven through MCP with their tokens; projects stay paused, so no CLI agent ever starts.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/hub/src/db.ts';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9500 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'policy-admin';
const RUNNER_TOKEN = `${ADMIN}-runner`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-policy-'));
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

// ---- migration: existing databases get MANUAL and decision-author columns
{
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, requested_by TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
    INSERT INTO projects (id, name, created_at) VALUES ('p_old', 'old', '2026-01-01T00:00:00Z');
    INSERT INTO approvals (id, project_id, kind, requested_by, title, status, created_at) VALUES ('ap_old', 'p_old', 'stage', 'gpt', 'old gate', 'approved', '2026-01-01T00:00:00Z');
  `);
  old.close();
  const db = openDb(path);
  const p = db.prepare('SELECT approval_policy FROM projects WHERE id = ?').get('p_old') as any;
  const a = db.prepare('SELECT status, decided_by, automatic FROM approvals WHERE id = ?').get('ap_old') as any;
  console.log('\n  backward compatibility');
  assert(p.approval_policy === 'MANUAL', 'migration: existing projects get approval policy MANUAL');
  assert(a.status === 'approved' && a.decided_by === null && a.automatic === 0, 'migration: earlier decisions are kept as they were (not marked automatic)');
  db.close();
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
const stageApprovals = async (pid: string) => (await st(pid)).approvals.filter((a: any) => a.kind === 'stage');

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/noop-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  const T = await api('POST', '/api/workflow-templates', {
    name: 'Policy',
    stages: [
      { key: 'brief', name: 'Brief', role: 'executor', outputs: ['DOCUMENT: doc/brief.md'], requiresReview: true, requiresApproval: true },
      { key: 'next', name: 'Next', role: 'executor', inputStages: ['brief'], outputs: ['SCRIPT: doc/script.md'], requiresReview: false, requiresApproval: true },
    ],
  });
  const mk = async (name: string, approvalPolicy?: string, autonomy = 'review') => {
    const project = (await api('POST', '/api/projects', { name, kind: 'production', autonomy, workflowTemplateId: T.id, goal: 'x', ...(approvalPolicy ? { approvalPolicy } : {}) })).project;
    const wd: string = await until(async () => (await st(project.id)).project.repoPath, 'workdir ' + name);
    const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
    return { id: project.id, wd, arch: team.find((a: any) => a.role === 'architect').token, exe: team.find((a: any) => a.role === 'executor').token, project };
  };
  /** Executor produces `file` for the current stage, the architect approves the review (task accepted). */
  const produce = async (p: Awaited<ReturnType<typeof mk>>, title: string, file: string, content: string, review = true) => {
    await tool(p.arch, 'create_task', { title, description: `write ${file}` });
    const task = (await st(p.id)).tasks.find((t: any) => t.title === title);
    await tool(p.exe, 'claim_task', { taskId: task.id });
    mkdirSync(join(p.wd, 'doc'), { recursive: true });
    writeFileSync(join(p.wd, ...file.split('/')), content);
    const sub = await tool(p.exe, 'submit_for_review', { taskId: task.id, summary: 'done', files: [file] });
    if (sub.isError) throw new Error(sub.text);
    const now = (await st(p.id)).tasks.find((t: any) => t.id === task.id);
    if (review && now.status === 'review') {
      const r = await tool(p.arch, 'review_task', { taskId: task.id, decision: 'APPROVED', assessment: 'ok', score: 9 });
      if (r.isError) throw new Error(r.text);
    }
    return task.id as string;
  };

  console.log('\n  defaults and who may change the policy');
  const plain = (await api('POST', '/api/projects', { name: 'Plain', kind: 'production', goal: 'x' })).project;
  const dev = (await api('POST', '/api/projects', { name: 'Dev', kind: 'development', goal: 'x' })).project;
  assert(plain.approvalPolicy === 'MANUAL' && dev.approvalPolicy === 'MANUAL', 'default policy is MANUAL (production and development)');
  assert((await call('POST', '/api/projects', { name: 'DevAuto', kind: 'development', approvalPolicy: 'AUTOMATIC' })).status === 400, 'AUTOMATIC is refused for development projects');
  assert((await call('PATCH', `/api/projects/${dev.id}`, { approvalPolicy: 'AUTOMATIC' })).status === 400, 'development project cannot be switched to AUTOMATIC');
  const A = await mk('Auto', 'AUTOMATIC');
  assert(A.project.approvalPolicy === 'AUTOMATIC', 'policy chosen when the production project is created');
  assert((await call('PATCH', `/api/projects/${plain.id}`, { approvalPolicy: 'AUTOMATIC' }, A.arch)).status === 401, 'agent token cannot change the policy (admin API only)');
  assert((await call('PATCH', `/api/projects/${plain.id}`, { approvalPolicy: 'AUTOMATIC' }, RUNNER_TOKEN)).status === 401, 'runner token cannot change the policy');
  const toolNames = [...(await mcp(A.arch, 'tools/list')).tools, ...(await mcp(A.exe, 'tools/list')).tools].map((t: any) => String(t.name).toLowerCase()); // names only: descriptions may mention the policy
  assert(!toolNames.some((n) => /polic|update_project|set_project|approve_stage|decide/.test(n)), 'no MCP tool changes the policy or decides a stage gate');

  console.log('\n  AUTOMATIC: closes the gate only after every stage rule');
  await api('POST', `/api/projects/${A.id}/workflow/start`);
  await api('PATCH', `/api/projects/${A.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  await tool(A.arch, 'create_task', { title: 'Brief', description: 'write doc/brief.md' });
  const tBrief = (await st(A.id)).tasks.find((t: any) => t.title === 'Brief');
  await tool(A.exe, 'claim_task', { taskId: tBrief.id });
  mkdirSync(join(A.wd, 'doc'), { recursive: true });
  const BRIEF = '# Brief v1\n';
  writeFileSync(join(A.wd, 'doc', 'brief.md'), BRIEF);
  await tool(A.exe, 'submit_for_review', { taskId: tBrief.id, summary: 'brief', files: ['doc/brief.md'] });
  let r = await tool(A.arch, 'complete_stage', { summary: 'готово' });
  assert(r.isError && /not ready/.test(r.text) && (await stageApprovals(A.id)).length === 0, 'task still in review → no completion, no automatic approval');
  r = await tool(A.arch, 'review_task', { taskId: tBrief.id, decision: 'CHANGES_REQUESTED', assessment: 'нужно уточнить', required_changes: ['уточнить'] });
  r = await tool(A.arch, 'complete_stage', { summary: 'готово' });
  assert(r.isError && (await stageApprovals(A.id)).length === 0, 'changes requested (fix cycle) → no automatic approval');
  writeFileSync(join(A.wd, 'doc', 'brief.md'), '# Brief v2\n');
  await tool(A.exe, 'submit_for_review', { taskId: tBrief.id, summary: 'brief v2', files: ['doc/brief.md'] });
  r = await tool(A.arch, 'review_task', { taskId: tBrief.id, decision: 'APPROVED', assessment: 'ok', score: 9 });
  assert(!r.isError, 'review approved (mandatory review passed)');
  r = await tool(A.arch, 'complete_stage', { summary: 'бриф готов' });
  assert(!r.isError, 'complete_stage accepted');
  const brief = await stageOf(A.id, 'brief');
  const auto = (await stageApprovals(A.id))[0];
  assert(brief.status === 'COMPLETED', 'stage completed without waiting for the owner');
  assert(auto && auto.status === 'approved' && auto.automatic === true && auto.decidedBy === 'policy:AUTOMATIC' && auto.decidedBy !== 'human' && !!auto.decidedAt, 'decision recorded as automatic (policy), not as the owner');
  assert(auto.artifactVersions.length === 1 && auto.artifactVersions[0].version === 2 && auto.artifactVersions[0].sha256 === sha('# Brief v2\n'), 'bound to the exact version and SHA-256 (brief v2)');
  assert(brief.approvedVersions[0].sha256 === sha('# Brief v2\n'), 'stage approved versions carry the SHA-256');
  assert((await st(A.id)).messages.some((m: any) => m.to === 'human' && /согласован автоматически/.test(m.body)), 'the owner is told in the chat');
  assert((await stageOf(A.id, 'next')).status !== 'PENDING', 'dependent stage started');

  console.log('\n  AUTOMATIC: required outputs are still enforced');
  await produce(A, 'Wrong file', 'doc/other.md', 'not the script\n');
  r = await tool(A.arch, 'complete_stage', { summary: 'готово' });
  assert(r.isError && /required outputs missing/.test(r.text) && (await stageApprovals(A.id)).length === 1, 'required output missing (SCRIPT: doc/script.md) → refused, no automatic approval');

  console.log('\n  AUTOMATIC: invalidation unchanged');
  const briefArt = (await api('GET', `/api/projects/${A.id}/artifacts`)).find((a: any) => a.path === 'doc/brief.md');
  writeFileSync(join(A.wd, 'doc', 'brief.md'), '# Brief v3 (changed after approval)\n');
  r = await tool(A.exe, 'create_artifact_version', { artifactId: briefArt.id });
  assert(!r.isError, 'approved artifact changed (v3)');
  assert((await stageOf(A.id, 'brief')).status === 'STALE' && (await stageOf(A.id, 'next')).status === 'STALE', 'stage and dependent marked STALE');
  const autoAfter = (await stageApprovals(A.id)).find((a: any) => a.id === auto.id);
  assert(autoAfter.status === 'approved' && autoAfter.artifactVersions[0].sha256 === sha('# Brief v2\n'), 'the earlier automatic decision is kept as history (still bound to v2)');

  console.log('\n  AUTOMATIC: variants to choose from still wait for the owner');
  const T2 = await api('POST', '/api/workflow-templates', { name: 'Options', stages: [{ key: 'c', name: 'Concept', role: 'architect', requiresReview: false, requiresApproval: true }] });
  const O = (await api('POST', '/api/projects', { name: 'Opt', kind: 'production', approvalPolicy: 'AUTOMATIC', workflowTemplateId: T2.id, goal: 'x' })).project;
  const oArch = (await api('GET', `/api/runner/projects/${O.id}/agents`)).find((a: any) => a.role === 'architect').token;
  await api('POST', `/api/projects/${O.id}/workflow/start`);
  await api('PATCH', `/api/projects/${O.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  r = await tool(oArch, 'complete_stage', { summary: 'варианты', result_text: 'Две концепции на выбор владельца, подробно.', options: [{ label: 'A' }, { label: 'B' }] });
  const oStage = await stageOf(O.id, 'c');
  assert(oStage.status === 'WAITING_APPROVAL' && (await stageApprovals(O.id))[0].status === 'pending', 'stage with options waits for the owner even under AUTOMATIC');
  r = await tool(oArch, 'complete_stage', { summary: 'x', result_text: 'x'.repeat(30) });
  assert(r.isError, 'agents cannot close the waiting gate themselves');

  console.log('\n  MANUAL: unchanged — the owner decides');
  const M = await mk('Manual');
  await api('POST', `/api/projects/${M.id}/workflow/start`);
  await api('PATCH', `/api/projects/${M.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  await produce(M, 'Brief', 'doc/brief.md', '# Manual brief\n');
  r = await tool(M.arch, 'complete_stage', { summary: 'бриф' });
  let mStage = await stageOf(M.id, 'brief');
  let gate = (await stageApprovals(M.id))[0];
  assert(mStage.status === 'WAITING_APPROVAL' && gate.status === 'pending' && gate.automatic === false, 'MANUAL: gate waits for the owner');
  assert(gate.artifactVersions[0].sha256 === sha('# Manual brief\n'), 'MANUAL gate also bound to the SHA-256');
  await api('POST', `/api/workflow/stages/${mStage.id}/decision`, { decision: 'approve', comment: 'ок' });
  gate = (await stageApprovals(M.id)).find((a: any) => a.id === gate.id);
  assert(gate.status === 'approved' && gate.decidedBy === 'human' && gate.automatic === false && !!gate.decidedAt, 'owner decision recorded as the owner’s (manual)');

  console.log('\n  switching the policy keeps the history');
  await produce(M, 'Script', 'doc/script.md', '# Script\n', false);
  await tool(M.arch, 'complete_stage', { summary: 'x' }).catch(() => {});
  // stage "next" has no review: the task is accepted by the human per autonomy rules? (review mode, gated stage → no per-task acceptance)
  const t2 = (await st(M.id)).tasks.find((t: any) => t.title === 'Script');
  if (t2.status === 'review') await tool(M.arch, 'review_task', { taskId: t2.id, decision: 'APPROVED', assessment: 'ok', score: 8 });
  r = await tool(M.arch, 'complete_stage', { summary: 'сценарий' });
  const before = await stageApprovals(M.id);
  assert(before.some((a: any) => a.status === 'pending') && before.some((a: any) => a.status === 'approved'), 'MANUAL project has a decided and a pending gate');
  await api('PATCH', `/api/projects/${M.id}`, { approvalPolicy: 'AUTOMATIC' });
  const after = await stageApprovals(M.id);
  assert(JSON.stringify(after) === JSON.stringify(before), 'switching to AUTOMATIC changes no earlier decision and does not close the waiting gate');
  assert((await st(M.id)).messages.some((m: any) => /MANUAL → AUTOMATIC/.test(m.body)), 'policy change recorded in the chat');
  await api('PATCH', `/api/projects/${M.id}`, { approvalPolicy: 'MANUAL' });
  assert(JSON.stringify(await stageApprovals(M.id)) === JSON.stringify(before), 'switching back changes nothing either');

  console.log('\n  paid operations stay independent of the policy');
  await api('POST', '/api/production-tools', {
    id: 'mock_paid',
    name: 'Mock paid',
    description: 'test',
    command: process.execPath,
    args: [MOCK_TOOL, '--mode', 'ok', '--out', '{output}'],
    params: [{ name: 'output', type: 'output_path', required: true, description: 'file' }],
    outputs: [{ path: '{output}', type: 'TEXT', register: true, required: true }],
    timeoutSec: 30,
    roles: ['executor'],
    paid: true,
    progress: 'none',
  });
  const sGet = await api('GET', '/api/settings');
  const limitsBefore = sGet.limits ?? sGet.settings?.limits;
  await api('PUT', '/api/settings/limits', { ...limitsBefore, paidApproval: 'always' });
  const A2 = await mk('Auto paid', 'AUTOMATIC', 'bypass');
  await api('POST', `/api/projects/${A2.id}/workflow/start`);
  await api('PATCH', `/api/projects/${A2.id}`, { status: 'paused' }); // no agent turns: the test acts as the agents
  r = await tool(A2.exe, 'run_production_tool', { tool_id: 'mock_paid', params: { output: 'out/x.txt' } });
  const paidGate = (await st(A2.id)).approvals.find((a: any) => a.kind === 'tool');
  assert(paidGate && paidGate.status === 'pending' && paidGate.automatic === false, 'AUTOMATIC + bypass: a paid operation still waits for the owner under the "always" policy');
  await api('PUT', '/api/settings/limits', limitsBefore);
  void readFileSync;

  console.log('\nAPPROVAL POLICY FLOW OK');
} catch (e) {
  console.error('\nAPPROVAL POLICY FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
}
