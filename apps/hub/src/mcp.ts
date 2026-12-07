import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HUMAN, agentBranch, type Agent, type Message, type Task } from '@agent-hub/shared';
import type { Store } from './store.ts';

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

const fmtMsg = (m: Message) => `#${m.id} [${m.createdAt}] ${m.from} → ${m.to ?? 'all'}${m.taskId ? ` (task ${m.taskId})` : ''}:\n${m.body}`;
const fmtTask = (t: Task) =>
  `${t.id} [${t.status}] "${t.title}" → ${t.assignee ?? '-'} (by ${t.createdBy}, rejections: ${t.iterations})` +
  (t.description ? `\n  description: ${t.description}` : '') +
  (t.reviewNotes ? `\n  review notes: ${t.reviewNotes}` : '') +
  (t.summary ? `\n  executor summary: ${t.summary}` : '') +
  (t.deliverables?.length ? `\n  deliverables: ${t.deliverables.join(', ')}` : '');

/** Build an MCP server bound to one authenticated agent. */
export function buildMcpServer(store: Store, agent: Agent): McpServer {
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
                `Your access: ${me.role === 'architect' ? 'read-only (review the files, do not modify them)' : 'read and write'}`,
              ].join('\n')
            : [
                `Project type: development — git repository, your work happens in a worktree and is merged into ${s.project.baseBranch} after approval.`,
                `Repository (on the runner): ${s.project.repoPath || '(being prepared by the runner)'}`,
                `Your git branch: ${agentBranch(agent.name)}`,
              ].join('\n'),
          `Tasks:\n${s.tasks.map(fmtTask).join('\n') || '(none)'}`,
        ].join('\n\n');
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
        },
      },
      ({ title, description, assignee }) =>
        guard(() => {
          const t = store.createTask(pid, agent.name, title, description, assignee);
          return `Created ${t.id} [${t.status}].`;
        }),
    );

    server.registerTool(
      'review_task',
      {
        description:
          project.kind === 'production'
            ? 'Approve or reject a task in "review". Inspect the delivered files (task deliverables) in the working directory first. Approve = the result is accepted (no merge). Reject with concrete, actionable notes.'
            : 'Approve or reject a task in "review". Inspect the executor branch first (git diff base...branch). Reject with concrete, actionable notes.',
        inputSchema: {
          taskId: z.string(),
          decision: z.enum(['approve', 'reject']),
          notes: z.string().min(1),
        },
      },
      ({ taskId, decision, notes }) =>
        guard(() => {
          const t = store.reviewTask(pid, agent.name, taskId, decision, notes);
          return `Task ${t.id} is now ${t.status}.`;
        }),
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
        guard(() => `Task ${store.submitForReview(pid, agent.name, taskId, summary, files ?? []).id} submitted for review.`),
    );
  }

  return server;
}
