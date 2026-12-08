// Live check: a real architect (codex) mines the review history and proposes a knowledge-base rule.
// Review history is seeded through MCP; then the architect gets exactly one turn (maxRuns 1).
//   npx tsx scripts/knowledge-live.ts
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9700 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'kb-live';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-kb-live-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const assert = (c: unknown, m: string) => {
  if (!c) throw new Error('ASSERT: ' + m);
  console.log('  ✓', m);
};
const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const tool = async (token: string, name: string, args: Record<string, unknown>) => {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return ((await r.json()) as any).result.content[0].text as string;
};
const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: (m) => console.log('    [runner]', m) });
try {
  for (let i = 0; i < 60 && !(await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(300);
  await runner.start();
  const prof = await api('POST', '/api/profiles', { name: 'Тексты для кофеен', generalInstructions: 'Пиши по-русски.' });
  const { project } = await api('POST', '/api/projects', {
    name: 'KB live',
    kind: 'production',
    profileId: prof.id,
    autonomy: 'auto',
    maxRuns: 1,
    goal: 'Анализ опыта: новых задач не создавать.',
  });
  const P = `/api/projects/${project.id}`;
  let wd = '';
  for (let i = 0; i < 60 && !wd; i++) {
    await sleep(500);
    wd = (await api('GET', P)).project.repoPath;
  }
  const ag = await api('GET', `/api/runner/projects/${project.id}/agents`);
  const arch = ag.find((a: any) => a.role === 'architect').token;
  const exe = ag.find((a: any) => a.role === 'executor').token;
  mkdirSync(join(wd, 'docs'), { recursive: true });
  const findings = [
    ['Слоганы для витрины', 'Слишком длинные слоганы: сократите каждый до 7 слов'],
    ['Слоганы для меню', 'Слоганы длинные, сократите до 7 слов'],
    ['Слоган для соцсетей', 'Слоган слишком длинный — максимум 7 слов'],
  ];
  for (const [i, [title, change]] of findings.entries()) {
    const t = await api('POST', `${P}/tasks`, { title, description: 'Короткие слоганы' });
    writeFileSync(join(wd, 'docs', `s${i}.md`), 'Очень длинный слоган про утренний кофе и тёплую атмосферу нашей уютной кофейни');
    await tool(exe, 'submit_for_review', { taskId: t.id, summary: 'готово', files: [`docs/s${i}.md`] });
    await tool(arch, 'review_task', { taskId: t.id, decision: 'CHANGES_REQUESTED', assessment: 'Не соответствует.', required_changes: [change] });
    await api('POST', `${P}/tasks/${t.id}/cancel`);
  }
  await api('PATCH', P, { status: 'running' });
  await api('POST', `${P}/messages`, {
    to: 'gpt',
    body: 'Проверь review_insights. Если видишь повторяющуюся проблему, предложи одно правило в базу знаний через kb_propose_rule со ссылками на задачи и ревью. Новые задачи не создавай.',
  });
  let s: any;
  for (let i = 0; i < 600; i++) {
    await sleep(1000);
    s = await api('GET', P);
    if (s.project.runCount >= 1 && s.agents.every((a: any) => !['running', 'queued'].includes(a.state))) break;
  }
  await api('PATCH', P, { status: 'paused' });
  const props = (await api('GET', `/api/profiles/${prof.id}`)).proposals;
  for (const p of props) {
    console.log(`\n  proposal by ${p.author}: [${p.category}/${p.scope}] ${p.title}\n    rule: ${p.body}\n    rationale: ${p.rationale}\n    sources: ${JSON.stringify(p.sources)}`);
  }
  assert(props.length >= 1, 'the real architect proposed a rule from the review history');
  assert(props[0].sources.some((x: any) => x.reviewId) && props[0].status === 'DRAFT', 'proposal is a DRAFT with review sources');
  assert(s.approvals.some((a: any) => a.kind === 'knowledge' && a.status === 'pending'), 'waiting for the user’s approval');
  assert(s.tasks.every((t: any) => t.status === 'cancelled'), 'no new tasks were created');
  console.log('\nKNOWLEDGE LIVE OK');
} catch (e) {
  console.error('\nKNOWLEDGE LIVE FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
