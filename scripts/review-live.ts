// Live check of the automatic review cycle with real agents (codex architect + claude executor).
// The architect is instructed (agent settings) to request at least one change on the first submission,
// so the cycle goes: v1 → CHANGES_REQUESTED → v2 → APPROVED, without any human messages.
//   npx tsx scripts/review-live.ts
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9500 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'live-review';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-review-live-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: (m) => console.log('    [runner]', m) });
try {
  for (let i = 0; i < 60; i++) {
    if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break;
    await sleep(300);
  }
  await runner.start();
  const { project } = await api('POST', '/api/projects', {
    name: 'Live Review',
    kind: 'production',
    autonomy: 'auto',
    maxRuns: 10,
    goal: 'ONE deliverable: docs/tagline.md — three short Russian taglines for a coffee shop, one per line. Plan it as a single task with clear acceptance criteria. Report to the human when accepted.',
  });
  const P = `/api/projects/${project.id}`;
  await api('PATCH', `${P}/agents/gpt`, {
    instructions:
      'Testing the review loop: on the FIRST submission of any task always return CHANGES_REQUESTED with at least one concrete required change (for example: add a heading line "# Слоганы"). Approve a later submission if it fixes everything.',
  });
  for (let i = 0; i < 60 && !(await api('GET', P)).project.repoPath; i++) await sleep(500);
  await api('PATCH', P, { status: 'running' });
  let s: any;
  for (let i = 0; i < 900; i++) {
    s = await api('GET', P);
    const done = s.tasks.length && s.tasks.every((t: any) => ['done', 'cancelled', 'paused'].includes(t.status));
    if (done && s.agents.every((a: any) => !['running', 'queued'].includes(a.state))) break;
    await sleep(1000);
  }
  await api('PATCH', P, { status: 'paused' });
  const t = s.tasks[0];
  console.log('\n  task:', t.title, '→', t.status, `(submissions ${t.submissions})`);
  for (const r of s.reviews) {
    console.log(`  review it.${r.iteration} ${r.decision} score=${r.score} versions=${r.artifactVersions.map((v: any) => `${v.path} v${v.version}`).join(', ')}`);
    console.log(`    assessment: ${r.assessment}`);
    for (const c of r.requiredChanges) console.log(`    required: ${c}`);
  }
  for (const a of s.artifacts) console.log(`  artifact ${a.type} ${a.path} v${a.latestVersion}`);
  console.log(`  runs: ${s.project.runCount}; human messages: ${s.messages.filter((m: any) => m.from === 'human').length}`);
  assert(t.status === 'done', 'task finished');
  assert(s.reviews[0]?.decision === 'CHANGES_REQUESTED' && s.reviews.at(-1)?.decision === 'APPROVED', 'first submission sent back, later one approved');
  assert(s.reviews.at(-1).artifactVersions[0].version > s.reviews[0].artifactVersions[0].version, 'approval bound to a newer version than the rejected one');
  assert(s.messages.filter((m: any) => m.from === 'human').length === 0, 'no human messages needed');
  console.log('\nREVIEW LIVE OK');
} catch (e) {
  console.error('\nREVIEW LIVE FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
