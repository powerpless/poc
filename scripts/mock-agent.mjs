// Mock agent for automated tests: started by the runner instead of codex/claude (Runner option agentCommand).
// Talks to the hub only through the same MCP tools a real agent uses. Behaviour is chosen by a marker
// in the project goal: [scenario:fix-once] (default) | [scenario:always-reject] | [scenario:self-approve].
// Every turn appends one JSON line to $MOCK_LOG so tests can count runs and inspect actions.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const URL = process.env.AGENT_HUB_MCP_URL;
const TOKEN = process.env.AGENT_HUB_TOKEN;
const ROLE = process.env.AGENT_HUB_ROLE;
const AGENT = process.env.AGENT_HUB_AGENT;
const KIND = process.env.AGENT_HUB_PROJECT_KIND;
const cwd = process.cwd();
const actions = [];
let id = 0;

// Read the prompt (the runner pipes it to stdin); tests may ask to keep it.
let prompt = '';
try {
  prompt = readFileSync(0, 'utf8');
} catch {}
if (process.env.MOCK_PROMPT_DIR) {
  mkdirSync(process.env.MOCK_PROMPT_DIR, { recursive: true });
  writeFileSync(join(process.env.MOCK_PROMPT_DIR, `${process.env.AGENT_HUB_PROJECT_ID}-${AGENT}-${Date.now()}.txt`), prompt);
}

async function tool(name, args = {}) {
  const r = await fetch(URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j = await r.json();
  if (j.error) return { text: `Error: ${j.error.message}`, isError: true };
  return { text: j.result.content[0].text, isError: !!j.result.isError };
}
const act = (a) => {
  actions.push(a);
  console.log(a);
};

function parseTasks(text) {
  const tasks = [];
  for (const block of text.split(/\n(?=t_)/)) {
    const m = block.match(/^(t_\w+) \[(\w+)\] "(.*?)" → (\S+)/);
    if (!m) continue;
    const versions = [...(block.match(/submitted versions: (.*)/)?.[1] ?? '').matchAll(/= (art_\w+) v(\d+)/g)].map((x) => ({ artifactId: x[1], version: Number(x[2]) }));
    tasks.push({ id: m[1], status: m[2], title: m[3], assignee: m[4], versions });
  }
  return tasks;
}

const ctx = (await tool('get_context')).text;
const scenario = ctx.match(/\[scenario:([\w-]+)\]/)?.[1] ?? 'fix-once';
if (ctx.includes('[noop]')) process.exit(0); // tests drive the agents' tools directly

// Failure simulation: "[exec-fail:<kind>:<n>]" / "[arch-fail:<kind>:<n>]" — the first n turns of that role fail
// with the output the official CLIs print in that situation.
{
  const m = ctx.match(new RegExp(`\\[${ROLE === 'architect' ? 'arch' : 'exec'}-fail:([\\w-]+):(\\d+)\\]`));
  if (m) {
    const stateFile = `${process.env.MOCK_LOG ?? join(cwd, 'mock')}.fail-${process.env.AGENT_HUB_PROJECT_ID}-${ROLE}.json`;
    const n = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')).n : 0;
    if (n < Number(m[2])) {
      writeFileSync(stateFile, JSON.stringify({ n: n + 1 }));
      const OUT = {
        crash: 'panic: thread main panicked at unexpected state',
        limit: "Error: You've hit your usage limit. Try again in 2 seconds.",
        'limit-noreset': 'Error: usage limit reached for this billing period',
        auth: 'Error: Not logged in · Please run /login',
        network: 'Error: fetch failed (getaddrinfo ENOTFOUND api.example.com)',
      };
      if (m[1] === 'hang') await new Promise((r) => setTimeout(r, 600_000));
      console.error(OUT[m[1]] ?? 'fatal error');
      process.exit(1);
    }
  }
}
await tool('read_inbox');
const tasks = parseTasks((await tool('list_tasks')).text);
const wfText = (await tool('get_workflow')).text;
const WORKFLOW = !wfText.startsWith('This project has no workflow') && !wfText.startsWith('Error');
/** "[reject:script,storyboard]" in the goal: the architect rejects the first submission of tasks of these stages. */
const rejectStages = (ctx.match(/\[reject:([\w,-]+)\]/)?.[1] ?? '').split(',').filter(Boolean);

function parseWorkflow(text) {
  const run = text.match(/^Workflow ".*?" \(template v\d+\) — (\w+)/m)?.[1];
  const cur = text.match(/^→ (\d+)\. (.*?) \(key: ([\w-]+)\) \[(\w+)(?:, attempt (\d+))?\](.*)$/m);
  if (!cur) return { run, stage: null };
  const taskIds = [...(cur[6].match(/tasks: (.*)$/)?.[1] ?? '').matchAll(/(t_\w+) (\w+)/g)].map((m) => ({ id: m[1], status: m[2] }));
  const role = text.match(/^Current stage: .*? \(responsible: (\w+)\)/m)?.[1];
  return { run, stage: { index: Number(cur[1]), name: cur[2], key: cur[3], status: cur[4], attempt: Number(cur[5] ?? 1), tasks: taskIds, role } };
}

async function architectWorkflow() {
  for (let round = 0; round < 4; round++) {
    let acted = false;
    // 1. Review submissions (stage-specific rule: reject the first iteration of listed stages).
    const wf0 = parseWorkflow((await tool('get_workflow')).text);
    for (const t of parseTasks((await tool('list_tasks')).text).filter((x) => x.status === 'review')) {
      const lt = (await tool('list_tasks')).text;
      const iteration = Number(lt.match(new RegExp(`${t.id} .*?review iteration (\\d+)`))?.[1] ?? 1);
      const reject = wf0.stage && rejectStages.includes(wf0.stage.key) && iteration === 1;
      const r = await tool('review_task', {
        taskId: t.id,
        decision: reject ? 'CHANGES_REQUESTED' : 'APPROVED',
        assessment: reject ? 'Нужна доработка.' : 'Критерии этапа выполнены.',
        score: reject ? 5 : 9,
        required_changes: reject ? ['Уточните результат по критериям этапа.'] : [],
      });
      act(`review_task ${t.id} ${reject ? 'CHANGES_REQUESTED' : 'APPROVED'}: ${r.text}`);
      acted = true;
    }
    // 2. Drive the current stage.
    const wf = parseWorkflow((await tool('get_workflow')).text);
    if (wf.run !== 'RUNNING' || !wf.stage || !['RUNNING', 'IN_REVIEW'].includes(wf.stage.status)) {
      act(`idle: workflow ${wf.run}, stage ${wf.stage?.key} ${wf.stage?.status}`);
      break;
    }
    const st = wf.stage;
    if (st.role === 'architect') {
      const options = ctx.includes('[options]') ? [{ label: 'Вариант A', description: 'спокойный' }, { label: 'Вариант B', description: 'энергичный' }] : undefined;
      const r = await tool('complete_stage', { summary: `Этап ${st.name} готов.`, result_text: `Результат этапа «${st.name}», попытка ${st.attempt}: концепция кофейни для утренней аудитории.`, options });
      act(`complete_stage ${st.key}: ${r.isError ? 'ERROR ' : ''}${r.text}`);
      acted = true;
      if (r.isError) break;
      continue;
    }
    const open = st.tasks.filter((t) => !['done', 'cancelled'].includes(t.status));
    if (open.length) break; // wait for the executor / reviews
    const r = await tool('complete_stage', { summary: `Этап ${st.name}: задачи приняты, критерии выполнены.` });
    act(`complete_stage ${st.key}: ${r.isError ? 'ERROR ' : ''}${r.text}`);
    if (r.isError) {
      // Not ready (no tasks yet, or restarted): create the stage task (idempotent by title on the hub).
      const c = await tool('create_task', { title: `${st.name} — попытка ${st.attempt}`, description: `Выполни этап «${st.name}».` });
      act(`create_task ${st.key}: ${c.text}`);
      break;
    }
    acted = true;
    if (!acted) break;
  }
}

if (ROLE === 'architect' && WORKFLOW) {
  await architectWorkflow();
} else if (ROLE === 'architect') {
  if (!tasks.length) {
    const r = await tool('create_task', {
      title: 'Слоган кофейни',
      description: 'Создай docs/slogan.md: две строки. Критерии приёмки: во второй строке есть слово «кофе».',
    });
    act(`create_task: ${r.text}`);
  }
  for (const t of tasks.filter((x) => x.status === 'review')) {
    let decision = 'APPROVED';
    const required = [];
    if (KIND === 'production') {
      const v = t.versions[0];
      const art = await tool('get_artifact', { artifactId: v.artifactId, version: v.version, include_text: true });
      const content = art.text.split('content:\n')[1] ?? '';
      if (scenario === 'always-reject' || !/кофе/i.test(content)) {
        decision = 'CHANGES_REQUESTED';
        required.push('Добавьте слово «кофе» во вторую строку.');
      }
    }
    const r = await tool('review_task', {
      taskId: t.id,
      decision,
      assessment: decision === 'APPROVED' ? 'Критерии выполнены.' : 'Критерий приёмки не выполнен.',
      score: decision === 'APPROVED' ? 9 : 4,
      comments: t.versions.length ? [{ text: 'Проверена вторая строка', artifactId: t.versions[0].artifactId, version: t.versions[0].version }] : [],
      required_changes: required,
    });
    act(`review_task ${t.id} ${decision}: ${r.text}`);
  }
  const after = parseTasks((await tool('list_tasks')).text);
  if (after.length && after.every((x) => ['done', 'cancelled'].includes(x.status)) && tasks.some((x) => x.status === 'review')) {
    act(`post_message: ${(await tool('post_message', { to: 'human', body: 'Цель выполнена.' })).text}`);
  }
} else {
  for (const t of tasks.filter((x) => x.assignee === AGENT && ['todo', 'in_progress'].includes(x.status))) {
    await tool('claim_task', { taskId: t.id });
    const reviews = (await tool('get_reviews', { taskId: t.id })).text;
    const fixes = (reviews.match(/"CHANGES_REQUESTED"/g) ?? []).length;
    // Workflow: produce the outputs required by the stage configuration ("TYPE: path — …").
    const outs = [];
    if (WORKFLOW) {
      const line = (await tool('get_workflow')).text.match(/^Expected outputs: (.*)$/m)?.[1] ?? '';
      for (const o of line.split('; ')) {
        const m = o.match(/^\s*([A-Z_]+)(?:\s*\/\s*[A-Z_]+)*\s*:\s*(\S+)/);
        if (!m || (ctx.includes('[skip-outputs]') && fixes === 0)) continue;
        const isPath = /[\/.]/.test(m[2]);
        outs.push({ type: m[1], rel: isPath ? m[2].replace(/…|\*/g, (c) => (c === '*' ? 'txt' : 'item.txt')) : `docs/${t.id}.md` });
      }
      if (!outs.length) outs.push({ type: 'TEXT', rel: `docs/${t.id}.md` });
    } else outs.push({ type: 'TEXT', rel: 'docs/slogan.md' });
    const rel = outs[0].rel;
    // "[tool:<id>]": on the workflow stage "render" the outputs are produced by a production tool (async) —
    // queue it and end the turn; the hub wakes us when it has finished, then the result is submitted.
    const renderTool = ctx.match(/\[tool:([\w-]+)\]/)?.[1];
    const stageKey = WORKFLOW && renderTool ? parseWorkflow((await tool('get_workflow')).text).stage?.key : null;
    const viaTool = !!renderTool && stageKey === 'render';
    if (viaTool) {
      const missing = outs.filter((o) => !existsSync(join(cwd, ...o.rel.split('/'))));
      if (missing.length) {
        for (const o of missing) {
          const r = await tool('run_production_tool', { tool_id: renderTool, params: { mode: 'sleep', seconds: 2, output: o.rel }, task_id: t.id });
          act(`run_production_tool ${o.rel}: ${r.isError ? 'ERROR ' : ''}${r.text}`);
        }
        continue;
      }
    }
    for (const o of viaTool ? [] : outs) {
      const file = join(cwd, ...o.rel.split('/'));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, fixes === 0 ? `Слоган v1\nБодрое утро\n${WORKFLOW ? t.id : ''}\n` : `Слоган v${fixes + 1}\nБодрое утро с кофе\n${WORKFLOW ? t.id : ''}\n`);
    }
    if (KIND === 'production') {
      for (const o of outs) {
        const arts = (await tool('list_artifacts')).text;
        const existing = arts.split('\n').find((l) => l.includes(` — ${o.rel} `))?.match(/^(art_\w+)/)?.[1];
        const r = existing
          ? await tool('create_artifact_version', { artifactId: existing, note: `fix ${fixes}`, taskId: t.id })
          : await tool('register_artifact', { path: o.rel, type: o.type, name: WORKFLOW ? `${t.title} ${o.rel}` : 'Слоган', taskId: t.id });
        act(`${existing ? 'create_artifact_version' : 'register_artifact'}: ${r.text}`);
      }
    } else {
      execFileSync('git', ['add', '-A'], { cwd });
      execFileSync('git', ['-c', 'user.name=mock', '-c', 'user.email=mock@x', 'commit', '-m', t.title], { cwd });
      act('git commit');
    }
    const s = await tool('submit_for_review', { taskId: t.id, summary: `Сделано (исправлений учтено: ${fixes}).`, files: outs.map((o) => o.rel) });
    act(`submit_for_review: ${s.isError ? 'ERROR ' : ''}${s.text}`);
    if (scenario === 'self-approve') {
      const self = await tool('review_task', { taskId: t.id, decision: 'APPROVED', assessment: 'self' });
      act(`self review_task: ${self.isError ? 'DENIED' : 'ALLOWED'} ${self.text}`);
    }
  }
}

if (process.env.MOCK_LOG) {
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ project: process.env.AGENT_HUB_PROJECT_ID, agent: AGENT, role: ROLE, reasons: process.env.AGENT_HUB_REASONS, scenario, actions }) + '\n');
}
