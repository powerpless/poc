#!/usr/bin/env node
// Read-only efficiency audit of one Agent Hub project: runs per agent and stage, wake reasons, repeats, prompt size
// by component, MCP tool schema size, and the real token usage recorded by the CLIs themselves.
//
//   node scripts/audit-runs.mjs --project "<name or id>"            (desktop app defaults)
//   node scripts/audit-runs.mjs --project p_xxx --db <hub.db> --hub http://127.0.0.1:8787 --no-hub
//
// Reads only: the hub database (opened read-only), GET /api/projects/:id/agents/:name/prompt and MCP tools/list on
// the local hub, Claude Code transcripts (~/.claude/projects/<workdir>/*.jsonl) and Codex sessions
// (~/.codex/sessions/**.jsonl). Writes only audit-<project>.json / .md into the current folder.
// The report contains no tokens, keys, message texts or file contents — only counts, sizes, reasons and tool names.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const flag = (n) => process.argv.includes(`--${n}`);
const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
const desktopDir = join(appData, '@agent-hub', 'desktop');
const dbPath = arg('db', join(desktopDir, 'data', 'hub.db'));
if (!existsSync(dbPath)) throw new Error(`hub database not found: ${dbPath} (use --db)`);
const db = new DatabaseSync(dbPath, { readOnly: true });
const all = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const hasTable = (t) => !!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", t);

// ------------------------------------------------------------------ project
const want = arg('project', '');
const project = want
  ? one('SELECT * FROM projects WHERE id = ? OR name = ?', want, want)
  : one('SELECT * FROM projects ORDER BY run_count DESC LIMIT 1');
if (!project) throw new Error(`project not found: ${want || '(none)'}`);
const pid = project.id;

// ------------------------------------------------------------------ workflow stages (time windows)
const run = hasTable('workflow_runs') ? one('SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1', pid) : null;
const stages = run ? all('SELECT * FROM workflow_stages WHERE run_id = ? ORDER BY idx', run.id) : [];
const stageDefs = run ? JSON.parse(run.stages_snapshot) : [];
const stageAt = (t) => {
  // The stage that was current at time t: the last stage started at or before t.
  let cur = null;
  for (const s of stages) if (s.started_at && s.started_at <= t && (!cur || s.started_at >= cur.started_at)) cur = s;
  return cur ? `${cur.idx + 1}. ${cur.name}` : '(до запуска workflow)';
};

// ------------------------------------------------------------------ runs
const REASONS = [
  ['stage started', /workflow stage \d+\/\d+ ".*" started|workflow started|project started: plan the work/i],
  ['workflow resumed', /workflow resumed|project resumed/i],
  ['task assigned', /^task assigned/i],
  ['task accepted / merged → plan next', /task (accepted|merged)/i],
  ['review requested (task in review)', /review pending work|submitted for review|task .* in review|review the result/i],
  ['changes requested (fix cycle)', /changes requested|CHANGES_REQUESTED|review notes/i],
  ['task approved', /task approved/i],
  ['reminder: stage tasks accepted, stage not completed', /all tasks accepted/i],
  ['reminder: architect stage still open', /is yours and still open/i],
  ['message from human', /new message from human/i],
  ['message from agent', /new message from (?!human)/i],
  ['unread messages', /unread messages/i],
  ['tool execution finished', /tool execution .* finished/i],
  ['retry after technical error', /retry after a technical error|technical error/i],
  ['resumed after pause / limit', /^resumed \(/i],
  ['manual wake', /manual wake/i],
  ['gate decided by user', /approved by the user|stage .* approved|gate/i],
];
const reasonKind = (r) => (REASONS.find(([, re]) => re.test(r)) ?? ['other'])[0];
const logStats = (log) => {
  const lines = log.split('\n');
  const tools = {};
  let commands = 0;
  let messages = 0;
  let errors = 0;
  let codexTokens = null;
  let claudeTurns = null;
  for (const l of lines) {
    const t = /^🔧 (\S+)/.exec(l);
    if (t) tools[t[1]] = (tools[t[1]] ?? 0) + 1;
    if (l.startsWith('$ ')) commands++;
    if (l.startsWith('💬')) messages++;
    if (l.startsWith('❌')) errors++;
    const ct = /turn done \(in (\d+) \/ out (\d+) tokens\)/.exec(l);
    if (ct) codexTokens = { input: (codexTokens?.input ?? 0) + Number(ct[1]), output: (codexTokens?.output ?? 0) + Number(ct[2]) };
    const cl = /^— \w+.*?, (\d+) turns/.exec(l);
    if (cl) claudeTurns = Number(cl[1]);
  }
  return { lines: lines.length, toolCalls: Object.values(tools).reduce((a, b) => a + b, 0), tools, commands, messages, errors, codexTokens, claudeTurns };
};
const runs = all('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at', pid).map((r) => {
  const s = logStats(r.log ?? '');
  const dur = r.finished_at ? (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000 : null;
  return {
    id: r.id,
    agent: r.agent,
    stage: stageAt(r.started_at),
    reason: r.reason,
    kind: reasonKind(r.reason),
    status: r.status,
    failure: r.failure ? JSON.parse(r.failure).kind : null,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationSec: dur,
    ...s,
  };
});
// Potentially redundant: a turn that called no tool and ran no command (nothing done), or one that only read
// context / inbox, or an identical reason repeated for the same agent in the same stage.
const READ_ONLY = new Set(['hub.get_context', 'hub.read_inbox', 'hub.read_history', 'hub.list_tasks', 'hub.kb_list', 'hub.list_artifacts', 'hub.get_artifact', 'hub.get_reviews', 'hub.list_production_tools', 'mcp__hub__get_context', 'mcp__hub__read_inbox', 'mcp__hub__read_history', 'mcp__hub__list_tasks']);
const seen = new Map();
for (const r of runs) {
  const acting = Object.keys(r.tools).filter((t) => !READ_ONLY.has(t)).length + r.commands;
  const key = `${r.agent}|${r.stage}|${r.reason}`;
  r.repeatOfSameReason = seen.has(key);
  seen.set(key, true);
  r.class = r.status === 'error' ? 'failed' : r.toolCalls + r.commands === 0 ? 'no-op (nothing called)' : acting === 0 ? 'read-only (context/inbox only)' : r.repeatOfSameReason ? 'useful, repeated reason' : 'useful';
}

// ------------------------------------------------------------------ other project facts
const tasks = all('SELECT id, title, status, stage_id, created_at, updated_at FROM tasks WHERE project_id = ?', pid);
const reviews = hasTable('reviews') ? all('SELECT task_id, decision, iteration FROM reviews WHERE project_id = ?', pid) : [];
const execs = hasTable('tool_executions') ? all('SELECT tool_id, status, stage_id, requested_by FROM tool_executions WHERE project_id = ?', pid) : [];
const msgCounts = all('SELECT sender, COALESCE(recipient, \'(all)\') AS recipient, COUNT(*) AS n, SUM(LENGTH(body)) AS chars FROM messages WHERE project_id = ? GROUP BY sender, recipient', pid);
const approvals = all('SELECT kind, status, COUNT(*) AS n FROM approvals WHERE project_id = ? GROUP BY kind, status', pid);

// ------------------------------------------------------------------ prompt and MCP tool sizes (live hub, GET only)
let promptSizes = null;
let toolSchemas = null;
if (!flag('no-hub')) {
  try {
    const cfg = JSON.parse(readFileSync(join(desktopDir, 'config.json'), 'utf8'));
    const hub = arg('hub', `http://127.0.0.1:${cfg.port ?? 8787}`);
    const admin = cfg.token; // used locally for the GET below, never written to the report
    const agents = all('SELECT name, role, provider, token FROM agents WHERE project_id = ?', pid);
    promptSizes = {};
    toolSchemas = {};
    for (const a of agents) {
      const r = await fetch(`${hub}/api/projects/${pid}/agents/${a.name}/prompt`, { headers: { authorization: `Bearer ${admin}` } });
      if (r.ok) {
        const p = await r.json();
        const len = (s) => (typeof s === 'string' ? s.length : JSON.stringify(s ?? '').length);
        // knowledge: the KB section of the prompt (text) or a list of entries, depending on the hub version.
        const kb = Array.isArray(p.knowledge) ? p.knowledge.map((k) => ({ title: k.title, chars: (k.body ?? '').length })) : [{ title: '(section)', chars: len(p.knowledge) }];
        promptSizes[a.name] = { role: a.role, provider: a.provider, fullChars: len(p.full), systemProtocolChars: len(p.system), responsibilitiesChars: len(p.responsibilities), instructionsChars: len(p.instructions), profileChars: len(p.profile), knowledgeChars: kb.reduce((n, k) => n + k.chars, 0), knowledgeEntries: kb };
        // Size of every '=== SECTION ===' block of the full prompt (protocol, settings, profile, KB, tasks, workflow stage…).
        const sections = {};
        let head = '(start)';
        for (const line of String(p.full ?? '').split('\n')) {
          if (line.startsWith('=== ')) head = line.replace(/=+/g, '').replace(/\(.*\)/, '').trim();
          sections[head] = (sections[head] ?? 0) + line.length + 1;
        }
        promptSizes[a.name].sectionChars = sections;
      } else promptSizes[a.name] = { error: `HTTP ${r.status}` };
      const t = await fetch(`${hub}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      if (t.ok) {
        const list = (await t.json()).result?.tools ?? [];
        toolSchemas[a.name] = { tools: list.length, schemaChars: JSON.stringify(list).length, largest: list.map((x) => [x.name, JSON.stringify(x).length]).sort((a, b) => b[1] - a[1]).slice(0, 5) };
      }
    }
  } catch (e) {
    promptSizes = { error: `prompt / tool sizes not available: ${e.message} (is Agent Hub running? use --no-hub to skip)` };
  }
}

// ------------------------------------------------------------------ real token usage recorded by the CLIs
const repo = project.repo_path ?? '';
const firstRun = runs[0]?.startedAt ?? project.created_at;
const inWindow = (t, agent) => runs.find((r) => r.agent === agent && t >= r.startedAt && t <= (r.finishedAt ?? '9999') ) ?? null;
const claudeAgents = all("SELECT name FROM agents WHERE project_id = ? AND provider = 'claude'", pid).map((a) => a.name);
const codexAgents = all("SELECT name FROM agents WHERE project_id = ? AND provider = 'codex'", pid).map((a) => a.name);

const claude = { dir: null, sessions: 0, matched: 0, unmatchedSessions: 0, byRun: {}, totals: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, requests: 0 }, unmatchedTotals: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, requests: 0 } };
const cdir = join(homedir(), '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
if (repo && existsSync(cdir)) {
  claude.dir = cdir;
  for (const f of readdirSync(cdir).filter((x) => x.endsWith('.jsonl'))) {
    const p = join(cdir, f);
    if (statSync(p).mtime.toISOString() < firstRun) continue;
    claude.sessions++;
    const seenReq = new Set();
    const sum = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, requests: 0 };
    let start = null;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.timestamp && !start) start = e.timestamp;
      const u = e.message?.usage;
      if (e.type !== 'assistant' || !u) continue;
      const key = e.requestId ?? e.message?.id ?? e.uuid;
      if (seenReq.has(key)) continue; // one API request is logged once per content block
      seenReq.add(key);
      sum.input += u.input_tokens ?? 0;
      sum.cacheCreation += u.cache_creation_input_tokens ?? 0;
      sum.cacheRead += u.cache_read_input_tokens ?? 0;
      sum.output += u.output_tokens ?? 0;
      sum.requests++;
    }
    const match = start ? claudeAgents.map((a) => inWindow(start, a)).find(Boolean) : null;
    const target = match ? claude.totals : claude.unmatchedTotals;
    for (const k of Object.keys(sum)) target[k] += sum[k];
    if (match) {
      claude.matched++;
      const b = (claude.byRun[match.id] ??= { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, requests: 0 });
      for (const k of Object.keys(sum)) b[k] += sum[k];
    } else claude.unmatchedSessions++;
  }
}

const codex = { sessions: 0, matched: 0, byRun: {}, totals: { input: 0, cachedInput: 0, output: 0, reasoning: 0 } };
const walk = (d, out = []) => {
  if (!existsSync(d)) return out;
  for (const x of readdirSync(d)) {
    const p = join(d, x);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (x.endsWith('.jsonl')) out.push(p);
  }
  return out;
};
for (const p of walk(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'))) {
  if (statSync(p).mtime.toISOString() < firstRun) continue;
  let cwd = '';
  let start = null;
  let last = null;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'session_meta') {
      cwd = e.payload?.cwd ?? '';
      start = e.payload?.timestamp ?? e.timestamp;
    }
    const info = e.payload?.type === 'token_count' ? e.payload.info : null;
    if (info?.total_token_usage) last = info.total_token_usage;
  }
  if (!repo || cwd.toLowerCase().replace(/\\/g, '/') !== repo.toLowerCase().replace(/\\/g, '/')) continue;
  codex.sessions++;
  const match = start ? codexAgents.map((a) => inWindow(start, a)).find(Boolean) : null;
  if (!match || !last) continue;
  codex.matched++;
  codex.byRun[match.id] = { input: last.input_tokens ?? 0, cachedInput: last.cached_input_tokens ?? 0, output: last.output_tokens ?? 0, reasoning: last.reasoning_output_tokens ?? 0 };
  for (const [k, v] of Object.entries({ input: last.input_tokens, cachedInput: last.cached_input_tokens, output: last.output_tokens, reasoning: last.reasoning_output_tokens })) codex.totals[k] += v ?? 0;
}
for (const r of runs) r.tokens = claude.byRun[r.id] ?? codex.byRun[r.id] ?? null;

// ------------------------------------------------------------------ aggregate + write
const group = (xs, key) => xs.reduce((m, x) => ((m[key(x)] ??= []).push(x), m), {});
const byAgentStage = Object.fromEntries(Object.entries(group(runs, (r) => `${r.agent} · ${r.stage}`)).map(([k, v]) => [k, v.length]));
const byKind = Object.fromEntries(Object.entries(group(runs, (r) => `${r.agent} · ${r.kind}`)).map(([k, v]) => [k, v.length]));
const byClass = Object.fromEntries(Object.entries(group(runs, (r) => r.class)).map(([k, v]) => [k, v.length]));
const report = {
  generatedAt: new Date().toISOString(),
  project: { id: pid, name: project.name, kind: project.kind, autonomy: project.autonomy, approvalPolicy: project.approval_policy ?? 'MANUAL', runCount: project.run_count, maxRuns: project.max_runs },
  workflow: run ? { template: run.template_name, version: run.template_version, status: run.status, stages: stages.map((s) => ({ n: s.idx + 1, name: s.name, status: s.status, attempt: s.attempt, role: stageDefs[s.idx]?.role, review: stageDefs[s.idx]?.requiresReview, gate: stageDefs[s.idx]?.requiresApproval })) } : null,
  runsTotal: runs.length,
  runsByAgentAndStage: byAgentStage,
  runsByAgentAndReason: byKind,
  runsByClass: byClass,
  tasks: { total: tasks.length, byStatus: Object.fromEntries(Object.entries(group(tasks, (t) => t.status)).map(([k, v]) => [k, v.length])) },
  reviews: { total: reviews.length, changesRequested: reviews.filter((r) => r.decision !== 'APPROVED').length },
  toolExecutions: Object.fromEntries(Object.entries(group(execs, (e) => `${e.tool_id} · ${e.status}`)).map(([k, v]) => [k, v.length])),
  approvals,
  messages: msgCounts,
  promptSizes,
  mcpToolSchemas: toolSchemas,
  tokens: { claude, codex },
  runs,
};
const base = `audit-${pid}`;
writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
const md = [
  `# Audit ${project.name} (${pid}) — ${report.generatedAt}`,
  `Runs: ${runs.length} (project counter ${project.run_count}/${project.max_runs})`,
  `\n## Runs by agent and stage\n${Object.entries(byAgentStage).map(([k, v]) => `- ${k}: ${v}`).join('\n')}`,
  `\n## Runs by agent and wake reason\n${Object.entries(byKind).map(([k, v]) => `- ${k}: ${v}`).join('\n')}`,
  `\n## Run classes\n${Object.entries(byClass).map(([k, v]) => `- ${k}: ${v}`).join('\n')}`,
  `\n## Tokens recorded by Claude Code (runs of this project)\n- sessions matched to runs: ${claude.matched}/${claude.sessions} (other sessions in the same folder — e.g. manual work: ${claude.unmatchedSessions})\n- input ${claude.totals.input} · cache write ${claude.totals.cacheCreation} · cache read ${claude.totals.cacheRead} · output ${claude.totals.output} · API requests ${claude.totals.requests}\n- unmatched sessions: input ${claude.unmatchedTotals.input} · cache write ${claude.unmatchedTotals.cacheCreation} · cache read ${claude.unmatchedTotals.cacheRead} · output ${claude.unmatchedTotals.output} · requests ${claude.unmatchedTotals.requests}`,
  `\n## Tokens recorded by Codex\n- sessions in the project folder: ${codex.sessions}, matched to runs: ${codex.matched}\n- input ${codex.totals.input} · cached ${codex.totals.cachedInput} · output ${codex.totals.output} · reasoning ${codex.totals.reasoning}`,
  `\n## Prompt size (current state)\n\`\`\`\n${JSON.stringify(promptSizes, null, 2)}\n\`\`\``,
  `\n## MCP tool schemas\n\`\`\`\n${JSON.stringify(toolSchemas, null, 2)}\n\`\`\``,
  `\n## Runs\n| # | agent | stage | reason kind | class | status | min | tools | cmds | tokens |\n|---|---|---|---|---|---|---|---|---|---|\n${runs
    .map((r, i) => `| ${i + 1} | ${r.agent} | ${r.stage} | ${r.kind} | ${r.class} | ${r.status}${r.failure ? ` (${r.failure})` : ''} | ${r.durationSec != null ? (r.durationSec / 60).toFixed(1) : '—'} | ${r.toolCalls} | ${r.commands} | ${r.tokens ? JSON.stringify(r.tokens) : r.codexTokens ? `codex log: ${JSON.stringify(r.codexTokens)}` : "—"} |`)
    .join('\n')}`,
].join('\n');
writeFileSync(`${base}.md`, md);
console.log(md.split('\n## Runs\n')[0]);
console.log(`\nWritten: ${base}.json, ${base}.md (no secrets, no message texts).`);
