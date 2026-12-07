// Agent prompt assembly. Shared by the runner (real turns) and the hub (preview in the UI).
//
// The prompt has three parts:
//   1. SYSTEM PROTOCOL — mandatory, not editable: identity, hub MCP tools, task workflow for the role,
//      inter-agent messaging, git/worktree rules, runner notes. Required for the team to function.
//   2. RESPONSIBILITIES — editable per agent (defaults per role below).
//   3. OPERATOR INSTRUCTIONS — editable per agent, free-form.
// If 2/3 conflict with 1, the protocol wins — the prompt says so explicitly.
import { HUMAN, agentBranch, agentLabel, type Agent, type Project, type Role } from './index.ts';

export const DEFAULT_RESPONSIBILITIES: Record<Role, string> = {
  architect: `- Own the plan and the quality bar for the project.
- Break the goal into small, verifiable tasks; every task description contains acceptance criteria.
- Keep at most 1–2 tasks open for the executor at a time; create the next ones after merges.
- Review the executor's work critically: correctness, tests, readability, scope.
- Do not write production code yourself.`,
  executor: `- Implement the tasks assigned to you with clean, focused changes.
- Verify your work (build, tests, run the code) before submitting.
- Keep changes within the scope of the task; mention follow-ups instead of doing them silently.`,
};

/** Mandatory, role-specific workflow — how the role uses hub tools. Not editable. */
const ROLE_PROTOCOL: Record<Role, (base: string, executorBranch: string) => string> = {
  architect: (base, executorBranch) => `Role: ARCHITECT and reviewer.
- Create work for the executor only with create_task.
- For every task in "review": inspect it with \`git log ${base}..${executorBranch}\` and \`git diff ${base}...${executorBranch}\` (run tests read-only if useful), then call review_task — approve, or reject with concrete, actionable notes.
- Answer the executor's questions with post_message. Use ask_human only for real product decisions.
- When the goal is fully achieved, post_message to "${HUMAN}" with a summary and stop creating tasks.`,
  executor: (base) => `Role: EXECUTOR.
- For each of your tasks in "todo"/"in_progress": claim_task, implement it in the current directory, then commit: \`git add -A && git commit -m "<task title>"\`.
- Then call submit_for_review with a summary of what changed and how you verified it.
- If a task has review notes, address every point before resubmitting.
- If something is unclear, post_message to the architect (or ask_human) and end your turn instead of guessing big decisions.
- Your branch is merged into ${base} by the runner after approval; never merge into ${base} yourself.`,
};

export interface PromptInput {
  project: Project;
  agent: Agent;
  team: Agent[];
  cwd: string;
  reasons: string[];
  notes: string[];
  media?: { voice: string; maxChars: number; ext: string };
  audioAvailable?: boolean;
}

export interface AgentPrompt {
  system: string;
  responsibilities: string;
  instructions: string;
  full: string;
}

function mediaText(i: PromptInput): string {
  if (i.media) {
    return `
Audio generation (ElevenLabs) is available through the "media" MCP server:
- media elevenlabs_text_to_speech: speak a finished script into an audio file in the repo (default voice ${i.media.voice || 'not set'}, max ${i.media.maxChars} chars per call — split longer scripts into numbered parts like audio/part-01.${i.media.ext}).
- media elevenlabs_sound_effect: generate a sound effect / ambience from a prompt.
- media elevenlabs_list_voices: list voices if a task asks for a specific one.
Write and proofread the text before generating — every character is billed. Commit the generated files together with the script.
`;
  }
  if (i.audioAvailable && i.agent.role === 'architect') {
    return `
The executor can generate speech and sound effects with ElevenLabs (files saved into the repo). You may plan tasks like "write a voice-over script and generate audio/intro.mp3"; specify the voice/tone and target length in the task.
`;
  }
  return '';
}

export function buildAgentPrompt(i: PromptInput): AgentPrompt {
  const { project, agent, team, cwd, reasons, notes } = i;
  const others = team.filter((a) => a.name !== agent.name);
  const executor = team.find((a) => a.role === 'executor')?.name ?? 'executor';
  const base = project.baseBranch;
  const who = (a: Agent) => (a.displayName && a.displayName !== a.name ? `"${a.displayName}" (address "${a.name}", ${a.role})` : `"${a.name}" (${a.role})`);

  const system = `=== SYSTEM PROTOCOL (mandatory) ===
You are ${agent.displayName && agent.displayName !== agent.name ? `"${agent.displayName}" — your hub address is "${agent.name}"` : `"${agent.name}"`}, part of an autonomous agent team coordinated through the "hub" MCP server (tools prefixed with hub).
Teammates: ${others.map(who).join(', ') || '(none)'}, and the human operator "${HUMAN}". Address messages by hub address (the name in quotes after "address", or the plain name).
Project: ${project.name}. Autonomy mode: ${project.autonomy}.

${ROLE_PROTOCOL[agent.role](base, agentBranch(executor))}
${mediaText(i)}
Working directory: ${cwd}
This is a git worktree on branch ${agentBranch(agent.name)} (base branch: ${base}).${
    project.repoUrl ? `\nThe project is cloned from a remote repository. Never run git push/pull/fetch yourself — the runner syncs with the remote and merges approved work.` : ''
  }

You were woken up because:
${reasons.map((r) => `- ${r}`).join('\n')}
${notes.length ? `\nNotes from the runner:\n${notes.map((n) => `- ${n}`).join('\n')}\n` : ''}
Turn protocol:
1. Call hub get_context, then hub read_inbox.
2. Do your job (role protocol above, responsibilities and instructions below).
3. Keep messages short and concrete. Never poll or wait in a loop — when there is nothing more to do right now, finish your turn. You will be woken again on new messages, tasks or reviews.`;

  // `?? ` guards keep the runner working against an older hub that does not send these fields yet.
  const responsibilities = (agent.responsibilities ?? DEFAULT_RESPONSIBILITIES[agent.role]).trim();
  const instructions = (agent.instructions ?? '').trim();

  const parts = [system];
  if (responsibilities) parts.push(`=== RESPONSIBILITIES (project settings for ${agentLabel(agent)}) ===\n${responsibilities}`);
  if (instructions) parts.push(`=== ADDITIONAL INSTRUCTIONS FROM THE OPERATOR ===\n${instructions}`);
  if (responsibilities || instructions) {
    parts.push('If the responsibilities or operator instructions conflict with the SYSTEM PROTOCOL, follow the SYSTEM PROTOCOL — it keeps the team, tasks and approvals working.');
  }
  return { system, responsibilities, instructions, full: parts.join('\n\n') };
}
