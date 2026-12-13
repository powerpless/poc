import type { AgentContextBundle, AgentWithToken, Autonomy, Project, ProjectKind, ProviderSettings, Role } from '@agent-hub/shared';
import { claudeConnection, codexConnection } from './providers.ts';
import { buildAgentPrompt } from '@agent-hub/shared/prompt';
import { usageCollector, type UsageCollector } from './usage.ts';

export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Inherited env vars to drop (e.g. API keys when using a subscription). */
  unset: string[];
  stdin: string;
  /** Turns one line of stdout into a short human-readable log line (or null to skip). */
  summarize: (line: string) => string | null;
  /** Collects the token usage the CLI reports in its JSON events. */
  usage?: UsageCollector;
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
  /** Local media MCP server (ElevenLabs) for this turn; only given to the executor. */
  media?: { url: string; token: string; voice: string; maxChars: number; ext: string };
  /** Audio generation is configured for the project (lets the architect plan audio tasks). */
  audioAvailable?: boolean;
  /** Profile, relevant knowledge and current tasks prepared by the hub for this turn. */
  context?: AgentContextBundle | null;
  /** production: whether the shared working directory is a git repository. */
  workdirIsGit?: boolean;
}

const TOKEN_ENV = 'AGENT_HUB_TOKEN';
const MEDIA_TOKEN_ENV = 'AGENT_HUB_MEDIA_TOKEN';
/** TTS of a long script can take a while. */
const MEDIA_TOOL_TIMEOUT_SEC = 300;
/** Hub tools that register artifacts wait for the runner to hash and upload files. */
const HUB_TOOL_TIMEOUT_SEC = 900;

/** The prompt is rebuilt from the agent's current DB settings on every turn (see packages/shared/src/prompt.ts). */
export function buildInvocation(i: InvocationInput): Invocation {
  const prompt = buildAgentPrompt(i).full;
  return i.agent.provider === 'codex' ? codex(i, prompt) : claude(i, prompt);
}

// ------------------------------------------------------------------- codex

function codex(i: InvocationInput, prompt: string): Invocation {
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', i.cwd];
  args.push('-c', `mcp_servers.hub.url=${JSON.stringify(i.mcpUrl)}`);
  args.push('-c', `mcp_servers.hub.bearer_token_env_var=${JSON.stringify(TOKEN_ENV)}`);
  // `codex exec` cannot prompt, so hub tools must be pre-approved or every call fails.
  args.push('-c', 'mcp_servers.hub.default_tools_approval_mode="approve"');
  // Artifact registration streams files to the hub through the runner; large media can take minutes.
  args.push('-c', `mcp_servers.hub.tool_timeout_sec=${HUB_TOOL_TIMEOUT_SEC}`);
  const env: Record<string, string> = { [TOKEN_ENV]: i.agent.token };
  if (i.media) {
    args.push('-c', `mcp_servers.media.url=${JSON.stringify(i.media.url)}`);
    args.push('-c', `mcp_servers.media.bearer_token_env_var=${JSON.stringify(MEDIA_TOKEN_ENV)}`);
    args.push('-c', 'mcp_servers.media.default_tools_approval_mode="approve"');
    args.push('-c', `mcp_servers.media.tool_timeout_sec=${MEDIA_TOOL_TIMEOUT_SEC}`);
    env[MEDIA_TOKEN_ENV] = i.media.token;
  }
  args.push(...codexSandbox(i.project.autonomy, i.agent.role, i.repoGitDir, i.project.kind));
  const conn = codexConnection(i.settings, i.agent.model);
  args.push(...conn.args);
  args.push('-'); // prompt from stdin
  return { command: 'codex', args, env: { ...conn.env, ...env }, unset: conn.unset, stdin: prompt, summarize: summarizeCodex, usage: usageCollector('codex') };
}

/**
 * Codex sandbox per role. Writes are confined to the working directory (-C).
 * development: the architect is read-only (it reviews the executor's branches in the main repo); worktree
 *   metadata lives in the main repo's .git, so the executor also needs it writable to commit.
 * production: the shared directory is the only writable root for both roles (gitDir is empty) — the architect
 *   reads materials and may create working files there; nothing outside it is writable.
 *
 * approval_policy="never": `codex exec` has nobody to answer approval prompts. With the CLI's default policy a
 * command the sandbox does not allow turns into an escalation request that fails ("approval request failed").
 * With "never" no escalation is requested: commands run inside the sandbox, a denied one returns its error to
 * the model. The sandbox itself is not widened.
 */
export function codexSandbox(autonomy: Autonomy, role: Role, gitDir: string, kind: ProjectKind = 'development'): string[] {
  if (autonomy === 'bypass') return ['--dangerously-bypass-approvals-and-sandbox'];
  const never = ['-c', 'approval_policy="never"'];
  if (role === 'architect') return [...never, '-s', kind === 'production' ? 'workspace-write' : 'read-only'];
  return [...never, ...(gitDir ? ['-s', 'workspace-write', '--add-dir', gitDir] : ['-s', 'workspace-write'])];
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
  const servers: Record<string, unknown> = {
    hub: { type: 'http', url: i.mcpUrl, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } },
  };
  const env: Record<string, string> = { [TOKEN_ENV]: i.agent.token, MCP_TOOL_TIMEOUT: String(HUB_TOOL_TIMEOUT_SEC * 1000) };
  if (i.media) {
    servers.media = { type: 'http', url: i.media.url, headers: { Authorization: `Bearer \${${MEDIA_TOKEN_ENV}}` } };
    env[MEDIA_TOKEN_ENV] = i.media.token;
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--mcp-config', JSON.stringify({ mcpServers: servers }), '--strict-mcp-config'];
  args.push(...claudePermissions(i.project.autonomy, i.agent.role, i.media ? ['mcp__hub', 'mcp__media'] : ['mcp__hub'], i.project.kind === 'production'));
  const conn = claudeConnection(i.settings, i.agent.model);
  args.push(...conn.args);
  return { command: 'claude', args, env: { ...conn.env, ...env }, unset: conn.unset, stdin: prompt, summarize: summarizeClaude, usage: usageCollector('claude') };
}

/** Claude Code edits are limited to the working directory; the architect gets read tools (production: plus edits inside the cwd). */
function claudePermissions(autonomy: Autonomy, role: Role, mcp: string[], production = false): string[] {
  if (autonomy === 'bypass') return ['--dangerously-skip-permissions'];
  const readOnly = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)'];
  if (role === 'architect') {
    // Only pre-approved tools run; anything else is denied without prompting.
    // production: the architect may create / edit files inside the project's working directory (the cwd) for the
    // workflow stages it produces itself — path-scoped rules, nothing outside the cwd; no shell commands.
    const ownFiles = production ? ['Edit(./**)', 'Write(./**)'] : [];
    return ['--permission-mode', 'dontAsk', '--allowedTools', ...mcp, ...readOnly, ...ownFiles];
  }
  // production: git is optional, so the executor may also initialise a repository when a task needs it.
  const git = ['Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git merge:*)', ...(production ? ['Bash(git init:*)'] : [])];
  if (autonomy === 'manual') return ['--permission-mode', 'acceptEdits', '--allowedTools', ...mcp, ...readOnly, ...git];
  if (autonomy === 'review') return ['--permission-mode', 'acceptEdits', '--allowedTools', ...mcp, ...readOnly, ...git];
  // auto: classifier-backed auto mode decides per action.
  return ['--permission-mode', 'auto', '--allowedTools', ...mcp, ...git];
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
  if (e.type === 'result') {
    const err = e.is_error ? [typeof e.result === 'string' ? e.result : '', ...(Array.isArray(e.errors) ? e.errors.map(String) : [])].filter(Boolean).join(' ') : '';
    return `— ${e.subtype ?? 'done'}${e.is_error ? ' (error)' : ''}, ${e.num_turns ?? '?'} turns${err ? `\n❌ ${short(err, 1000)}` : ''}`;
  }
  if (e.type === 'rate_limit_event' && e.rate_limit_info?.status && e.rate_limit_info.status !== 'allowed') {
    const at = Number(e.rate_limit_info.resetsAt);
    return `⚠ лимит Claude: ${e.rate_limit_info.status}${at ? `, сброс ${new Date(at > 1e12 ? at : at * 1000).toLocaleString()}` : ''}`;
  }
  if (e.type === 'system' && e.subtype === 'init') {
    const hub = (e.mcp_servers ?? []).find((s: any) => s.name === 'hub');
    return `• session started (hub MCP: ${hub?.status ?? 'missing'})`;
  }
  return null;
}

const short = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + '…' : s);
