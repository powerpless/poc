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
await tool('read_inbox');
const tasks = parseTasks((await tool('list_tasks')).text);

if (ROLE === 'architect') {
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
    const file = join(cwd, 'docs', 'slogan.md');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, fixes === 0 ? `Слоган v1\nБодрое утро\n` : `Слоган v${fixes + 1}\nБодрое утро с кофе\n`);
    if (KIND === 'production') {
      const arts = (await tool('list_artifacts')).text;
      const existing = arts.match(/(art_\w+) \[\w+\] ".*?" v\d+ — docs\/slogan\.md/)?.[1];
      const r = existing
        ? await tool('create_artifact_version', { artifactId: existing, note: `fix ${fixes}`, taskId: t.id })
        : await tool('register_artifact', { path: 'docs/slogan.md', type: 'TEXT', name: 'Слоган', taskId: t.id });
      act(`${existing ? 'create_artifact_version' : 'register_artifact'}: ${r.text}`);
    } else {
      execFileSync('git', ['add', '-A'], { cwd });
      execFileSync('git', ['-c', 'user.name=mock', '-c', 'user.email=mock@x', 'commit', '-m', t.title], { cwd });
      act('git commit');
    }
    const s = await tool('submit_for_review', { taskId: t.id, summary: `Сделано (исправлений учтено: ${fixes}).`, files: ['docs/slogan.md'] });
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
