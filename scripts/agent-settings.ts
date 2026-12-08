// Tests for per-project agent settings (name, role, responsibilities, instructions, model).
//   npx tsx scripts/agent-settings.ts          protocol only (no LLM)
//   npx tsx scripts/agent-settings.ts --live   + a real claude executor follows custom instructions
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/hub/src/db.ts';
import { buildInvocation } from '../packages/runner/src/agents.ts';
import { Runner } from '../packages/runner/src/runner.ts';
import { DEFAULT_PROVIDER_SETTINGS } from '../packages/shared/src/index.ts';
import { DEFAULT_RESPONSIBILITIES } from '../packages/shared/src/prompt.ts';

const LIVE = process.argv.includes('--live');
const PORT = 9100 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'agents-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-agents-'));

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
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + what);
}

// ---- migration of a database created before this feature
{
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main', autonomy TEXT NOT NULL DEFAULT 'review', status TEXT NOT NULL DEFAULT 'paused',
      max_runs INTEGER NOT NULL DEFAULT 60, run_count INTEGER NOT NULL DEFAULT 0, max_iterations INTEGER NOT NULL DEFAULT 3, created_at TEXT NOT NULL);
    CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL,
      model TEXT, token TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'idle', last_run_at TEXT, inbox_cursor INTEGER NOT NULL DEFAULT 0);
    INSERT INTO projects (id, name, created_at) VALUES ('p_old', 'old', '2026-01-01');
    INSERT INTO agents (id, project_id, name, provider, role, model, token) VALUES ('a1', 'p_old', 'gpt', 'codex', 'architect', 'gpt-5.5', 't1');
  `);
  old.close();
  const db = openDb(path);
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get('a1') as any;
  assert(row.display_name === '' && row.responsibilities === null && row.instructions === '' && row.default_role === 'architect' && row.model === 'gpt-5.5', 'migration: old agents get new columns, default_role backfilled, data kept');
  db.close();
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
  return { status: r.status, json: (await r.json()) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const r = await call(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
let rpc = 0;
const tools = async (token: string) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/list' }),
  });
  return ((await r.json()) as any).result.tools.map((t: any) => t.name) as string[];
};
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });
  return ((await r.json()) as any).result.content[0].text as string;
};

let runner: Runner | null = null;
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  const { project } = await api('POST', '/api/projects', { name: 'Agents', goal: 'test' });
  const P = `/api/projects/${project.id}`;
  let st = await api('GET', P);
  const gpt0 = st.agents.find((a: any) => a.name === 'gpt');
  assert(gpt0.displayName === '' && gpt0.responsibilities === null && gpt0.instructions === '' && gpt0.defaultRole === 'architect' && gpt0.model === null, 'new agents start with defaults');

  // ---- default prompt
  let prev = await api('GET', `${P}/agents/gpt/prompt`);
  assert(prev.system.startsWith('=== SYSTEM PROTOCOL (mandatory) ===') && prev.system.includes('create_task') && prev.system.includes('review_task'), 'system protocol contains MCP/task workflow');
  assert(prev.responsibilities === DEFAULT_RESPONSIBILITIES.architect && !prev.full.includes('ADDITIONAL INSTRUCTIONS'), 'default responsibilities, no operator section');
  const defaultSystem = prev.system;

  // ---- edit
  const saved = await api('PATCH', `${P}/agents/gpt`, {
    displayName: 'Алиса',
    responsibilities: 'Планируй маленькими шагами. Следи за безопасностью.',
    instructions: 'Пиши все сообщения на русском языке.',
    model: 'gpt-6-sol',
  });
  assert(saved.displayName === 'Алиса' && saved.model === 'gpt-6-sol' && saved.name === 'gpt', 'settings saved, address unchanged');
  prev = await api('GET', `${P}/agents/gpt/prompt`);
  assert(prev.full.includes('Пиши все сообщения на русском языке.') && prev.full.includes('Следи за безопасностью.') && !prev.full.includes(DEFAULT_RESPONSIBILITIES.architect), 'prompt uses saved responsibilities and instructions');
  assert(prev.full.indexOf('=== SYSTEM PROTOCOL') < prev.full.indexOf('=== AGENT SETTINGS: RESPONSIBILITIES') && prev.full.indexOf('=== AGENT SETTINGS: RESPONSIBILITIES') < prev.full.indexOf('=== AGENT SETTINGS: ADDITIONAL INSTRUCTIONS'), 'mandatory protocol first, user sections after');
  assert(prev.full.includes('=== INSTRUCTION PRIORITY') && prev.full.includes('1. SYSTEM PROTOCOL'), 'precedence (priority section) present');
  assert(prev.system.replace('"Алиса" — your hub address is "gpt"', '"gpt"') === defaultSystem, 'system protocol unchanged by user edits (except the name)');
  assert(prev.system.includes('create_task') && prev.system.includes('review_task'), 'mandatory MCP instructions survive edits');

  // ---- empty responsibilities = explicitly none; instructions clearing
  await api('PATCH', `${P}/agents/claude`, { responsibilities: '', instructions: '  ' });
  const cprev = await api('GET', `${P}/agents/claude/prompt`);
  assert(!cprev.full.includes('=== AGENT SETTINGS: RESPONSIBILITIES') && cprev.system.includes('submit_for_review'), 'empty responsibilities omitted, protocol kept');

  // ---- validation
  assert((await call('PATCH', `${P}/agents/gpt`, { model: 'bad model; rm -rf' })).status === 400, 'invalid model id rejected');
  assert((await call('PATCH', `${P}/agents/gpt`, { displayName: 'x'.repeat(61) })).status === 400, 'too long name rejected');
  assert((await call('PATCH', `${P}/agents/nobody`, { instructions: 'x' })).status === 404, 'unknown agent → 404');

  // ---- runner uses the current DB settings on every turn
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const inv = (name: string, t = team) =>
    buildInvocation({
      project: st.project,
      agent: t.find((a: any) => a.name === name),
      team: t,
      cwd: dir,
      repoGitDir: dir,
      mcpUrl: 'http://hub/mcp',
      reasons: ['test'],
      notes: [],
      settings: DEFAULT_PROVIDER_SETTINGS,
    });
  const g = inv('gpt');
  assert(g.stdin.includes('Пиши все сообщения на русском языке.') && g.args.join(' ').includes('-m gpt-6-sol'), 'runner: codex invocation gets instructions + selected model');
  await api('PATCH', `${P}/agents/claude`, { model: 'sonnet', instructions: 'Use TypeScript.' });
  const team2 = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const c = inv('claude', team2);
  assert(c.stdin.includes('Use TypeScript.') && c.args.join(' ').includes('--model sonnet') && c.stdin.includes('"Алиса" (address "gpt", architect)'), 'runner: claude invocation gets latest instructions, model, teammate name');

  // ---- MCP shows names
  const gptTok = team2.find((a: any) => a.name === 'gpt').token;
  const claudeTok = team2.find((a: any) => a.name === 'claude').token;
  assert((await tool(gptTok, 'get_context')).includes('You are "Алиса [address: gpt]" — architect'), 'get_context shows display name and address');

  // ---- role swap
  const created = await tool(gptTok, 'create_task', { title: 'T1 task', description: 'x' });
  assert(created.startsWith('Created'), 'architect can create a task');
  const swapBlocked = await call('PATCH', `${P}/agents/claude`, { role: 'architect' });
  assert(swapBlocked.status === 409, 'role change blocked while tasks are open');
  st = await api('GET', P);
  await api('POST', `${P}/tasks/${st.tasks[0].id}/cancel`);
  await api('PATCH', `${P}/agents/claude`, { role: 'architect' });
  st = await api('GET', P);
  const roleOf = (n: string) => st.agents.find((a: any) => a.name === n).role;
  assert(roleOf('claude') === 'architect' && roleOf('gpt') === 'executor', 'roles swapped: still one architect + one executor');
  assert((await tools(claudeTok)).includes('create_task') && (await tools(gptTok)).includes('submit_for_review'), 'MCP tool sets follow the new roles immediately');
  const swapped = await api('GET', `${P}/agents/gpt/prompt`);
  assert(swapped.system.includes('Role: EXECUTOR') && swapped.full.includes('Следи за безопасностью.'), 'prompt follows new role; custom responsibilities kept');

  // ---- reset
  await api('POST', `${P}/agents/gpt/reset`);
  st = await api('GET', P);
  const gpt = st.agents.find((a: any) => a.name === 'gpt');
  assert(gpt.displayName === '' && gpt.responsibilities === null && gpt.instructions === '' && gpt.model === null && gpt.role === 'architect', 'reset restores name, responsibilities, instructions, model, role');
  assert(roleOf('claude') === 'executor', 'reset swaps the other agent back');
  const resetPrev = await api('GET', `${P}/agents/gpt/prompt`);
  assert(resetPrev.system === defaultSystem && resetPrev.responsibilities === DEFAULT_RESPONSIBILITIES.architect, 'prompt after reset equals the default');

  if (LIVE) {
    console.log('\n  live: real claude executor with custom name + instructions…');
    await api('PATCH', `${P}/agents/claude`, {
      displayName: 'Борис',
      model: null,
      instructions: 'When you call submit_for_review, the summary MUST start with the exact word BANANA.',
    });
    runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: (m) => console.log('    [runner]', m) });
    await runner.start();
    await api('PATCH', P, { maxRuns: 1 });
    await api('POST', `${P}/tasks`, { title: 'Create hello.txt', description: 'Create hello.txt containing the single word hello. Commit it.' });
    await api('PATCH', P, { status: 'running' });
    const done = await until(
      async () => {
        const s = await api('GET', P);
        const t = s.tasks.find((x: any) => x.title === 'Create hello.txt');
        return t?.status === 'review' && s.agents.every((a: any) => a.state !== 'running') && t;
      },
      'executor submit',
      8 * 60_000,
    );
    console.log('    summary:', JSON.stringify(done.summary.slice(0, 120)));
    assert(done.summary.startsWith('BANANA'), 'live: executor followed the custom instruction');
  }

  console.log('\nAGENT SETTINGS OK');
} catch (e) {
  console.error('\nAGENT SETTINGS FAILED:', e);
  process.exitCode = 1;
} finally {
  runner?.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
