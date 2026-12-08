// Long end-to-end run: two projects in parallel through a 5-stage workflow with mock agents — architect
// stage + user gate, a rejected and reworked stage, a render through a production tool, architect QA, a final
// gate — while the hub is restarted and the runner is restarted during a render (interrupted → re-run).
//   npx tsx scripts/soak-flow.ts
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 8900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'soak-admin-' + Math.random().toString(36).slice(2);
const RUNNER_TOKEN = 'soak-runner-' + Math.random().toString(36).slice(2);
const dir = mkdtempSync(join(tmpdir(), 'hub-soak-'));
process.env.MOCK_LOG = join(dir, 'mock.log');
process.env.RUNNER_HEARTBEAT_MS = '1000';
const t0 = Date.now();

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 600_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(400);
  }
  throw new Error('timeout waiting for ' + what);
}
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${path.includes('/api/runner/') ? RUNNER_TOKEN : ADMIN}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
let hub: ChildProcess;
const startHub = async () => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
    env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), HUB_RETRY_SCALE: '0.05', HUB_WATCHDOG_MS: '500', LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub', 30_000);
};
const mkRunner = () => new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
let runner = mkRunner();

try {
  await startHub();
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner', 30_000);
  await api('POST', '/api/production-tools', {
    id: 'mock_render',
    name: 'Mock render',
    command: process.execPath,
    args: [resolve('scripts/mock-tool.mjs'), '--mode', '{mode}', '--out', '{output}', { if: 'seconds', args: ['--seconds', '{seconds}'] }],
    params: [
      { name: 'mode', type: 'enum', enum: ['sleep', 'ok'], required: true },
      { name: 'output', type: 'output_path', required: true },
      { name: 'seconds', type: 'integer', required: false, min: 1, max: 60 },
    ],
    outputs: [{ path: '{output}', type: 'VIDEO', register: true, required: true }],
    resources: { gpu: true, heavy: true },
    progress: 'lines',
    roles: ['executor'],
  });
  await until(async () => (await api('GET', '/api/production-tools/mock_render')).availability === 'available', 'tool available', 30_000);
  const T = await api('POST', '/api/workflow-templates', {
    name: 'Soak',
    stages: [
      { key: 'brief', name: 'Brief', role: 'architect', requiresReview: false, requiresApproval: true },
      { key: 'script', name: 'Script', inputStages: ['brief'], outputs: ['SCRIPT: script/script.md'] },
      { key: 'render', name: 'Render', inputStages: ['script'], outputs: ['VIDEO: render/clip.mp4'] },
      { key: 'qa', name: 'QA', role: 'architect', inputStages: ['render'], requiresReview: false },
      { key: 'final', name: 'Final', inputStages: ['qa', 'render'], outputs: ['TEXT: final/notes.md'], requiresApproval: true },
    ],
  });
  const projects: string[] = [];
  for (const name of ['Soak A', 'Soak B']) {
    const { project } = await api('POST', '/api/projects', { name, kind: 'production', autonomy: 'auto', goal: '[reject:script] [tool:mock_render] ролик', workflowTemplateId: T.id, maxRuns: 200 });
    await until(async () => (await api('GET', `/api/projects/${project.id}`)).project.repoPath, 'workdir', 30_000);
    await api('POST', `/api/projects/${project.id}/workflow/start`);
    projects.push(project.id);
  }
  console.log(`\n  running 2 projects × 5 stages with restarts…`);

  // The "user": approves gates whenever they appear.
  let running = true;
  let hubRestarted = false;
  let runnerRestarted = false;
  const user = (async () => {
    while (running) {
      for (const pid of projects) {
        const s = await api('GET', `/api/projects/${pid}`).catch(() => null);
        for (const st of s?.workflow?.stages ?? []) {
          if (st.status === 'WAITING_APPROVAL') await api('POST', `/api/workflow/stages/${st.id}/decision`, { decision: 'approve', comment: 'ok' }).catch(() => {});
        }
      }
      await sleep(700);
    }
  })();
  // Chaos: restart the hub while project A works on "script"; restart the runner during a render.
  const chaos = (async () => {
    await until(async () => (await api('GET', `/api/projects/${projects[0]}`)).workflow.stages.find((s: any) => s.key === 'script').status !== 'PENDING', 'script started');
    await sleep(1500);
    hub.kill();
    await sleep(1500);
    await startHub();
    hubRestarted = true;
    console.log('    · hub restarted');
    await until(async () => (await api('GET', '/api/tool-executions?status=RUNNING')).length > 0, 'a render running');
    runner.stop();
    await sleep(1000);
    runner = mkRunner();
    await runner.start();
    runnerRestarted = true;
    console.log('    · runner restarted during a render');
  })();

  await until(async () => {
    const all = await Promise.all(projects.map((p) => api('GET', `/api/projects/${p}`)));
    return all.every((s) => s.workflow.run.status === 'COMPLETED') && all;
  }, 'both workflows completed', 900_000);
  running = false;
  await user;
  await chaos;

  // ---------------------------------------------------------------- checks
  const states = await Promise.all(projects.map((p) => api('GET', `/api/projects/${p}`)));
  const execs = await api('GET', '/api/tool-executions?limit=500');
  assert(hubRestarted && runnerRestarted, 'chaos happened: hub restart and runner restart during a render');
  assert(states.every((s) => s.workflow.stages.every((st: any) => st.status === 'COMPLETED')), 'both workflows completed: every stage COMPLETED');
  for (const s of states) {
    const stageOf = (k: string) => s.workflow.stages.find((x: any) => x.key === k);
    const scriptTasks = s.tasks.filter((t: any) => t.stageId === stageOf('script').id).map((t: any) => t.id);
    const scriptReviews = s.reviews.filter((r: any) => scriptTasks.includes(r.taskId)).map((r: any) => r.decision);
    assert(scriptReviews[0] === 'CHANGES_REQUESTED' && scriptReviews.at(-1) === 'APPROVED', `${s.project.name}: script rejected once, reworked and approved`);
    const renders = execs.filter((e: any) => e.projectId === s.project.id && e.toolId === 'mock_render');
    assert(renders.some((e: any) => e.status === 'COMPLETED' && e.artifacts.length === 1), `${s.project.name}: render produced by the production tool and registered`);
    const gates = s.approvals.filter((a: any) => a.kind === 'stage');
    assert(gates.filter((a: any) => a.status === 'approved').length === 2, `${s.project.name}: both user gates approved (history kept)`);
    const keys = s.tasks.map((t: any) => `${t.stageId}|${t.stageAttempt}|${t.title}`);
    assert(new Set(keys).size === keys.length, `${s.project.name}: no duplicate tasks per stage attempt`);
    assert(s.agents.every((a: any) => a.state !== 'paused' && a.failCount === 0), `${s.project.name}: no agent left paused or failing`);
    assert(['brief', 'qa'].every((k) => stageOf(k).resultText.length > 20) && ['script', 'render', 'final'].every((k) => stageOf(k).approvedVersions.length >= 1), `${s.project.name}: architect results and approved artifact versions recorded`);
  }
  const interrupted = execs.filter((e: any) => e.status === 'INTERRUPTED');
  assert(interrupted.length >= 1, `interrupted render recorded (${interrupted.length}) and re-run successfully`);
  const turns = states.reduce((n, s) => n + s.runs.length, 0);
  const errors = states.reduce((n, s) => n + s.runs.filter((r: any) => r.status === 'error').length, 0);
  console.log(`    · ${turns} agent turns (${errors} failed by the restarts, all recovered), ${execs.length} tool executions, ${Math.round((Date.now() - t0) / 1000)} s`);
  console.log('\nSOAK FLOW OK');
} catch (e) {
  console.error('\nSOAK FLOW FAILED:', e);
  process.exitCode = 1;
  try {
    for (const p of await api('GET', '/api/projects')) {
      const s = await api('GET', `/api/projects/${p.id}`);
      console.error(`--- ${p.name}: ${s.workflow?.run.status} ${s.workflow?.run.reason} | ${s.workflow?.stages.map((x: any) => `${x.key}:${x.status}/${x.attempt}`).join(' ')}`);
      for (const a of s.agents) console.error(`  ${a.name} ${a.state} fail=${a.failCount} ${a.pausedReason}`);
      for (const t of s.tasks) console.error(`  task ${t.title} ${t.status}`);
      for (const r of s.runs.slice(-6)) console.error(`  run ${r.agent} ${r.status} ${r.reason.slice(0, 100)}`);
    }
  } catch {}
} finally {
  runner.stop();
  hub?.kill();
  setTimeout(() => process.exit(), 500);
}
