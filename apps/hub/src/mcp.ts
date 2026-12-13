import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ARTIFACT_TYPES,
  KB_CATEGORIES,
  HUMAN,
  agentBranch,
  guessArtifactType,
  isTextMime,
  normalizeProjectRelPath,
  type Agent,
  type Artifact,
  type ArtifactIngestResult,
  type ArtifactRef,
  type ArtifactVersion,
  type KbVersion,
  type Message,
  type ProfileFile,
  type ReferenceFetchRequest,
  type ProductionTool,
  type Task,
  type ToolExecution,
} from '@agent-hub/shared';
import type { Store } from './store.ts';

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

const fmtMsg = (m: Message) => `#${m.id} [${m.createdAt}] ${m.from} → ${m.to ?? 'all'}${m.taskId ? ` (task ${m.taskId})` : ''}:\n${m.body}`;
const fmtTask = (t: Task) =>
  `${t.id} [${t.status}] "${t.title}" → ${t.assignee ?? '-'} (by ${t.createdBy}, review iteration ${t.submissions}, fix cycles used: ${t.iterations})` +
  (t.pausedReason ? `\n  PAUSED: ${t.pausedReason}` : '') +
  (t.description ? `\n  description: ${t.description}` : '') +
  (t.reviewNotes ? `\n  review notes: ${t.reviewNotes}` : '') +
  (t.summary ? `\n  executor summary: ${t.summary}` : '') +
  (t.deliverables?.length ? `\n  deliverables: ${t.deliverables.join(', ')}` : '') +
  (t.artifactVersions?.length ? `\n  submitted versions: ${t.artifactVersions.map((r) => `${r.path ?? r.artifactId} = ${r.artifactId} v${r.version}`).join(', ')}` : '');

/** Capabilities the MCP server needs from the hub process (files are only reachable through the runner). */
export interface McpServices {
  /** Ask the runner to read/verify/hash/snapshot/upload a project file. */
  ingest: (projectId: string, path: string) => Promise<ArtifactIngestResult>;
  /** Text of a stored blob if it exists and is at most `max` bytes. */
  readBlobText: (projectId: string, sha256: string, max: number) => Promise<string | null>;
  /** Ask the runner to copy a profile reference file into the agent's working directory. */
  fetchReference: (req: Omit<ReferenceFetchRequest, 'requestId'>) => Promise<{ path: string; size: number }>;
  /** Text of a small reference file stored on the hub. */
  readProfileFileText: (file: ProfileFile, max: number) => Promise<string | null>;
}

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const fmtVersion = (v: ArtifactVersion) =>
  `v${v.version}: ${v.path} · ${v.mime} · ${kb(v.size)} · sha256 ${v.sha256} · by ${v.author}${v.taskId ? ` · task ${v.taskId}` : ''} · ${v.createdAt}` +
  `\n    exact copy (read-only): ${v.snapshotPath}${v.note ? `\n    note: ${v.note}` : ''}`;
const fmtArtifact = (a: Artifact) => {
  const v = a.versions?.[0];
  return `${a.id} [${a.type}] "${a.name}" v${a.latestVersion} — ${a.path}${v ? ` (${kb(v.size)}, ${v.mime})` : ''} · by ${a.author}${a.taskId ? ` · task ${a.taskId}` : ''}${a.description ? `\n  ${a.description}` : ''}`;
};
const TEXT_INLINE_MAX = 64 * 1024;

/** Build an MCP server bound to one authenticated agent. */
export function buildMcpServer(store: Store, agent: Agent, services: McpServices): McpServer {
  const server = new McpServer({ name: 'agent-hub', version: '0.1.0' });
  const pid = agent.projectId;
  const project = store.getProject(pid);
  const guard = async <T>(fn: () => T | Promise<T>) => {
    try {
      return text(await fn());
    } catch (e) {
      return { ...text(`Error: ${(e as Error).message}`), isError: true };
    }
  };
  const isArchitect = agent.role === 'architect';
  /** Current role (may have changed since the token was issued). */
  const agentRole = () => store.getAgent(pid, agent.name).role;

  server.registerTool(
    'get_context',
    {
      description: 'Project goal, your role, teammates, autonomy mode and the current task board. Call this first.',
    },
    () =>
      guard(() => {
        const s = store.getState(pid);
        // Re-read: role/name may have been edited since the token was issued.
        const me = s.agents.find((a) => a.name === agent.name) ?? agent;
        const label = (a: typeof me) => (a.displayName && a.displayName !== a.name ? `${a.displayName} [address: ${a.name}]` : a.name);
        return [
          `You are "${label(me)}" — ${me.role}.`,
          `Project: ${s.project.name} (autonomy: ${s.project.autonomy}, base branch: ${s.project.baseBranch})`,
          `Goal:\n${s.project.goal || '(not set — ask the human)'}`,
          `Team: ${s.agents.map((a) => `${label(a)} (${a.role}, ${a.provider})`).join(', ')}, plus "${HUMAN}". Use the address in post_message "to".`,
          s.project.kind === 'production'
            ? [
                `Project type: production — shared working directory, deliverables are reviewed and accepted without git merge.`,
                `Working directory (on the runner): ${s.project.repoPath || '(being prepared by the runner)'}`,
                `Your access: ${me.role === 'architect' ? 'read; on workflow stages you produce yourself (role: architect) you may create files in the working directory and register them with register_artifact / create_artifact_version — never modify the executor’s deliverables' : 'read and write'}`,
              ].join('\n')
            : [
                `Project type: development — git repository, your work happens in a worktree and is merged into ${s.project.baseBranch} after approval.`,
                `Repository (on the runner): ${s.project.repoPath || '(being prepared by the runner)'}`,
                `Your git branch: ${agentBranch(agent.name)}`,
              ].join('\n'),
          `Tasks:\n${s.tasks.map(fmtTask).join('\n') || '(none)'}`,
          profileContext(me.role),
        ]
          .filter(Boolean)
          .join('\n\n');
      }),
  );

  /** Profile + knowledge summary for get_context (the full selection is in the turn prompt). */
  function profileContext(role: Agent['role']): string {
    const p = store.getProject(pid);
    if (!p.profileId) return 'Profile: none (no knowledge base for this project).';
    const pr = store.kb.getProfile(p.profileId);
    const actives = store.kb.activeVersions(p.profileId, role);
    const always = store.kb.listEntries(p.profileId).filter((e) => e.alwaysInclude && e.active && actives.some((a) => a.v.entryId === e.id));
    const roleText = role === 'architect' ? pr.architectInstructions : pr.executorInstructions;
    return [
      `Profile: "${pr.name}"${pr.description ? ` — ${pr.description}` : ''}`,
      roleText.trim() && `Profile instructions for the ${role}:\n${roleText.trim()}`,
      pr.generalInstructions.trim() && `Profile general instructions:\n${pr.generalInstructions.trim()}`,
      pr.technicalStandards.trim() && `Technical standards:\n${pr.technicalStandards.trim()}`,
      pr.qualityCriteria.trim() && `Quality criteria:\n${pr.qualityCriteria.trim()}`,
      `Knowledge base: ${actives.length} active rule(s) for your role${always.length ? `; always apply: ${always.map((e) => `[${e.id}] ${e.active!.title}`).join(', ')}` : ''}. Use kb_search / kb_list / kb_get to read them.`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  // ------------------------------------------------------------ knowledge
  // Read tools return only ACTIVE entries of this project's own profile (isolation between profiles).
  // Agents can propose rules (DRAFT, needs the user's approval) but never change approved ones.

  const kbCategory = z.enum(KB_CATEGORIES);
  const fmtEntryLine = (v: KbVersion) => `[${v.entryId}] ${v.title} (${v.category}${v.scope !== 'all' ? `, ${v.scope}` : ''}, v${v.version})`;

  server.registerTool(
    'kb_search',
    {
      description: "Search the project profile's knowledge base (active, approved entries only) by words. Returns ids, titles and snippets — read full text with kb_get.",
      inputSchema: { query: z.string().min(1).max(500), category: kbCategory.optional(), limit: z.number().int().min(1).max(30).optional() },
    },
    ({ query, category, limit }) =>
      guard(() => {
        const hits = store.kb.search(store.profileOf(pid), query, { category, role: agentRole(), limit: limit ?? 10 });
        return hits.map(({ v }) => `${fmtEntryLine(v)}\n  ${v.body.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n') || '(nothing found)';
      }),
  );

  server.registerTool(
    'kb_list',
    {
      description: 'List active knowledge-base entries of the project profile (titles), optionally by category, plus the profile reference files.',
      inputSchema: { category: kbCategory.optional() },
    },
    ({ category }) =>
      guard(() => {
        const profileId = store.profileOf(pid);
        const list = store.kb.activeVersions(profileId, agentRole()).filter(({ v }) => !category || v.category === category);
        const files = store.kb.listFiles(profileId);
        return [
          list.map(({ v, always }) => `${fmtEntryLine(v)}${always ? ' · always apply' : ''}`).join('\n') || '(no active entries)',
          files.length ? `Reference files (kb_fetch_reference):\n${files.map((f) => `- ${f.id}: ${f.name} (${f.mime}, ${f.size} B)${f.description ? ` — ${f.description}` : ''}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
      }),
  );

  server.registerTool(
    'kb_get',
    {
      description: 'Full text of one knowledge-base entry (its ACTIVE version). Drafts and deprecated versions are not available to agents.',
      inputSchema: { entryId: z.string() },
    },
    ({ entryId }) =>
      guard(() => {
        const profileId = store.profileOf(pid);
        let e;
        try {
          e = store.kb.getEntry(entryId);
        } catch {
          throw new Error('entry not found');
        }
        if (e.profileId !== profileId) throw new Error('entry not found'); // other profiles are invisible
        if (!e.active) throw new Error('this entry has no active (approved) version — it must not be used');
        const v = e.active;
        if (v.scope !== 'all' && v.scope !== agentRole()) throw new Error(`this entry applies to the ${v.scope} only`);
        const files = store.kb.listFiles(profileId).filter((f) => f.entryId === e.id);
        return `${fmtEntryLine(v)}${v.tags.length ? `\ntags: ${v.tags.join(', ')}` : ''}\n\n${v.body}${files.length ? `\n\nAttached reference files: ${files.map((f) => `${f.id} (${f.name})`).join(', ')}` : ''}`;
      }),
  );

  server.registerTool(
    'kb_fetch_reference',
    {
      description:
        'Make a profile reference file available to you: the runner copies it into .agent-hub/references/ in your working directory (read-only, never committed). Small text files are also returned inline.',
      inputSchema: { fileId: z.string() },
    },
    ({ fileId }) =>
      guard(async () => {
        const profileId = store.profileOf(pid);
        let f;
        try {
          f = store.kb.getFile(fileId);
        } catch {
          throw new Error('reference file not found');
        }
        if (f.profileId !== profileId) throw new Error('reference file not found');
        const r = await services.fetchReference({ projectId: pid, agent: agent.name, fileId: f.id, name: f.name, sha256: f.sha256 });
        const text = isTextMime(f.mime) ? await services.readProfileFileText(f, TEXT_INLINE_MAX) : null;
        return `Saved to ${r.path} (${r.size} B, ${f.mime}).${text !== null ? `\n\ncontent:\n${text}` : ''}`;
      }),
  );

  server.registerTool(
    'review_insights',
    {
      description:
        'Recurring findings from past structured reviews (required changes of CHANGES_REQUESTED reviews, across projects sharing this profile), grouped by similarity with counts and source ids. Use it to spot problems worth a rule.',
    },
    () =>
      guard(() => {
        const groups = store.reviewInsights(pid);
        if (!groups.length) return '(no review findings yet)';
        return groups
          .slice(0, 15)
          .map(
            (g, i) =>
              `${i + 1}. ×${g.count} in ${g.tasks} task(s): ${g.examples.join(' | ')}\n   sources: ${g.sources
                .slice(0, 8)
                .map((s) => `task ${s.taskId} / review ${s.reviewId}${s.projectId !== pid ? ` (project ${s.projectId})` : ''}`)
                .join('; ')}`,
          )
          .join('\n');
      }),
  );

  server.registerTool(
    'kb_propose_rule',
    {
      description:
        'Propose a new knowledge-base rule (or a new version of an existing entry via entryId) based on recurring review findings, mistakes or approved decisions. It is saved as a DRAFT and takes effect only after the user approves it. Sources from this project are required.',
      inputSchema: {
        title: z.string().min(3).max(200),
        rule: z.string().min(10).max(5000).describe('The rule itself, phrased as an actionable instruction'),
        rationale: z.string().min(10).max(3000).describe('Why: the recurring problem or decision it is based on'),
        category: kbCategory,
        scope: z.enum(['all', 'architect', 'executor']).describe('Who it applies to'),
        tags: z.array(z.string().min(1).max(40)).max(10).optional(),
        entryId: z.string().optional().describe('Existing entry to amend (creates a new version)'),
        sources: z
          .array(z.object({ taskId: z.string().optional(), reviewId: z.string().optional(), artifactId: z.string().optional(), version: z.number().int().min(1).optional() }))
          .min(1)
          .max(20),
      },
    },
    (a) =>
      guard(() => {
        const v = store.proposeRule(pid, agent.name, { ...a, tags: a.tags ?? [] });
        return `Proposal saved as DRAFT ${v.entryId} v${v.version}. It is not in effect until the user approves it.`;
      }),
  );

  server.registerTool(
    'read_inbox',
    { description: 'Return messages addressed to you (or to everyone) that you have not read yet, and mark them read.' },
    () =>
      guard(() => {
        const msgs = store.readInbox(agent);
        return msgs.length ? msgs.map(fmtMsg).join('\n\n') : 'Inbox empty.';
      }),
  );

  server.registerTool(
    'read_history',
    {
      description: 'Read the last N messages of the project channel (all participants).',
      inputSchema: { limit: z.number().int().min(1).max(200).default(30) },
    },
    ({ limit }) => guard(() => store.listMessages(pid, limit).map(fmtMsg).join('\n\n') || '(empty)'),
  );

  server.registerTool(
    'post_message',
    {
      description: `Send a message. "to" is a teammate name, "${HUMAN}" for the human operator, or omit for everyone. Messaging a teammate wakes them up.`,
      inputSchema: {
        body: z.string().min(1),
        to: z.string().optional(),
        taskId: z.string().optional(),
      },
    },
    ({ body, to, taskId }) =>
      guard(() => {
        const m = store.postMessage(pid, agent.name, to ?? null, body, taskId ?? null);
        return `Sent #${m.id}.`;
      }),
  );

  server.registerTool(
    'list_tasks',
    {
      description: 'List tasks on the board, optionally filtered by status.',
      inputSchema: {
        status: z.enum(['proposed', 'todo', 'in_progress', 'review', 'merge_pending', 'done', 'cancelled']).optional(),
      },
    },
    ({ status }) =>
      guard(() => {
        const tasks = store.listTasks(pid).filter((t) => !status || t.status === status);
        return tasks.map(fmtTask).join('\n') || '(no tasks)';
      }),
  );

  server.registerTool(
    'get_workflow',
    {
      description:
        'Workflow of the project: every stage with its status, the current stage (role, instructions, inputs with exact artifact versions, expected outputs, acceptance criteria, review / approval requirements) and the stage tasks.',
    },
    () =>
      guard(() => {
        const s = store.workflow.state(pid);
        if (!s) return 'This project has no workflow.';
        const ctx = store.workflow.contextFor(pid)!;
        const tasks = store.listTasks(pid);
        const lines = [
          `Workflow "${s.run.templateName}" (template v${s.run.templateVersion}) — ${s.run.status}${s.run.reason ? `: ${s.run.reason}` : ''}`,
          ...s.stages.map((st) => {
            const own = tasks.filter((t) => t.stageId === st.id);
            return `${st.index === s.run.currentIndex ? '→' : ' '} ${st.index + 1}. ${st.name} (key: ${st.key}) [${st.status}${st.attempt > 1 ? `, attempt ${st.attempt}` : ''}]${st.reason ? ` — ${st.reason}` : ''}${own.length ? ` · tasks: ${own.map((t) => `${t.id} ${t.status}`).join(', ')}` : ''}`;
          }),
          '',
          `Current stage: ${ctx.stage.name} (responsible: ${ctx.stage.role})`,
          ctx.stage.instructions ? `Instructions: ${ctx.stage.instructions}` : '',
          `Inputs: ${ctx.inputs.map((i) => `${i.stage} → ${i.versions.map((v) => `${v.artifactId} v${v.version}`).join(', ') || 'text result'}`).join('; ') || '(none)'}`,
          `Expected outputs: ${ctx.stage.outputs.join('; ') || '(not specified)'}`,
          `Acceptance criteria: ${ctx.stage.acceptanceCriteria || '(not specified)'}`,
          `Review by the other agent: ${ctx.stage.requiresReview ? 'yes' : 'no'}; user approval: ${ctx.stage.requiresApproval ? 'yes' : 'no'}`,
        ];
        return lines.filter(Boolean).join('\n');
      }),
  );

  // ------------------------------------------------------------ production tools
  const fmtTool = (t: ProductionTool) =>
    `${t.id} — ${t.name}${t.paid ? ' [PAID]' : ''}${t.diagnostic ? ' [diagnostic: also before the workflow starts]' : ''}${t.resources.gpu ? ' [GPU]' : t.resources.heavy ? ' [heavy]' : ''} · ${t.availability}` +
    (t.availability === 'unavailable' && t.availabilityDetail ? ` (${t.availabilityDetail})` : '');
  const fmtExec = (e: ToolExecution, log = '') =>
    [
      `${e.id} · ${e.toolName} · ${e.status}${e.awaitingApproval ? ' (waiting for the user\'s permission — paid operation)' : ''}${e.cancelRequested && !['CANCELLED'].includes(e.status) ? ' (cancel requested)' : ''}`,
      e.progress != null ? `progress: ${Math.round(e.progress * 100)}%` : '',
      `params: ${JSON.stringify(e.params)}`,
      e.taskId ? `task: ${e.taskId}` : '',
      e.stageId ? `workflow stage attempt: ${e.stageAttempt}${e.stale ? ' — STALE (superseded; outputs not registered)' : ''}` : '',
      e.error ? `error: ${e.error}` : '',
      e.exitCode != null ? `exit code: ${e.exitCode}` : '',
      e.outputs.length ? `outputs (${e.outputs.length}): ${e.outputs.slice(0, 30).map((o) => o.path).join(', ')}${e.outputs.length > 30 ? ' …' : ''}` : '',
      e.artifacts.length ? `registered artifacts: ${e.artifacts.map((a) => `${a.path} → ${a.artifactId} v${a.version}`).join(', ')} (not approved — review/submit as usual)` : '',
      e.result ? `result (stdout):\n${e.result.slice(0, 8000)}` : '',
      log ? `log (tail):\n${log.slice(-3000)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  const myTools = () => store.tools.listTools().filter((t) => t.enabled && t.roles.includes(agentRole()));

  server.registerTool(
    'list_production_tools',
    { description: 'Production tools you may run on the local runner (id, name, flags, availability). Use get_production_tool for parameters.' },
    () => guard(() => myTools().map(fmtTool).join('\n') || 'No production tools are available for your role.'),
  );

  server.registerTool(
    'get_production_tool',
    { description: 'Description, typed parameters and expected outputs of one production tool.', inputSchema: { tool_id: z.string() } },
    ({ tool_id }) =>
      guard(() => {
        const t = myTools().find((x) => x.id === tool_id);
        if (!t) throw new Error(`tool "${tool_id}" is not available for your role (see list_production_tools)`);
        return [
          fmtTool(t),
          t.description,
          `timeout: ${t.timeoutSec}s`,
          'parameters:',
          ...t.params.map(
            (p) =>
              `- ${p.name} (${p.type}${p.required ? ', required' : ''}${p.default !== undefined ? `, default ${JSON.stringify(p.default)}` : ''}${p.enum ? `, one of ${p.enum.join('|')}` : ''}${p.min !== undefined ? `, min ${p.min}` : ''}${p.max !== undefined ? `, max ${p.max}` : ''}): ${p.description}`,
          ),
          'outputs:',
          ...t.outputs.map((o) => `- ${o.path} → ${o.type}${o.register ? ' (registered as artifact)' : ''}${o.required ? '' : ' (optional)'}`),
          'Paths are relative to the project directory.',
        ].join('\n');
      }),
  );

  server.registerTool(
    'run_production_tool',
    {
      description:
        'Queue a production tool on the runner. Returns at once with an execution id — the tool runs asynchronously. ' +
        'Do NOT poll: you are woken with the result when it finishes (then call get_tool_execution). End your turn or continue other work. ' +
        'Identical runs (same tool, params, task and stage attempt) are not started twice. Outputs become artifacts but are NOT approved — submit them for review as usual. ' +
        'For SHORT steps (status checks, verification, quick conversions — seconds, not minutes) pass wait_timeout_seconds (up to 90): if the tool finishes in time you get the full result in this call and continue in the same turn, and you are not woken for it. If it takes longer it simply continues asynchronously (not restarted) and you are woken as usual. Do not wait on long jobs such as renders.',
      inputSchema: {
        tool_id: z.string(),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
        task_id: z.string().optional().describe('Your task this run belongs to (recommended)'),
        register_outputs: z.boolean().optional().describe('Register declared outputs as artifacts (default true)'),
        request_id: z.string().max(100).optional().describe('Idempotency key for retries'),
        rerun: z.boolean().optional().describe('Run again although an identical run already completed'),
        wait_timeout_seconds: z.number().int().min(0).max(90).optional().describe('Wait up to N seconds (max 90) for the result in this call — for short steps only'),
      },
    },
    ({ tool_id, params, task_id, register_outputs, request_id, rerun, wait_timeout_seconds }, extra) =>
      guard(async () => {
        const r = store.tools.run(pid, agent.name, { toolId: tool_id, params, taskId: task_id, registerOutputs: register_outputs, requestId: request_id, rerun });
        const wait = Math.min(90, Math.max(0, wait_timeout_seconds ?? 0));
        if (r.duplicate && !['QUEUED', 'RUNNING'].includes(r.execution.status)) return `An identical execution already exists — not started again:\n${fmtExec(r.execution, store.tools.getLog(r.execution.id))}`;
        if (wait > 0 && !r.execution.awaitingApproval) {
          const w = await store.tools.waitForResult(r.execution.id, wait * 1000, extra?.signal);
          if (w.delivered) return `Finished ${w.execution.id} — result delivered in this call (you will not be woken for it):\n${fmtExec(w.execution, store.tools.getLog(w.execution.id))}`;
          return `${r.duplicate ? 'An identical execution is already running' : `Queued ${r.execution.id}`} — still ${w.execution.status} after ${wait}s; it continues asynchronously (not restarted). You will be woken when it finishes; do not poll.`;
        }
        return r.duplicate
          ? `An identical execution already exists — not started again:\n${fmtExec(r.execution)}`
          : `Queued ${r.execution.id}${r.execution.awaitingApproval ? ' — waiting for the user\'s permission (paid operation in manual mode)' : ''}. You will be woken when it finishes; do not poll.`;
      }),
  );

  server.registerTool(
    'get_tool_execution',
    { description: 'State, progress, outputs, registered artifacts and log tail of a tool execution.', inputSchema: { execution_id: z.string() } },
    ({ execution_id }) =>
      guard(() => {
        const e = store.tools.getExecution(execution_id);
        if (e.projectId !== pid) throw new Error('execution belongs to another project');
        return fmtExec(e, store.tools.getLog(e.id));
      }),
  );

  server.registerTool(
    'cancel_tool_execution',
    { description: 'Cancel a queued or running tool execution (the process and its child processes are stopped).', inputSchema: { execution_id: z.string() } },
    ({ execution_id }) =>
      guard(() => {
        const e = store.tools.getExecution(execution_id);
        if (e.projectId !== pid) throw new Error('execution belongs to another project');
        const c = store.tools.cancel(e.id, agent.name);
        return c.status === 'CANCELLED' ? `Cancelled ${c.id}.` : `Cancellation of ${c.id} requested — the runner stops the process.`;
      }),
  );

  server.registerTool(
    'get_reviews',
    {
      description: 'Review history of a task: every decision with iteration, reviewer, assessment, score, comments, required changes and the exact artifact versions reviewed.',
      inputSchema: { taskId: z.string() },
    },
    ({ taskId }) =>
      guard(() => {
        store.getTask(pid, taskId);
        const list = store.listReviews(pid, taskId);
        return list.length ? JSON.stringify(list, null, 2) : '(no reviews yet)';
      }),
  );

  server.registerTool(
    'ask_human',
    {
      description: 'Ask the human operator a question that blocks progress. The answer arrives later in your inbox; end your turn after asking.',
      inputSchema: { question: z.string().min(1), details: z.string().default(''), taskId: z.string().optional() },
    },
    ({ question, details, taskId }) =>
      guard(() => {
        store.createApproval(pid, 'question', agent.name, taskId ?? null, question, details);
        return 'Question sent to the human. End your turn; you will be woken with the answer.';
      }),
  );

  if (isArchitect) {
    server.registerTool(
      'create_task',
      {
        description:
          'Create a task for the executor. Make it small, concrete and verifiable (acceptance criteria in the description). In manual mode the human must approve it first.',
        inputSchema: {
          title: z.string().min(3),
          description: z.string().min(1),
          assignee: z.string().optional(),
          request_id: z
            .string()
            .max(100)
            .optional()
            .describe('Optional idempotency key: repeating the call with the same request_id in the same workflow stage attempt returns the task created first'),
        },
      },
      ({ title, description, assignee, request_id }) =>
        guard(() => {
          const t = store.createTask(pid, agent.name, title, description, assignee, request_id);
          return `Created ${t.id} [${t.status}].`;
        }),
    );

    server.registerTool(
      'review_task',
      {
        description:
          (project.kind === 'production'
            ? 'Review a task in "review": inspect exactly the submitted artifact versions (get_artifact with the version numbers from the task) first. APPROVED accepts only those versions (no merge). '
            : 'Review a task in "review": inspect the executor branch first (git diff base...branch). APPROVED merges it. ') +
          'CHANGES_REQUESTED sends it back to the executor automatically (it is woken with your review) — list every required change concretely. ' +
          'The backend records the review (iteration, reviewed versions) and moves the task; after the project limit of automatic fix cycles the task is paused for the human.',
        inputSchema: {
          taskId: z.string(),
          decision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'approve', 'reject']).describe('APPROVED or CHANGES_REQUESTED (approve/reject accepted for compatibility)'),
          assessment: z.string().max(5000).optional().describe('Overall assessment of the result (required; "notes" is accepted as an alias)'),
          notes: z.string().max(5000).optional(),
          score: z.number().int().min(1).max(10).optional().describe('Overall quality score 1–10'),
          comments: z
            .array(z.object({ text: z.string().min(1).max(2000), artifactId: z.string().optional(), version: z.number().int().min(1).optional() }))
            .max(50)
            .optional()
            .describe('Specific observations, optionally tied to an artifact version'),
          required_changes: z.array(z.string().min(1).max(2000)).max(50).optional().describe('Mandatory fixes (required for CHANGES_REQUESTED)'),
        },
      },
      ({ taskId, decision, assessment, notes, score, comments, required_changes }) =>
        guard(() => {
          const t = store.reviewTask(pid, agent.name, taskId, { decision, assessment, notes, score, comments, requiredChanges: required_changes });
          const r = store.listReviews(pid, taskId).at(-1)!;
          return `Review ${r.id} recorded (${r.decision}, iteration ${r.iteration}${r.artifactVersions.length ? `, versions ${r.artifactVersions.map((x) => `${x.artifactId} v${x.version}`).join(', ')}` : ''}). Task ${t.id} is now ${t.status}.`;
        }),
    );

    server.registerTool(
      'complete_stage',
      {
        description:
          'Finish the CURRENT workflow stage. The backend accepts it only if the stage criteria hold (no open stage tasks, at least one accepted result, approving reviews when required). ' +
          "Then the stage either waits for the user's approval (bound to the stage's artifact versions) or completes and the next stage starts automatically. " +
          'For stages the architect produces itself: register the result files first (register_artifact / create_artifact_version — they become the stage outputs and must cover the required outputs), and/or pass a textual result in result_text. Offer options when the user should choose between variants.',
        inputSchema: {
          summary: z.string().min(1).max(5000).describe('What was produced and how the acceptance criteria are met'),
          result_text: z.string().max(50_000).optional().describe('The stage result itself (architect-produced stages)'),
          options: z
            .array(z.object({ label: z.string().min(1).max(200), description: z.string().max(2000).optional(), artifactIds: z.array(z.string()).max(50).optional() }))
            .max(10)
            .optional(),
        },
      },
      ({ summary, result_text, options }) =>
        guard(() => {
          const s = store.workflow.completeStage(pid, agent.name, { summary, resultText: result_text, options });
          const st = s.stages.find((x) => x.status === 'WAITING_APPROVAL') ?? s.stages[s.run.currentIndex];
          return s.run.status === 'COMPLETED'
            ? 'Stage completed — the whole workflow is complete. Report to the human.'
            : st.status === 'WAITING_APPROVAL'
              ? `Stage "${st.name}" is waiting for the user's approval. End your turn; you will be woken when the user decides.`
              : `Stage completed. Next stage "${st.name}" [${st.status}] has started — plan it in this turn.`;
        }),
    );

    server.registerTool(
      'request_stage_return',
      {
        description:
          'Ask to return the workflow to an EARLIER, completed stage because its result must be redone (e.g. the storyboard is wrong for the voiceover). ' +
          'Give the stage (number, key or name) and a concrete reason. Under the MANUAL approval policy the owner decides; under AUTOMATIC it happens at once only when safe (nothing running, no owner decision pending or given by hand in that range, limited number of automatic returns per run) — otherwise the owner decides. ' +
          'The stage is re-run, later stages are re-checked; files and versions are kept — reuse them, do not repeat paid operations.',
        inputSchema: { stage: z.string().min(1).max(200).describe('Stage number, key or name'), reason: z.string().min(10).max(2000) },
      },
      ({ stage, reason }) => guard(() => store.workflow.requestReturn(pid, agent.name, stage, reason).message),
    );

    server.registerTool(
      'cancel_task',
      { description: 'Cancel a task that is no longer needed.', inputSchema: { taskId: z.string() } },
      ({ taskId }) => guard(() => `Task ${store.cancelTask(pid, taskId).id} cancelled.`),
    );
  } else {
    server.registerTool(
      'claim_task',
      { description: 'Mark a todo task assigned to you as in progress.', inputSchema: { taskId: z.string() } },
      ({ taskId }) => guard(() => `Task ${store.claimTask(pid, agent.name, taskId).id} in progress.`),
    );

    server.registerTool(
      'submit_for_review',
      {
        description:
          project.kind === 'production'
            ? 'Submit finished work for review. Pass `files`: every file you created or changed for this task, relative to the working directory (required). Summary: what you produced and how you checked it. No git commit is needed.'
            : `Submit finished work for review. Commit everything on your branch (${agentBranch(agent.name)}) BEFORE calling this. Summary: what changed, how you verified it. Optionally list key files in \`files\`.`,
        inputSchema: {
          taskId: z.string(),
          summary: z.string().min(1),
          files: z.array(z.string().min(1).max(500)).max(500).optional().describe('Result files, relative to the project directory'),
        },
      },
      ({ taskId, summary, files }) =>
        guard(async () => {
          // Check the state before touching any files: a duplicate/late submit must not create versions.
          const cur = store.getTask(pid, taskId);
          if (cur.assignee !== agent.name) throw new Error('only the assignee can submit this task');
          if (!['todo', 'in_progress'].includes(cur.status)) throw new Error(`task is ${cur.status} — it cannot be submitted now (already submitted or decided)`);
          let refs: ArtifactRef[] = [];
          if (project.kind === 'production') {
            // Bind the review to exact, immutable versions: register each file (or add a version if it changed).
            refs = await ingestDeliverables(taskId, files ?? []);
          }
          const t = store.submitForReview(pid, agent.name, taskId, summary, files ?? [], refs);
          return `Task ${t.id} submitted for review.${refs.length ? `\nArtifact versions: ${refs.map((r) => `${r.path} → ${r.artifactId} v${r.version}`).join(', ')}` : ''}`;
        }),
    );
  }

  // ------------------------------------------------------------- artifacts
  // Production projects only: development projects keep git as their history.

  /** Register or version every deliverable; unchanged files reuse their latest version. */
  async function ingestDeliverables(taskId: string, files: string[]): Promise<ArtifactRef[]> {
    const refs: ArtifactRef[] = [];
    const seen = new Set<string>();
    for (const raw of files) {
      const path = normalizeProjectRelPath(raw);
      if (!path) throw new Error(`invalid file path "${raw}"`);
      if (seen.has(path)) continue;
      seen.add(path);
      const file = await services.ingest(pid, path);
      const existing = store.artifacts.findByPath(pid, file.path);
      if (existing) store.assertArtifactEditable(pid, existing.id, taskId);
      const r = existing
        ? store.artifacts.addVersion(existing.id, { author: agent.name, taskId, note: `submitted for task ${taskId}` }, file)
        : store.artifacts.register(pid, { name: file.path.split('/').pop()!, type: guessArtifactType(file.path), author: agent.name, taskId }, file);
      if (existing && !('unchanged' in r && r.unchanged)) store.onArtifactVersionCreated(pid, r.artifact.id, r.version.version);
      refs.push(store.artifacts.ref(r.artifact, r.version));
    }
    return refs;
  }

  if (project.kind === 'production') {
    const typeEnum = z.enum(ARTIFACT_TYPES);

    server.registerTool(
      'list_artifacts',
      {
        description: 'List registered artifacts (results) of the project, optionally for one task or of one type. Shows the latest version of each.',
        inputSchema: { taskId: z.string().optional(), type: typeEnum.optional() },
      },
      ({ taskId, type }) =>
        guard(() => {
          const list = store.artifacts.list(pid, { taskId, type });
          return list.map(fmtArtifact).join('\n') || '(no artifacts)';
        }),
    );

    server.registerTool(
      'get_artifact',
      {
        description:
          'Metadata of an artifact and its version history. `version` selects a specific version (default: latest); the result includes `exact copy` — a read-only path (relative to the working directory) holding exactly that version. ' +
          'Set include_text=true to get the content inline for small text files (≤64 KB). Binary files are never returned inline — open the exact-copy path instead.',
        inputSchema: { artifactId: z.string(), version: z.number().int().min(1).optional(), include_text: z.boolean().optional() },
      },
      ({ artifactId, version, include_text }) =>
        guard(async () => {
          const a = store.artifacts.get(artifactId);
          if (a.projectId !== pid) throw new Error('artifact belongs to another project');
          const v = store.artifacts.getVersion(artifactId, version);
          const lines = [
            `${a.id} [${a.type}] "${a.name}" — latest v${a.latestVersion}`,
            a.description ? `description: ${a.description}` : '',
            `requested version:\n  ${fmtVersion(v)}`,
            `history:\n${a.versions!.map((x) => `  ${fmtVersion(x)}`).join('\n')}`,
          ].filter(Boolean);
          if (include_text) {
            if (!isTextMime(v.mime)) lines.push('content: (binary — read the exact-copy path)');
            else if (v.size > TEXT_INLINE_MAX) lines.push(`content: (too large to inline: ${kb(v.size)} — read the exact-copy path)`);
            else {
              const t = v.storedOnHub ? await services.readBlobText(pid, v.sha256, TEXT_INLINE_MAX) : null;
              lines.push(t === null ? 'content: (not stored on the hub — read the exact-copy path)' : `content:\n${t}`);
            }
          }
          return lines.join('\n');
        }),
    );

    // Executors always; the architect only in production projects and only for the current workflow stage it
    // produces itself (checked on every call — see architectStageId). Development projects: unchanged.
    if (!isArchitect || project.kind === 'production') {
      /**
       * For the architect: the id of the current architect-owned stage the new version belongs to, or an error.
       * Executors: null (their results are bound to tasks).
       */
      const architectStageId = (taskId?: string): string | null => {
        if (agentRole() !== 'architect') return null;
        if (project.kind !== 'production') throw new Error('the architect registers artifacts only in production projects');
        if (taskId) throw new Error('the architect does not attach artifacts to tasks — tasks are the executor’s work; omit taskId');
        const cur = store.workflow.architectStage(pid);
        if (!cur) throw new Error('the architect may register artifacts only while the current workflow stage is one it produces itself (stage role: architect). Results of executor stages come from tasks.');
        return cur.stage.id;
      };
      server.registerTool(
        'register_artifact',
        {
          description:
            'Register a file from the working directory as a new artifact (version 1). The runner verifies the file is inside the project, computes SHA-256, keeps an immutable copy and uploads it to the hub. ' +
            'Use the most specific type. If the file is already registered, use create_artifact_version instead. ' +
            'Architect: only for the current workflow stage you produce yourself (role: architect); the version becomes that stage’s output (no taskId).',
          inputSchema: {
            path: z.string().min(1).max(500).describe('File path relative to the working directory'),
            type: typeEnum,
            name: z.string().min(1).max(200).optional().describe('Human-readable title (default: file name)'),
            description: z.string().max(2000).optional(),
            taskId: z.string().optional(),
            note: z.string().max(1000).optional(),
          },
        },
        ({ path, type, name, description, taskId, note }) =>
          guard(async () => {
            const rel = normalizeProjectRelPath(path);
            if (!rel) throw new Error('path must be relative to the working directory, without ".."');
            const stageId = architectStageId(taskId);
            if (taskId) store.getTask(pid, taskId);
            const file = await services.ingest(pid, rel);
            const r = store.artifacts.register(pid, { name: name ?? file.path.split('/').pop()!, description, type, author: agent.name, taskId: taskId ?? null, stageId, note }, file);
            return `Registered ${r.artifact.id} v1: ${file.path} (${kb(file.size)}, sha256 ${file.sha256})${stageId ? ' as an output of the current stage' : ''}.`;
          }),
      );

      server.registerTool(
        'create_artifact_version',
        {
          description:
            'Register the current content of an artifact\'s file as a new immutable version (previous versions are kept). Defaults to the artifact\'s current path; pass `path` if the file moved. ' +
            'If the content did not change, no version is created. Architect: only your own artifacts, only for the current stage you produce yourself.',
          inputSchema: {
            artifactId: z.string(),
            path: z.string().min(1).max(500).optional(),
            note: z.string().max(1000).optional().describe('What changed in this version'),
            taskId: z.string().optional(),
            name: z.string().min(1).max(200).optional(),
            description: z.string().max(2000).optional(),
          },
        },
        ({ artifactId, path, note, taskId, name, description }) =>
          guard(async () => {
            const a = store.artifacts.get(artifactId);
            if (a.projectId !== pid) throw new Error('artifact belongs to another project');
            const stageId = architectStageId(taskId);
            // The architect versions only what it created itself — the executor's deliverables are reviewed, not edited.
            if (stageId && a.author !== agent.name) throw new Error(`artifact ${artifactId} was created by ${a.author} — the architect may only version its own artifacts; request changes instead`);
            const rel = path ? normalizeProjectRelPath(path) : a.path;
            if (!rel) throw new Error('path must be relative to the working directory, without ".."');
            if (taskId) store.getTask(pid, taskId);
            store.assertArtifactEditable(pid, artifactId);
            const file = await services.ingest(pid, rel);
            const r = store.artifacts.addVersion(artifactId, { author: agent.name, taskId: taskId ?? null, stageId, note, name, description }, file);
            if (!r.unchanged) store.onArtifactVersionCreated(pid, artifactId, r.version.version);
            return r.unchanged
              ? `Unchanged: ${file.path} is identical to ${artifactId} v${r.version.version} — no new version created.`
              : `Created ${artifactId} v${r.version.version}: ${file.path} (${kb(file.size)}, sha256 ${file.sha256}).`;
          }),
      );
    }
  }

  return server;
}
