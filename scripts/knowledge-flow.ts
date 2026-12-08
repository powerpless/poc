// Tests for project profiles & the knowledge base (no LLM; mock agents for real runner turns).
//   npx tsx scripts/knowledge-flow.ts
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/hub/src/db.ts';
import { Runner } from '../packages/runner/src/runner.ts';

const PORT = 9600 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'kb-admin';
// The runner has its own token (never the admin token).
const RUNNER_TOKEN = `${ADMIN}-runner-token`;
const tokenFor = (path: string) => (String(path).includes('/api/runner/') ? RUNNER_TOKEN : ADMIN);
const dir = mkdtempSync(join(tmpdir(), 'hub-kb-'));
const PROMPTS = join(dir, 'prompts');
process.env.MOCK_LOG = join(dir, 'mock.log');
process.env.MOCK_PROMPT_DIR = PROMPTS;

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

// ---- migration
{
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, requested_by TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
            INSERT INTO projects VALUES ('p_old', 'old', '2026-01-01');`);
  old.close();
  const db = openDb(path);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((t) => t.name);
  const pcols = (db.prepare('PRAGMA table_info(projects)').all() as any[]).map((c) => c.name);
  const row = db.prepare('SELECT profile_id FROM projects').get() as any;
  assert(['profiles', 'kb_entries', 'kb_versions', 'profile_files'].every((t) => tables.includes(t)) && pcols.includes('profile_id') && row.profile_id === null, 'migration: profile tables, projects.profile_id (existing projects: none)');
  db.close();
}

const hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], {
  env: { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: join(dir, 'hub.db'), LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const call = async (method: string, path: string, body?: unknown, raw = false) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${tokenFor(path)}`, ...(body !== undefined ? { 'content-type': raw ? 'application/octet-stream' : 'application/json' } : {}) },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
};
const api = async (method: string, path: string, body?: unknown, raw = false) => {
  const r = await call(method, path, body, raw);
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
  if (j.error) return { text: String(j.error.message), isError: true };
  return { text: j.result.content[0].text as string, isError: !!j.result.isError };
};
const tokens = async (pid: string) => {
  const a = await api('GET', `/api/runner/projects/${pid}/agents`);
  return { arch: a.find((x: any) => x.role === 'architect').token as string, exe: a.find((x: any) => x.role === 'executor').token as string };
};
const prompt = (pid: string, agent: string) => api('GET', `/api/projects/${pid}/agents/${agent}/prompt`);

const runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {}, agentCommand: { command: process.execPath, args: [resolve('scripts/mock-agent.mjs')] } });
try {
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // ================= profiles + several projects
  console.log('\n  profiles');
  const A = await api('POST', '/api/profiles', {
    name: 'Студия А',
    description: 'Контент для кофеен',
    generalInstructions: 'GENERAL-A: пиши по-русски, коротко.',
    architectInstructions: 'ARCH-A: проверяй тон бренда.',
    executorInstructions: 'EXEC-A: сохраняй файлы в docs/.',
    technicalStandards: 'STD-A: Markdown, UTF-8.',
    qualityCriteria: 'QA-A: без опечаток.',
  });
  const B = await api('POST', '/api/profiles', { name: 'Студия Б', generalInstructions: 'GENERAL-B: write in English.' });
  const rule1 = await api('POST', `/api/profiles/${A.id}/entries`, { title: 'Тон бренда', body: 'RULE-A1: дружелюбный тон, без канцелярита.', category: 'STANDARD', tags: ['тон', 'бренд'] });
  await api('POST', `/api/profiles/${A.id}/entries`, { title: 'Черновое правило', body: 'DRAFT-A: не должно попадать к агентам.', category: 'GUIDELINE', status: 'DRAFT' });
  const archOnly = await api('POST', `/api/profiles/${A.id}/entries`, { title: 'Только архитектору', body: 'ARCHONLY-A: проверка структуры.', category: 'QUALITY_RULE', scope: 'architect' });
  await api('POST', `/api/profiles/${B.id}/entries`, { title: 'Rule of B', body: 'RULE-B1: profile B only.', category: 'STANDARD' });

  const p1 = (await api('POST', '/api/projects', { name: 'Кофейня 1', kind: 'production', profileId: A.id, goal: 'Слоганы' })).project;
  const p2 = (await api('POST', '/api/projects', { name: 'Кофейня 2', kind: 'production', profileId: A.id, goal: 'Меню' })).project;
  const p3 = (await api('POST', '/api/projects', { name: 'Shop B', kind: 'production', profileId: B.id, goal: 'Menu' })).project;
  const plain = (await api('POST', '/api/projects', { name: 'Без профиля', goal: 'x' })).project;
  const listed = (await api('GET', '/api/profiles')).find((p: any) => p.id === A.id);
  assert(listed.projects.length === 2 && p1.profileId === A.id && p2.profileId === A.id, 'one profile used by two projects');

  // ================= instructions reach both agents
  const pa = await prompt(p1.id, 'gpt');
  const pe = await prompt(p1.id, 'claude');
  assert(['GENERAL-A', 'ARCH-A', 'STD-A', 'QA-A', 'RULE-A1', 'ARCHONLY-A'].every((m) => pa.full.includes(m)) && !pa.full.includes('EXEC-A'), 'architect prompt: general + architect instructions, standards, quality, rules (no executor-only text)');
  assert(['GENERAL-A', 'EXEC-A', 'RULE-A1'].every((m) => pe.full.includes(m)) && !pe.full.includes('ARCH-A') && !pe.full.includes('ARCHONLY-A'), 'executor prompt: general + executor instructions, scope-filtered rules');
  const order = ['=== SYSTEM PROTOCOL', '=== INSTRUCTION PRIORITY', '=== PROJECT REQUIREMENTS', '=== AGENT SETTINGS: RESPONSIBILITIES', '=== PROFILE "Студия А"', '=== KNOWLEDGE BASE'].map((h) => pa.full.indexOf(h));
  assert(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), 'explicit priority section and ordered sections');
  assert(!pa.full.includes('DRAFT-A'), 'drafts never reach agents');
  const plainPrompt = await prompt(plain.id, 'gpt');
  assert(!plainPrompt.full.includes('=== PROFILE') && !plainPrompt.full.includes('GENERAL-A'), 'project without profile: no profile context');

  // ================= isolation
  const pb = await prompt(p3.id, 'gpt');
  assert(pb.full.includes('RULE-B1') && pb.full.includes('GENERAL-B') && !pb.full.includes('RULE-A1') && !pb.full.includes('GENERAL-A'), 'profile B project sees only profile B');
  const t1 = await tokens(p1.id);
  const t3 = await tokens(p3.id);
  const bEntry = (await api('GET', `/api/profiles/${B.id}`)).entries[0];
  assert((await tool(t1.arch, 'kb_get', { entryId: bEntry.id })).isError, 'kb_get cannot read another profile’s entry');
  assert(!(await tool(t3.arch, 'kb_search', { query: 'тон бренда' })).text.includes('Тон бренда'), 'kb_search is limited to the own profile');
  assert((await tool((await tokens(plain.id)).arch, 'kb_list')).isError, 'project without profile: kb tools report there is none');

  // ================= MCP read tools: active only
  assert((await tool(t1.exe, 'kb_search', { query: 'дружелюбный тон' })).text.includes(rule1.id), 'kb_search finds active rules');
  const list = (await tool(t1.arch, 'kb_list')).text;
  assert(list.includes('Тон бренда') && !list.includes('Черновое'), 'kb_list: active only');
  assert((await tool(t1.exe, 'kb_get', { entryId: archOnly.id })).isError, 'kb_get respects scope (architect-only rule hidden from executor)');
  const ctx = (await tool(t1.arch, 'get_context')).text;
  assert(ctx.includes('Profile: "Студия А"') && ctx.includes('ARCH-A') && ctx.includes('Knowledge base:'), 'get_context includes the profile');

  // ================= versions & deprecation
  const v2 = await api('POST', `/api/kb/entries/${rule1.id}/versions`, { body: 'RULE-A1v2: тёплый дружелюбный тон.', status: 'ACTIVE', note: 'уточнено' });
  let entry = (await api('GET', `/api/profiles/${A.id}`)).entries.find((e: any) => e.id === rule1.id);
  assert(entry.active.version === 2 && entry.versions.find((x: any) => x.version === 1).status === 'DEPRECATED', 'new ACTIVE version deprecates the previous one');
  let pa2 = await prompt(p2.id, 'gpt');
  assert(pa2.full.includes('RULE-A1v2') && !pa2.full.includes('RULE-A1:'), 'agents get the new version, not the deprecated one');
  await api('POST', `/api/kb/versions/${v2.id}/status`, { status: 'DEPRECATED' });
  pa2 = await prompt(p2.id, 'gpt');
  assert(!pa2.full.includes('RULE-A1') && (await tool(t1.arch, 'kb_get', { entryId: rule1.id })).isError, 'deprecated rule excluded from prompts and kb_get');
  await api('POST', `/api/kb/versions/${v2.id}/status`, { status: 'ACTIVE' });

  // ================= relevance: never the whole base
  for (let i = 0; i < 25; i++) await api('POST', `/api/profiles/${A.id}/entries`, { title: `Правило про упаковку ${i}`, body: `PACK-${i}: упаковка коробки номер ${i}.`, category: 'GUIDELINE' });
  await api('POST', `/api/profiles/${A.id}/entries`, { title: 'Слоганы: длина', body: 'SLOGAN-RULE: слоган не длиннее семи слов.', category: 'QUALITY_RULE', tags: ['слоган'] });
  await api('POST', `/api/projects/${p1.id}/tasks`, { title: 'Написать слоганы', description: 'Три слогана для кофейни' });
  const big = await prompt(p1.id, 'claude');
  const packs = (big.full.match(/PACK-\d+:/g) ?? []).length;
  assert(big.full.includes('SLOGAN-RULE') && packs < 25 && big.full.includes('Other active entries') && big.full.includes('kb_search'), `relevant rule selected, base not dumped (${packs}/25 unrelated bodies), index + search hint present`);
  assert(big.full.includes('=== CURRENT TASKS') && big.full.includes('Написать слоганы'), 'current task requirements in the prompt');

  // ================= references
  const refBytes = Buffer.from('# Бренд-бук\nЦвета: коричневый, кремовый.\n');
  const ref = await api('POST', `/api/profiles/${A.id}/files?name=${encodeURIComponent('brandbook.md')}&description=${encodeURIComponent('Бренд-бук')}`, refBytes, true);
  await until(async () => (await api('GET', `/api/projects/${p1.id}`)).project.repoPath, 'p1 workdir');
  const fetched = await tool(t1.exe, 'kb_fetch_reference', { fileId: ref.id });
  const wd1 = (await api('GET', `/api/projects/${p1.id}`)).project.repoPath;
  const refPath = fetched.text.match(/Saved to (\S+)/)?.[1] ?? '';
  assert(!fetched.isError && refPath.startsWith('.agent-hub/references/') && readFileSync(join(wd1, ...refPath.split('/'))).equals(refBytes) && fetched.text.includes('Цвета'), 'reference copied into the workdir (sha-verified) and returned inline');
  assert((await tool(t3.exe, 'kb_fetch_reference', { fileId: ref.id })).isError, 'other profile cannot fetch the reference');

  // ================= learning from reviews: insights → proposal → approval
  console.log('\n  learning loop');
  const tk = (await api('GET', `/api/projects/${p1.id}`)).tasks[0];
  mkdirSync(join(wd1, 'docs'), { recursive: true });
  const fail = async (projectId: string, taskId: string, tok: { arch: string; exe: string }, file: string, change: string) => {
    const wd = (await api('GET', `/api/projects/${projectId}`)).project.repoPath;
    mkdirSync(join(wd, 'docs'), { recursive: true });
    writeFileSync(join(wd, 'docs', file), `v${Date.now()}`);
    await tool(tok.exe, 'submit_for_review', { taskId, summary: 's', files: [`docs/${file}`] });
    return tool(tok.arch, 'review_task', { taskId, decision: 'CHANGES_REQUESTED', assessment: 'нет', required_changes: [change] });
  };
  await fail(p1.id, tk.id, t1, 'slogans.md', 'Слоганы слишком длинные — сократите каждый до семи слов');
  await fail(p1.id, tk.id, t1, 'slogans.md', 'Слоганы всё ещё длинные: сократите до семи слов');
  await until(async () => (await api('GET', `/api/projects/${p2.id}`)).project.repoPath, 'p2 workdir');
  const t2 = await tokens(p2.id);
  const tk2 = await api('POST', `/api/projects/${p2.id}/tasks`, { title: 'Слоган меню', description: 'x' });
  await fail(p2.id, tk2.id, t2, 'menu.md', 'Слоган длинный — сократите до семи слов');
  const insights = (await tool(t1.arch, 'review_insights')).text;
  assert(/^1\. ×3 in 2 task\(s\)/.test(insights) && insights.includes(`project ${p2.id}`), 'review_insights groups the recurring finding across projects of the profile (×3)');

  const reviews = (await api('GET', `/api/projects/${p1.id}`)).reviews;
  const art = (await api('GET', `/api/projects/${p1.id}`)).artifacts[0];
  const badSrc = await tool(t1.arch, 'kb_propose_rule', { title: 'x rule', rule: 'some rule text here', rationale: 'because of reasons', category: 'QUALITY_RULE', scope: 'all', sources: [{ reviewId: 'rv_nope' }] });
  assert(badSrc.isError, 'proposal with an unknown source is rejected');
  const prop = await tool(t1.arch, 'kb_propose_rule', {
    title: 'Слоганы до семи слов',
    rule: 'Каждый слоган — не длиннее семи слов. Проверяйте перед сдачей.',
    rationale: 'Три ревью подряд возвращали слоганы из-за длины.',
    category: 'QUALITY_RULE',
    scope: 'all',
    tags: ['слоган'],
    sources: [{ taskId: tk.id }, { reviewId: reviews[0].id }, { reviewId: reviews[1].id }, { artifactId: art.id, version: 1 }],
  });
  assert(!prop.isError && prop.text.includes('DRAFT'), 'agent proposes a rule with task / review / artifact sources');
  let st1 = await api('GET', `/api/projects/${p1.id}`);
  const ap = st1.approvals.find((a: any) => a.kind === 'knowledge' && a.status === 'pending');
  assert(ap && ap.kbVersionId && ap.details.includes('Rationale') && ap.details.includes(reviews[0].id), 'proposal goes to the user as an approval (rule, rationale, sources)');
  assert(!(await prompt(p2.id, 'gpt')).full.includes('Каждый слоган — не длиннее семи слов'), 'proposal is not in effect before approval');
  const exeTools = ((await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${t1.exe}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()) as any).result.tools.map((t: any) => t.name);
  assert(!exeTools.some((n: string) => /kb_(update|edit|delete|activate|approve)|set_status/.test(n)), 'agents have no tool to change approved knowledge');
  assert((await tool(t1.arch, 'kb_propose_rule', { title: 'Слоганы до семи слов', rule: 'duplicate rule text', rationale: 'duplicate rationale', category: 'QUALITY_RULE', scope: 'all', sources: [{ taskId: tk.id }] })).isError, 'duplicate pending proposal rejected');

  await api('POST', `/api/approvals/${ap.id}`, { decision: 'approved' });
  const prof = await api('GET', `/api/profiles/${A.id}`);
  const approved = prof.entries.find((e: any) => e.active?.title === 'Слоганы до семи слов');
  assert(approved && approved.active.origin === 'agent' && approved.active.sources.length === 4, 'user approval makes the rule ACTIVE (with its sources)');
  const p4 = (await api('POST', '/api/projects', { name: 'Кофейня 3', kind: 'production', profileId: A.id, goal: 'Слоган для новой кофейни' })).project;
  await api('POST', `/api/projects/${p4.id}/tasks`, { title: 'Слоган', description: 'один слоган' });
  assert((await prompt(p4.id, 'claude')).full.includes('Каждый слоган — не длиннее семи слов'), 'approved rule is available in the next project of the profile');
  assert((await tool((await tokens(p4.id)).exe, 'kb_search', { query: 'слоган семь слов' })).text.includes(approved.id), 'and findable via kb_search');

  const prop2 = await tool(t1.exe, 'kb_propose_rule', { title: 'Плохое правило', rule: 'всегда писать капслоком', rationale: 'потому что громко', category: 'OTHER', scope: 'all', sources: [{ taskId: tk.id }] });
  assert(!prop2.isError, 'executor can propose too');
  const ap2 = (await api('GET', `/api/projects/${p1.id}`)).approvals.find((a: any) => a.kind === 'knowledge' && a.status === 'pending');
  await api('POST', `/api/approvals/${ap2.id}`, { decision: 'rejected', response: 'нет' });
  const rejected = (await api('GET', `/api/profiles/${A.id}`)).entries.find((e: any) => e.versions[0].title === 'Плохое правило');
  assert(!rejected.active && rejected.versions[0].status === 'DEPRECATED', 'rejected proposal never becomes active');

  // ================= both agents really receive the context in runner turns (mock agents)
  console.log('\n  real runner turns (mock agents)');
  const p5 = (await api('POST', '/api/projects', { name: 'Turns', kind: 'production', profileId: A.id, autonomy: 'auto', goal: '[scenario:fix-once] слоган' })).project;
  await until(async () => (await api('GET', `/api/projects/${p5.id}`)).project.repoPath, 'p5 workdir');
  await api('PATCH', `/api/projects/${p5.id}`, { status: 'running' });
  await until(async () => (await api('GET', `/api/projects/${p5.id}`)).tasks[0]?.status === 'done', 'p5 cycle', 90_000);
  await api('PATCH', `/api/projects/${p5.id}`, { status: 'paused' });
  const files = readdirSync(PROMPTS).filter((f) => f.startsWith(p5.id));
  const archP = files.filter((f) => f.includes('-gpt-')).map((f) => readFileSync(join(PROMPTS, f), 'utf8'));
  const exeP = files.filter((f) => f.includes('-claude-')).map((f) => readFileSync(join(PROMPTS, f), 'utf8'));
  assert(archP.length >= 2 && archP.every((p) => p.includes('ARCH-A') && p.includes('GENERAL-A')), `architect runs received profile instructions (${archP.length} runs)`);
  assert(exeP.length >= 2 && exeP.every((p) => p.includes('EXEC-A') && p.includes('Каждый слоган — не длиннее семи слов')), `executor runs received profile instructions and the approved rule (${exeP.length} runs)`);

  // ================= export / import
  console.log('\n  import / export');
  await api('PATCH', `/api/profiles/${A.id}`, { technicalStandards: 'STD-A: Markdown, UTF-8. token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' });
  const exp = await (await fetch(`${BASE}/api/profiles/${A.id}/export?files=1`, { headers: { authorization: `Bearer ${ADMIN}` } })).json();
  const expStr = JSON.stringify(exp);
  assert(exp.format === 'agent-hub-profile' && exp.entries.length === (await api('GET', `/api/profiles/${A.id}`)).entries.length, 'export: all entries');
  const r1 = exp.entries.find((e: any) => e.versions.some((v: any) => v.body.includes('RULE-A1v2')));
  assert(r1.versions.length === 2 && r1.versions[0].status === 'DEPRECATED' && r1.versions[1].status === 'ACTIVE' && exp.profile.architectInstructions.includes('ARCH-A'), 'export keeps versions, statuses, categories and instructions');
  assert(!expStr.includes('sk-ant-api03') && expStr.includes('[REDACTED]') && !expStr.toLowerCase().includes('apikey') && !expStr.includes(ADMIN), 'export contains no secrets or credentials');
  assert(exp.files.length === 1 && Buffer.from(exp.files[0].contentBase64, 'base64').equals(refBytes), 'export includes reference files');
  const imp = await api('POST', '/api/profiles/import', exp);
  const C = await api('GET', `/api/profiles/${imp.profile.id}`);
  const sig = (d: any) => d.entries.map((e: any) => e.versions.map((v: any) => `${v.version}:${v.status}:${v.category}:${v.title}`).join('|')).sort().join('\n');
  assert(sig(C) === sig(await api('GET', `/api/profiles/${A.id}`)) && C.files.length === 1 && C.profile.qualityCriteria === 'QA-A: без опечаток.', 'import of the export restores the same structure (entries, versions, statuses, files)');

  const md = `# База знаний\n\n## [STANDARD] Формат файлов\nВсе документы — Markdown.\nTags: формат, md\n\n## Проверка орфографии\nCategory: quality rule\nStatus: DRAFT\nПроверяйте орфографию.\n\n## Решение по шрифтам\nCategory: DECISION\nScope: executor\nИспользуем Inter.\n`;
  const txt = `Правило одного экрана\nКаждый документ помещается на один экран.\n---\nПравило заголовков\nЗаголовки без точки.`;
  const js = JSON.stringify([{ title: 'Из JSON', body: 'JSON-правило', category: 'lesson', tags: ['json'] }]);
  const dry = await api('POST', `/api/profiles/${B.id}/import-entries`, { files: [{ name: 'kb.md', content: md }, { name: 'rules.txt', content: txt }, { name: 'x.json', content: js }, { name: 'bad.docx', content: 'x' }], defaultCategory: 'GUIDELINE', status: 'ACTIVE', dryRun: true });
  assert(dry.entries.length === 6 && dry.errors.length === 1, 'batch import preview: 3 from Markdown, 2 from TXT, 1 from JSON; unsupported file reported');
  const byTitle = Object.fromEntries(dry.entries.map((e: any) => [e.title, e]));
  assert(byTitle['Формат файлов'].category === 'STANDARD' && byTitle['Проверка орфографии'].category === 'QUALITY_RULE' && byTitle['Проверка орфографии'].status === 'DRAFT' && byTitle['Решение по шрифтам'].scope === 'executor' && byTitle['Из JSON'].category === 'LESSON_LEARNED' && byTitle['Правило заголовков'].category === 'GUIDELINE', 'categories, statuses and scopes parsed from MD/TXT/JSON');
  const before = (await api('GET', `/api/profiles/${B.id}`)).entries.length;
  await api('POST', `/api/profiles/${B.id}/import-entries`, { files: [{ name: 'kb.md', content: md }, { name: 'rules.txt', content: txt }, { name: 'x.json', content: js }], defaultCategory: 'GUIDELINE', status: 'ACTIVE' });
  assert((await api('GET', `/api/profiles/${B.id}`)).entries.length === before + 6, 'batch import created the entries');
  assert(!(await prompt(p3.id, 'gpt')).full.includes('Проверяйте орфографию'), 'imported DRAFT stays out of the agent context');

  console.log('\nKNOWLEDGE FLOW OK');
} catch (e) {
  console.error('\nKNOWLEDGE FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub.kill();
  setTimeout(() => process.exit(), 300);
}
