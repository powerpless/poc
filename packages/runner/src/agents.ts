import type { AgentWithToken, Autonomy, Project, ProviderSettings, Role } from '@agent-hub/shared';
import { claudeConnection, codexConnection } from './providers.ts';
import { agentBranch } from '@agent-hub/shared';

export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Inherited env vars to drop (e.g. API keys when using a subscription). */
  unset: string[];
  stdin: string;
  /** Turns one line of stdout into a short human-readable log line (or null to skip). */
  summarize: (line: string) => string | null;
}

export interface InvocationInput {
  project: Project;
  agent: AgentWithToken;
  team: AgentWithToken[];
  cwd: string;
  repoGitDir: string;
  mcpUrl: string;
  reasons: string[];
  notes: string[];
  settings: ProviderSettings;
}

const TOKEN_ENV = 'AGENT_HUB_TOKEN';

export function buildInvocation(i: InvocationInput): Invocation {
  const prompt = buildPrompt(i);
  return i.agent.provider === 'codex' ? codex(i, prompt) : claude(i, prompt);
}

// ------------------------------------------------------------------ prompts

function buildPrompt({ project, agent, team, cwd, reasons, notes }: InvocationInput): string {
  const others = team.filter((a) => a.name !== agent.name);
  const executor = team.find((a) => a.role === 'executor')?.name ?? 'executor';
  const base = project.baseBranch;
  const roleText: Record<Role, string> = {
    architect: `You are the ARCHITECT and reviewer. You own the plan and the quality bar; you do NOT write production code yourself.
- Planning: break the goal into small, verifiable tasks. Keep at most 1–2 tasks open for the executor at a time; create the next ones after merges. Each task description must contain acceptance criteria.
- Reviewing: for every task in "review", inspect the work with \`git log ${base}..${agentBranch(executor)}\` and \`git diff ${base}...${agentBranch(executor)}\` (run tests read-only if useful). Then call review_task: approve, or reject with concrete, actionable notes.
- Answer the executor's questions via post_message. Ask the human (ask_human) only for real product decisions.
- When the goal is fully achieved, post_message to "human" with a summary and stop creating tasks.`,
    executor: `You are the EXECUTOR. You implement tasks assigned to you.
- For each of your tasks in "todo"/"in_progress": claim_task, implement it in the current directory, verify it (build/tests), then commit: \`git add -A && git commit -m "<task title>"\`.
- Then call submit_for_review with a summary of what changed and how you verified it.
- If review notes are present on a task, address every point before resubmitting.
- If something is unclear, post_message to the architect (or ask_human) and end your turn instead of guessing big decisions.`,
  };

  return `You are "${agent.name}", part of an autonomous agent team coordinated through the "hub" MCP server (tools prefixed with hub).
Teammates: ${others.map((a) => `"${a.name}" (${a.role})`).join(', ')}, and the human operator "human".
Project: ${project.name}. Autonomy mode: ${project.autonomy}.

${roleText[agent.role]}

Working directory: ${cwd}
This is a git worktree on branch ${agentBranch(agent.name)} (base branch: ${base}).${
    project.repoUrl ? `\nThe project is cloned from a remote repository. Never run git push/pull/fetch yourself — the runner syncs with the remote and merges approved work.` : ''
  }

You were woken up because:
${reasons.map((r) => `- ${r}`).join('\n')}
${notes.length ? `\nNotes from the runner:\n${notes.map((n) => `- ${n}`).join('\n')}\n` : ''}
Protocol:
1. Call hub get_context, then hub read_inbox.
2. Do your job (see role above).
3. Keep messages short and concrete. Never poll or wait in a loop — when there is nothing more to do right now, finish your turn. You will be woken again on new messages, tasks or reviews.`;
}

// ------------------------------------------------------------------- codex

function codex(i: InvocationInput, prompt: string): Invocation {
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', i.cwd];
  args.push('-c', `mcp_servers.hub.url=${JSON.stringify(i.mcpUrl)}`);
  args.push('-c', `mcp_servers.hub.bearer_token_env_var=${JSON.stringify(TOKEN_ENV)}`);
  // `codex exec` cannot prompt, so hub tools must be pre-approved or every call fails.
  args.push('-c', 'mcp_servers.hub.default_tools_approval_mode="approve"');
  args.push(...codexSandbox(i.project.autonomy, i.agent.role, i.repoGitDir));
  const conn = codexConnection(i.settings, i.agent.model);
  args.push(...conn.args);
  args.push('-'); // prompt from stdin
  return { command: 'codex', args, env: { ...conn.env, [TOKEN_ENV]: i.agent.token }, unset: conn.unset, stdin: prompt, summarize: summarizeCodex };
}

function codexSandbox(autonomy: Autonomy, role: Role, gitDir: string): string[] {
  if (autonomy === 'bypass') return ['--dangerously-bypass-approvals-and-sandbox'];
  // Worktree metadata lives in the main repo's .git, so writers need it to commit.
  if (role === 'architect') return ['-s', 'read-only'];
  return ['-s', 'workspace-write', '--add-dir', gitDir];
}

function summarizeCodex(line: string): string | null {
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return line.trim() || null;
  }
  const it = e.item;
  if (e.type === 'item.completed' && it) {
    switch (it.type) {
      case 'agent_message':
        return `💬 ${it.text}`;
      case 'reasoning':
        return null;
      case 'command_execution':
        return `$ ${it.command} → exit ${it.exit_code ?? '?'}`;
      case 'mcp_tool_call':
        return `🔧 ${it.server}.${it.tool}${it.status === 'failed' ? ' (failed)' : ''}`;
      case 'file_change':
        return `📝 ${(it.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join(', ')}`;
      default:
        return `• ${it.type}`;
    }
  }
  if (e.type === 'turn.completed' && e.usage) return `— turn done (in ${e.usage.input_tokens ?? '?'} / out ${e.usage.output_tokens ?? '?'} tokens)`;
  if (e.type === 'error' || e.type === 'turn.failed') return `❌ ${e.message ?? e.error?.message ?? JSON.stringify(e)}`;
  return null;
}

// ------------------------------------------------------------------ claude

function claude(i: InvocationInput, prompt: string): Invocation {
  const mcpConfig = {
    mcpServers: {
      hub: { type: 'http', url: i.mcpUrl, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } },
    },
  };
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--mcp-config', JSON.stringify(mcpConfig), '--strict-mcp-config'];
  args.push(...claudePermissions(i.project.autonomy, i.agent.role));
  const conn = claudeConnection(i.settings, i.agent.model);
  args.push(...conn.args);
  return { command: 'claude', args, env: { ...conn.env, [TOKEN_ENV]: i.agent.token }, unset: conn.unset, stdin: prompt, summarize: summarizeClaude };
}

function claudePermissions(autonomy: Autonomy, role: Role): string[] {
  if (autonomy === 'bypass') return ['--dangerously-skip-permissions'];
  const readOnly = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)'];
  if (role === 'architect') {
    // Only pre-approved tools run; anything else is denied without prompting.
    return ['--permission-mode', 'dontAsk', '--allowedTools', 'mcp__hub', ...readOnly];
  }
  const git = ['Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git merge:*)'];
  if (autonomy === 'manual') return ['--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__hub', ...readOnly, ...git];
  if (autonomy === 'review') return ['--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__hub', ...readOnly, ...git];
  // auto: classifier-backed auto mode decides per action.
  return ['--permission-mode', 'auto', '--allowedTools', 'mcp__hub', ...git];
}

function summarizeClaude(line: string): string | null {
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return line.trim() || null;
  }
  if (e.type === 'assistant') {
    const parts: string[] = [];
    for (const c of e.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) parts.push(`💬 ${c.text.trim()}`);
      if (c.type === 'tool_use') parts.push(`🔧 ${c.name} ${short(JSON.stringify(c.input))}`);
    }
    return parts.join('\n') || null;
  }
  if (e.type === 'result') return `— ${e.subtype ?? 'done'}${e.is_error ? ' (error)' : ''}, ${e.num_turns ?? '?'} turns`;
  if (e.type === 'system' && e.subtype === 'init') {
    const hub = (e.mcp_servers ?? []).find((s: any) => s.name === 'hub');
    return `• session started (hub MCP: ${hub?.status ?? 'missing'})`;
  }
  return null;
}

const short = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + '…' : s);
