// Live check of the workflow engine with real agents (codex architect + claude executor):
// a 2-stage template — Concept (architect, gate) → Script (executor, review, gate). The script approves gates.
//   npx tsx scripts/workflow-live.ts
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'wf-live';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-wf-live-'));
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
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
async function waitStage(pid: string, key: string, statuses: string[], minutes = 10) {
  for (let i = 0; i < minutes * 60; i++) {
    const s = await api('GET', `/api/projects/${pid}`);
    const st = s.workflow.stages.find((x: any) => x.key === key);
    if (statuses.includes(st.status) && s.agents.every((a: any) => !['running', 'queued'].includes(a.state))) return { s, st };
    await sleep(1000);
  }
  throw new Error(`timeout: ${key} ${statuses}`);
}
const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: (m) => console.log('    [runner]', m) });
try {
  for (let i = 0; i < 60 && !(await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(300);
  await runner.start();
  const T = await api('POST', '/api/workflow-templates', {
    name: 'Live 2 stages',
    stages: [
      { key: 'concept', name: 'Concept', role: 'architect', instructions: 'Short concept: idea, audience, key message (3–5 lines).', requiresApproval: true, requiresReview: false, acceptanceCriteria: 'Clear and specific.' },
      { key: 'script', name: 'Script', role: 'executor', inputStages: ['concept'], outputs: ['SCRIPT: script/script.md — 4–6 lines of voice-over in Russian'], acceptanceCriteria: 'Follows the approved concept; 4–6 lines.', requiresReview: true, requiresApproval: true },
    ],
  });
  const { project } = await api('POST', '/api/projects', { name: 'WF live', kind: 'production', autonomy: 'auto', maxRuns: 12, workflowTemplateId: T.id, goal: '15-second promo for a small coffee shop.' });
  for (let i = 0; i < 60 && !(await api('GET', `/api/projects/${project.id}`)).project.repoPath; i++) await sleep(500);
  await api('POST', `/api/projects/${project.id}/workflow/start`);

  const c = await waitStage(project.id, 'concept', ['WAITING_APPROVAL', 'PAUSED', 'FAILED']);
  console.log('\n  concept result:\n    ' + c.st.resultText.replace(/\n/g, '\n    '));
  assert(c.st.status === 'WAITING_APPROVAL' && c.st.resultText.length > 20, 'real architect produced the concept and stopped at the gate');
  await api('POST', `/api/workflow/stages/${c.st.id}/decision`, { decision: 'approve', ...(c.st.options.length > 1 ? { option: c.st.options[0].key } : {}), comment: 'ok' });

  const sc = await waitStage(project.id, 'script', ['WAITING_APPROVAL', 'PAUSED', 'FAILED'], 15);
  const tasks = sc.s.tasks.filter((t: any) => t.stageId === sc.st.id);
  console.log(`\n  script stage: tasks ${tasks.map((t: any) => `${t.title} [${t.status}]`).join(', ')}; outputs ${sc.st.outputVersions.map((v: any) => `${v.path} v${v.version}`).join(', ')}; runs ${sc.s.project.runCount}`);
  assert(sc.st.status === 'WAITING_APPROVAL' && tasks.length >= 1 && tasks.every((t: any) => ['done', 'cancelled'].includes(t.status)), 'architect planned the stage, executor delivered, review passed, stage at its gate');
  assert(sc.st.outputVersions.length >= 1, 'gate bound to the produced artifact versions');
  await api('POST', `/api/workflow/stages/${sc.st.id}/decision`, { decision: 'approve' });
  assert((await api('GET', `/api/projects/${project.id}`)).workflow.run.status === 'COMPLETED', 'workflow completed');
  console.log('\nWORKFLOW LIVE OK');
} catch (e) {
  console.error('\nWORKFLOW LIVE FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
