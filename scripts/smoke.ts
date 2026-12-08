// End-to-end smoke test of the hub protocol without real LLMs.
// Starts a hub on a temp DB, then plays architect + executor via MCP calls.
// Usage: npx tsx scripts/smoke.ts
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'smoke-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-smoke-'));

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j as any;
};
let rpcId = 0;
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j: any = await r.json();
  if (j.error || j.result?.isError) throw new Error(`${name}: ${JSON.stringify(j.error ?? j.result)}`);
  return j.result.content[0].text as string;
};
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};

try {
  for (let i = 0; ; i++) {
    try {
      await fetch(`${BASE}/api/health`);
      break;
    } catch {
      if (i > 60) throw new Error('hub did not start');
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Socket to observe wake events, like a runner would.
  const wakes: string[] = [];
  const merges: any[] = [];
  const ws = new (WebSocket as any)(`${BASE.replace('http', 'ws')}/ws`, { headers: { authorization: `Bearer ${ADMIN}` } }) as WebSocket;
  ws.onmessage = (ev) => {
    const e = JSON.parse(String(ev.data));
    if (e.type === 'agent.wake') wakes.push(e.agent);
    if (e.type === 'task.merge') merges.push(e);
  };
  await new Promise((r) => (ws.onopen = r));

  const { project } = await api('POST', '/api/projects', { name: 'smoke', goal: 'test', autonomy: 'auto', maxIterations: 1 });
  const agents = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const gpt = agents.find((a: any) => a.role === 'architect');
  const claude = agents.find((a: any) => a.role === 'executor');
  assert(gpt.name === 'gpt' && claude.name === 'claude', 'default agents gpt (architect) + claude (executor)');

  await api('PATCH', `/api/projects/${project.id}`, { status: 'running' });
  await new Promise((r) => setTimeout(r, 100));
  assert(wakes.includes('gpt'), 'starting project wakes the architect');

  const ctx = await tool(gpt.token, 'get_context');
  assert(ctx.includes('architect'), 'get_context works');

  await tool(gpt.token, 'create_task', { title: 'Write hello.py', description: 'prints hello' });
  const tasks = (await api('GET', `/api/projects/${project.id}`)).tasks;
  const t = tasks[0];
  assert(t.status === 'todo' && t.assignee === 'claude', 'task created and assigned to claude');
  await new Promise((r) => setTimeout(r, 50));
  assert(wakes.includes('claude'), 'executor woken');

  // Executor must not have architect tools.
  let denied = false;
  try {
    await tool(claude.token, 'create_task', { title: 'nope', description: 'x' });
  } catch {
    denied = true;
  }
  assert(denied, 'executor cannot create tasks');

  await tool(claude.token, 'claim_task', { taskId: t.id });
  await tool(claude.token, 'submit_for_review', { taskId: t.id, summary: 'added hello.py' });
  const inbox = await tool(gpt.token, 'read_inbox');
  assert(inbox.includes('ready for review'), 'architect inbox has review request');
  assert((await tool(gpt.token, 'read_inbox')) === 'Inbox empty.', 'inbox cursor advances');

  await tool(gpt.token, 'review_task', { taskId: t.id, decision: 'reject', notes: 'add a test' });
  assert((await tool(claude.token, 'read_inbox')).includes('add a test'), 'rejection notes delivered');

  await tool(claude.token, 'submit_for_review', { taskId: t.id, summary: 'with test' });
  await tool(gpt.token, 'review_task', { taskId: t.id, decision: 'reject', notes: 'still bad' });
  let st = await api('GET', `/api/projects/${project.id}`);
  assert(st.approvals.some((a: any) => a.kind === 'escalation' && a.status === 'pending') && st.tasks[0].status === 'paused' && st.tasks[0].pausedReason, 'paused with escalation once the fix-cycle limit (1) is exhausted');

  const esc = st.approvals.find((a: any) => a.kind === 'escalation');
  await api('POST', `/api/approvals/${esc.id}`, { decision: 'approved', response: 'try once more' });
  await tool(claude.token, 'submit_for_review', { taskId: t.id, summary: 'fixed' });
  await tool(gpt.token, 'review_task', { taskId: t.id, decision: 'approve', notes: 'lgtm' });
  await new Promise((r) => setTimeout(r, 50));
  assert(merges.length === 1 && merges[0].branch === 'hub/claude', 'auto mode emits merge request');

  await api('POST', '/api/runner/merge-result', { projectId: project.id, taskId: t.id, ok: true, info: 'merged' });
  st = await api('GET', `/api/projects/${project.id}`);
  assert(st.tasks[0].status === 'done', 'task done after merge');

  // Review mode gates merges behind a human.
  await api('PATCH', `/api/projects/${project.id}`, { autonomy: 'review' });
  await tool(gpt.token, 'create_task', { title: 'Task 2', description: 'x' });
  st = await api('GET', `/api/projects/${project.id}`);
  const t2 = st.tasks.find((x: any) => x.title === 'Task 2');
  await tool(claude.token, 'submit_for_review', { taskId: t2.id, summary: 'done' });
  await tool(gpt.token, 'review_task', { taskId: t2.id, decision: 'approve', notes: 'ok' });
  st = await api('GET', `/api/projects/${project.id}`);
  assert(st.approvals.some((a: any) => a.kind === 'merge' && a.status === 'pending'), 'review mode requires human merge approval');
  assert(merges.length === 1, 'no merge emitted before approval');

  // Run budget.
  await api('PATCH', `/api/projects/${project.id}`, { maxRuns: 1 });
  const r1 = await api('POST', '/api/runner/runs', { projectId: project.id, agent: 'gpt', reason: 'x' });
  assert(r1.run?.status === 'running', 'run started within budget');
  await api('POST', `/api/runner/runs/${r1.run.id}/finish`, { status: 'ok' });
  const r2 = await api('POST', '/api/runner/runs', { projectId: project.id, agent: 'gpt', reason: 'x' });
  st = await api('GET', `/api/projects/${project.id}`);
  assert(r2.run === null && st.project.status === 'paused', 'run cap pauses project');
  // Deleting messages, clearing the chat, deleting the project.
  st = await api('GET', `/api/projects/${project.id}`);
  const firstMsg = st.messages[0];
  await api('DELETE', `/api/projects/${project.id}/messages/${firstMsg.id}`);
  st = await api('GET', `/api/projects/${project.id}`);
  assert(!st.messages.some((m: any) => m.id === firstMsg.id), 'single message deleted');
  await api('DELETE', `/api/projects/${project.id}/messages`);
  st = await api('GET', `/api/projects/${project.id}`);
  assert(st.messages.length === 0 && st.tasks.length > 0, 'chat cleared, tasks kept');
  await api('POST', `/api/projects/${project.id}/messages`, { to: 'gpt', body: 'after clear' });
  assert((await tool(gpt.token, 'read_inbox')).includes('after clear'), 'inbox works after clear');
  await api('DELETE', `/api/projects/${project.id}`);
  assert(!(await api('GET', '/api/projects')).some((p: any) => p.id === project.id), 'project deleted');
  let gone = false;
  try {
    await tool(gpt.token, 'get_context');
  } catch {
    gone = true;
  }
  assert(gone, 'agent tokens of a deleted project stop working');

  ws.close();
  console.log('\nSMOKE OK');
} catch (e) {
  console.error('\nSMOKE FAILED:', e);
  process.exitCode = 1;
} finally {
  hub.kill();
}
