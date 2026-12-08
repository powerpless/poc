// Automatic review cycle tests with mock agents (no LLM): the runner starts scripts/mock-agent.mjs
// instead of codex/claude, and the mock talks to the hub only through MCP — like a real agent.
//   npx tsx scripts/review-flow.ts
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb } from '../apps/hub/src/db.ts';
import { Store } from '../apps/hub/src/store.ts';
import { Runner } from '../packages/runner/src/runner.ts';
import type { HubEvent } from '../packages/shared/src/index.ts';

const PORT = 9400 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'review-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-review-'));
const LOG = join(dir, 'mock.log');
process.env.MOCK_LOG = LOG;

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
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + what);
}
const runsOf = (project: string) =>
  (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((r: any) => r.project === project);
const count = (project: string, role: string) => runsOf(project).filter((r: any) => r.role === role).length;

// ---- store-level guard: nobody approves their own work, not even if a task is assigned to the architect
{
  const store = new Store(openDb(':memory:'));
  const st = store.createProject({ name: 'unit', kind: 'development' });
  const pid = st.project.id;
  const t = store.createTask(pid, 'human', 'Self-review attempt', 'x', 'gpt');
  store.submitForReview(pid, 'gpt', t.id, 'done');
  let denied = '';
  try {
    store.reviewTask(pid, 'gpt', t.id, { decision: 'APPROVED', assessment: 'mine' });
  } catch (e) {
    denied = (e as Error).message;
  }
  assert(denied.includes('nobody can approve their own work'), 'backend: an agent cannot approve a task it executed');
  let notArch = '';
  const t2 = store.createTask(pid, 'human', 'Executor review attempt', 'x');
  store.submitForReview(pid, 'claude', t2.id, 'done');
  try {
    store.reviewTask(pid, 'claude', t2.id, { decision: 'APPROVED', assessment: 'mine' });
  } catch (e) {
    notArch = (e as Error).message;
  }
  assert(notArch.includes('only the architect can review'), 'backend: the executor cannot review at all');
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
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j: any = await r.json();
  if (j.error) return { text: j.error.message as string, isError: true };
  return { text: j.result.content[0].text as string, isError: !!j.result.isError };
};
const idle = (s: any) => s.agents.every((a: any) => a.state !== 'running' && a.state !== 'queued');

const runner = new Runner({
  hubUrl: BASE,
  token: RUNNER_TOKEN,
  workspace: join(dir, 'ws'),
  log: () => {},
  agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] },
});

try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  const events: HubEvent[] = [];
  const ws = new (WebSocket as any)(`${BASE.replace('http', 'ws')}/ws`, { headers: { authorization: `Bearer ${ADMIN}` } }) as WebSocket;
  ws.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // ================= A. full automatic cycle: v1 rejected, v2 approved
  console.log('\n  A. automatic cycle (production, auto)');
  const A = (await api('POST', '/api/projects', { name: 'Cycle', kind: 'production', autonomy: 'auto', goal: '[scenario:fix-once] слоган' })).project;
  await until(async () => (await api('GET', `/api/projects/${A.id}`)).project.repoPath, 'workdir A');
  const msgsBefore = (await api('GET', `/api/projects/${A.id}`)).messages.filter((m: any) => m.from === 'human').length;
  await api('PATCH', `/api/projects/${A.id}`, { status: 'running' });
  const sA = await until(
    async () => {
      const s = await api('GET', `/api/projects/${A.id}`);
      return s.tasks[0]?.status === 'done' && s.messages.some((m: any) => m.body === 'Цель выполнена.') && idle(s) && s;
    },
    'cycle A done',
  );
  await sleep(2500); // nothing else must start afterwards
  const tA = sA.tasks[0];
  const rA = sA.reviews.filter((r: any) => r.taskId === tA.id);
  const art = sA.artifacts[0];
  assert(rA.length === 2 && rA[0].decision === 'CHANGES_REQUESTED' && rA[1].decision === 'APPROVED', 'reviews: CHANGES_REQUESTED, then APPROVED');
  assert(rA[0].iteration === 1 && rA[1].iteration === 2 && tA.submissions === 2 && tA.iterations === 1, 'iteration numbers (1, 2) and one fix cycle used');
  assert(rA[0].artifactVersions[0].version === 1 && rA[1].artifactVersions[0].version === 2 && art.latestVersion === 2, 'each review is bound to the version it checked (v1, v2)');
  assert(
    rA[0].reviewer === 'gpt' && rA[0].score === 4 && rA[0].requiredChanges[0].includes('кофе') && rA[0].comments[0].artifactId === art.id && rA[0].assessment && rA[0].createdAt,
    'structured review: reviewer, score, assessment, comments, required changes, date',
  );
  assert(count(A.id, 'architect') === 3 && count(A.id, 'executor') === 2, `exactly 3 architect + 2 executor runs (got ${count(A.id, 'architect')} + ${count(A.id, 'executor')})`);
  assert((await api('GET', `/api/projects/${A.id}`)).messages.filter((m: any) => m.from === 'human').length === msgsBefore, 'no human messages were needed to drive the cycle');
  assert(readFileSync(join(sA.project.repoPath, 'docs', 'slogan.md'), 'utf8').includes('кофе'), 'final file contains the fix');

  // ================= B. limit exhausted → paused → human decides
  console.log('\n  B. fix-cycle limit (maxIterations = 1)');
  const B = (await api('POST', '/api/projects', { name: 'Limit', kind: 'production', autonomy: 'auto', maxIterations: 1, goal: '[scenario:always-reject] слоган' })).project;
  await until(async () => (await api('GET', `/api/projects/${B.id}`)).project.repoPath, 'workdir B');
  await api('PATCH', `/api/projects/${B.id}`, { status: 'running' });
  const sB = await until(
    async () => {
      const s = await api('GET', `/api/projects/${B.id}`);
      return s.tasks[0]?.status === 'paused' && idle(s) && s;
    },
    'B paused',
  );
  await sleep(3000);
  const tB = (await api('GET', `/api/projects/${B.id}`)).tasks[0];
  assert(tB.status === 'paused' && tB.pausedReason.includes('Лимит'), 'task paused with a reason after the limit');
  assert(sB.reviews.length === 2 && sB.reviews.every((r: any) => r.decision === 'CHANGES_REQUESTED'), 'two reviews: first fix cycle allowed, second exceeds the limit');
  assert(sB.approvals.some((a: any) => a.kind === 'escalation' && a.status === 'pending' && a.taskId === tB.id), 'human decision requested (escalation)');
  assert(count(B.id, 'executor') === 2, 'executor not activated again while paused');
  assert((await call('POST', `/api/projects/${B.id}/agents/claude/wake`)).status === 200 && (await sleep(2500), count(B.id, 'executor') === 2), 'manual wake does not start an executor without an open task');

  await api('POST', `/api/projects/${B.id}/tasks/${tB.id}/resume`, { comment: 'попробуй ещё' });
  let st = await api('GET', `/api/projects/${B.id}`);
  assert(st.tasks[0].status === 'todo' && st.tasks[0].iterations === 0 && !st.approvals.some((a: any) => a.status === 'pending'), 'resume: counter reset, escalation closed');
  await until(async () => (await api('GET', `/api/projects/${B.id}`)).tasks[0].status === 'paused' && count(B.id, 'executor') === 4, 'B paused again', 60_000);
  assert(true, 'resumed task ran the allowed cycles and paused again');
  await api('POST', `/api/projects/${B.id}/tasks/${tB.id}/accept`, { comment: 'годится' });
  st = await api('GET', `/api/projects/${B.id}`);
  const lastB = st.reviews.at(-1);
  assert(st.tasks[0].status === 'done' && lastB.reviewer === 'human' && lastB.decision === 'APPROVED' && lastB.artifactVersions[0].version === st.artifacts[0].latestVersion, 'accept as is: human APPROVED bound to the last submitted version');
  await api('PATCH', `/api/projects/${B.id}`, { status: 'paused' });

  // ================= C. executor cannot approve itself; approval does not carry over to a new version
  console.log('\n  C. self-approval and version change after approval (review mode)');
  const C = (await api('POST', '/api/projects', { name: 'Self', kind: 'production', autonomy: 'review', goal: '[scenario:self-approve] слоган' })).project;
  await until(async () => (await api('GET', `/api/projects/${C.id}`)).project.repoPath, 'workdir C');
  await api('PATCH', `/api/projects/${C.id}`, { status: 'running' });
  const sC = await until(
    async () => {
      const s = await api('GET', `/api/projects/${C.id}`);
      return s.tasks[0]?.status === 'merge_pending' && idle(s) && s;
    },
    'C awaiting acceptance',
  );
  await api('PATCH', `/api/projects/${C.id}`, { status: 'paused' });
  const selfTries = runsOf(C.id).flatMap((r: any) => r.actions).filter((a: string) => a.startsWith('self review_task'));
  assert(selfTries.length >= 1 && selfTries.every((a: string) => a.includes('DENIED')), 'executor self-approval attempts denied');
  assert(sC.reviews.every((r: any) => r.reviewer === 'gpt'), 'only the architect reviewed');
  const accept = sC.approvals.find((a: any) => a.kind === 'merge' && a.status === 'pending');
  assert(accept.artifactVersions[0].version === 2, 'acceptance approval bound to the reviewed v2');

  const tokC = (await api('GET', `/api/runner/projects/${C.id}/agents`)).find((a: any) => a.role === 'executor').token;
  writeFileSync(join(sC.project.repoPath, 'docs', 'slogan.md'), 'Слоган v3\nКофе после ревью\n');
  const nv = await tool(tokC, 'create_artifact_version', { artifactId: sC.artifacts[0].id, note: 'после ревью' });
  st = await api('GET', `/api/projects/${C.id}`);
  assert(nv.text.includes('v3') && st.approvals.find((a: any) => a.id === accept.id).status === 'superseded' && st.tasks[0].status === 'in_progress', 'new version after approval → pending acceptance superseded, task back to the executor');
  const late = await call('POST', `/api/approvals/${accept.id}`, { decision: 'approved' });
  assert(late.status === 409, 'the old approval cannot be applied to the new version');

  // In-review lock: resubmit, then try to change the artifact while it is under review.
  await tool(tokC, 'submit_for_review', { taskId: st.tasks[0].id, summary: 'v3', files: ['docs/slogan.md'] });
  writeFileSync(join(sC.project.repoPath, 'docs', 'slogan.md'), 'Слоган v4\nтихо поменял\n');
  const locked = await tool(tokC, 'create_artifact_version', { artifactId: sC.artifacts[0].id });
  assert(locked.isError && locked.text.includes('under review'), 'artifact cannot be changed while its task is under review');
  writeFileSync(join(sC.project.repoPath, 'docs', 'slogan.md'), 'Слоган v3\nКофе после ревью\n');

  // ================= D. duplicate events / duplicate runs
  console.log('\n  D. duplicate events and runs');
  const gptC = (await api('GET', `/api/runner/projects/${C.id}/agents`)).find((a: any) => a.role === 'architect').token;
  const tC = st.tasks[0].id;
  const r1 = await tool(gptC, 'review_task', { taskId: tC, decision: 'APPROVED', assessment: 'ok' });
  const r2 = await tool(gptC, 'review_task', { taskId: tC, decision: 'APPROVED', assessment: 'ok again' });
  assert(!r1.isError && r2.isError && r2.text.includes('not in review'), 'second review of the same submission rejected');
  const dupSubmit = await tool(tokC, 'submit_for_review', { taskId: tC, summary: 'again', files: ['docs/slogan.md'] });
  assert(dupSubmit.isError, 'duplicate submit rejected (task already decided)');
  st = await api('GET', `/api/projects/${C.id}`);
  const ap = st.approvals.find((a: any) => a.kind === 'merge' && a.status === 'pending');
  await api('POST', `/api/approvals/${ap.id}`, { decision: 'approved' });
  assert((await call('POST', `/api/approvals/${ap.id}`, { decision: 'approved' })).status === 409, 'approval cannot be resolved twice');
  assert((await api('GET', `/api/projects/${C.id}`)).tasks[0].status === 'done', 'task done after human acceptance');

  // Wake storm: many wake requests → one run.
  const D = (await api('POST', '/api/projects', { name: 'Storm', kind: 'production', autonomy: 'review', goal: '[scenario:fix-once] x' })).project;
  await until(async () => (await api('GET', `/api/projects/${D.id}`)).project.repoPath, 'workdir D');
  await api('POST', `/api/projects/${D.id}/tasks`, { title: 'Слоган', description: 'docs/slogan.md' });
  await api('PATCH', `/api/projects/${D.id}`, { status: 'running' });
  await Promise.all(Array.from({ length: 6 }, () => api('POST', `/api/projects/${D.id}/agents/claude/wake`)));
  await until(async () => (await api('GET', `/api/projects/${D.id}`)).tasks[0].status === 'review' || (await api('GET', `/api/projects/${D.id}`)).tasks[0].status === 'todo' && count(D.id, 'executor') >= 1, 'D first submit');
  await api('PATCH', `/api/projects/${D.id}`, { status: 'paused' });
  await sleep(2500);
  assert(count(D.id, 'executor') === 1, `6 duplicate wake requests + project start → exactly 1 executor run (got ${count(D.id, 'executor')})`);

  // ================= E. development workflow unchanged (git commit → review → merge)
  console.log('\n  E. development workflow');
  const E = (await api('POST', '/api/projects', { name: 'Dev', autonomy: 'auto', goal: '[scenario:fix-once] dev' })).project;
  await until(async () => (await api('GET', `/api/projects/${E.id}`)).project.repoPath, 'repo E');
  await api('PATCH', `/api/projects/${E.id}`, { status: 'running' });
  const sE = await until(
    async () => {
      const s = await api('GET', `/api/projects/${E.id}`);
      return s.tasks[0]?.status === 'done' && idle(s) && s;
    },
    'E merged',
  );
  await api('PATCH', `/api/projects/${E.id}`, { status: 'paused' });
  const mainLog = execFileSync('git', ['log', '--oneline', 'main'], { cwd: sE.project.repoPath, encoding: 'utf8' });
  assert(mainLog.includes('Merge hub/claude') && existsSync(join(sE.project.repoPath, 'docs', 'slogan.md')), 'development: commit merged into main by the runner');
  assert(sE.reviews.length === 1 && sE.reviews[0].decision === 'APPROVED' && sE.reviews[0].artifactVersions.length === 0, 'development reviews recorded too (no artifact versions)');

  ws.close();
  console.log('\nREVIEW FLOW OK');
} catch (e) {
  console.error('\nREVIEW FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
