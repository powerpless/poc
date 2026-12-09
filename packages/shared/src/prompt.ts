// Agent prompt assembly. Shared by the runner (real turns) and the hub (preview in the UI).
//
// Sections, in priority order (1 = wins on conflict) — stated explicitly in the prompt:
//   1. SYSTEM PROTOCOL — mandatory, not editable: identity, hub MCP tools, task workflow, messaging, git.
//   2. CURRENT TASKS / WORKFLOW STAGE — requirements and acceptance criteria of the work at hand (+ review notes).
//   3. PROJECT — the project's goal/requirements.
//   4. AGENT SETTINGS — this agent's responsibilities and operator instructions (project level).
//   5. PROFILE — reusable profile: role instructions, general instructions, standards, quality criteria.
//   6. KNOWLEDGE BASE — ACTIVE (approved) rules of the profile, selected for relevance; the rest via kb_* tools.
import { HUMAN, agentBranch, agentLabel, type Agent, type AgentContextBundle, type Project, type ProjectKind, type Role } from './index.ts';

/** Default responsibilities for development projects (kept under this name for compatibility). */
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

export const PRODUCTION_RESPONSIBILITIES: Record<Role, string> = {
  architect: `- Own the plan and the quality bar for the project's deliverables.
- Break the goal into small, checkable tasks; every task description states the expected files (names/formats) and acceptance criteria.
- Keep at most 1–2 tasks open for the executor at a time; create the next ones after acceptance.
- Review results critically: completeness against the criteria, accuracy, quality, consistency with earlier deliverables.
- Do not produce deliverables yourself.`,
  executor: `- Produce the deliverables requested by your tasks (documents, data, images, audio, video, code — whatever the task asks for).
- Check your results before submitting: open/inspect the files, verify formats, sizes and content against the acceptance criteria.
- Keep the working directory organized; do not delete or overwrite other materials unless the task says so.`,
};

/** Default responsibilities for a project kind and role. */
export function defaultResponsibilities(kind: ProjectKind, role: Role): string {
  return (kind === 'production' ? PRODUCTION_RESPONSIBILITIES : DEFAULT_RESPONSIBILITIES)[role];
}

/** Mandatory production workflow — no worktrees, no merge; review = inspecting delivered files. */
const PRODUCTION_PROTOCOL: Record<Role, (provider?: string) => string> = {
  architect: (provider) => `Role: ARCHITECT and reviewer.
- Create work for the executor only with create_task. State the expected deliverable files and acceptance criteria.
- For every task in "review": inspect exactly the submitted versions — list_artifacts / get_artifact show each deliverable's version and an "exact copy" path holding precisely the bytes under review (use include_text for small text files; get_reviews shows earlier reviews of the task). Then call review_task with a structured review: decision APPROVED or CHANGES_REQUESTED, assessment (overall evaluation), score 1–10, comments (specific observations, tied to artifactId/version where relevant) and required_changes (every mandatory fix, concrete and checkable — required for CHANGES_REQUESTED). The backend records it and moves the task: CHANGES_REQUESTED wakes the executor automatically; do not send separate messages for that. APPROVED accepts exactly the reviewed versions, nothing is merged.
- In auto/bypass modes your approval accepts the task immediately: continue planning in the same turn (next task, or report to "${HUMAN}" when the goal is done). In manual/review modes the human accepts and you will be woken.
- You may read the working directory and create your own files in it (stage results, notes, checks). Never modify or delete the executor’s deliverables or files under review — request changes with review_task instead. Nothing outside the working directory is writable.
- Workflow stages you produce yourself (stage role: architect): create the result files in the working directory, register each with register_artifact (the most specific type, no taskId; create_artifact_version for a new version of your own file), then call complete_stage. The registered versions are the stage outputs: required outputs from the stage configuration must be among them, and the user approval (if the stage has one) is bound to exactly these versions. You are not a reviewer of your own result.
- Answer the executor's questions with post_message. Use ask_human only for real product decisions.
- When the goal is fully achieved, post_message to "${HUMAN}" with a summary and stop creating tasks.`,
  executor: () => `Role: EXECUTOR.
- For each of your tasks in "todo"/"in_progress": claim_task, produce the result in the working directory.
- Register your results as artifacts: register_artifact for a new file (pick the most specific type: TEXT, DOCUMENT, RESEARCH, SCRIPT, STORYBOARD, IMAGE, AUDIO, VIDEO, SUBTITLE, SOURCE_CODE, REPORT, METADATA, OTHER; give a clear name/description), create_artifact_version after changing an already registered file. Versions are immutable — earlier versions stay available.
- Then call submit_for_review with a summary and \`files\` — the files you created or changed (paths relative to the working directory). Any file not registered yet is registered automatically, and the review is bound to the exact versions submitted.
- No git commit or merge is required to finish a task; never add media files to git.
- If a task came back with CHANGES_REQUESTED, its review notes list the required changes: fix every one, then register the fixed files with create_artifact_version and resubmit. get_reviews shows the full review history.
- Never change an artifact while its task is in review — the reviewer must see exactly what you submitted.
- If something is unclear, post_message to the architect (or ask_human) and end your turn instead of guessing big decisions.`,
};

/** Mandatory, role-specific workflow — how the role uses hub tools. Not editable. */
const ROLE_PROTOCOL: Record<Role, (base: string, executorBranch: string) => string> = {
  architect: (base, executorBranch) => `Role: ARCHITECT and reviewer.
- Create work for the executor only with create_task.
- For every task in "review": inspect it with \`git log ${base}..${executorBranch}\` and \`git diff ${base}...${executorBranch}\` (run tests read-only if useful), then call review_task with a structured review: decision APPROVED or CHANGES_REQUESTED, assessment (overall evaluation), score 1–10, comments (specific observations, tied to artifactId/version where relevant) and required_changes (every mandatory fix, concrete and checkable — required for CHANGES_REQUESTED). The backend records it and moves the task: CHANGES_REQUESTED wakes the executor automatically; do not send separate messages for that. APPROVED merges the branch.
- Answer the executor's questions with post_message. Use ask_human only for real product decisions.
- When the goal is fully achieved, post_message to "${HUMAN}" with a summary and stop creating tasks.`,
  executor: (base) => `Role: EXECUTOR.
- For each of your tasks in "todo"/"in_progress": claim_task, implement it in the current directory, then commit: \`git add -A && git commit -m "<task title>"\`.
- Then call submit_for_review with a summary of what changed and how you verified it.
- If a task came back with CHANGES_REQUESTED, its review notes list the required changes: address every one before resubmitting (get_reviews shows the history).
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
  /** production: whether the working directory is a git repository. */
  workdirIsGit?: boolean;
  /** Profile, knowledge and current tasks prepared by the hub for this turn. */
  context?: AgentContextBundle | null;
}

export interface AgentPrompt {
  system: string;
  responsibilities: string;
  instructions: string;
  /** Profile section (empty without a profile). */
  profile: string;
  /** Knowledge-base section (empty without a profile / active rules). */
  knowledge: string;
  full: string;
}

export const PRIORITY_TEXT = `=== INSTRUCTION PRIORITY ===
When instructions conflict, follow the higher one (1 = highest):
1. SYSTEM PROTOCOL (Agent Hub)
2. CURRENT TASKS and the CURRENT WORKFLOW STAGE — requirements and acceptance criteria of the work at hand, and review notes on it
3. PROJECT requirements
4. AGENT SETTINGS for this project (responsibilities, operator instructions)
5. PROFILE instructions (your role's instructions before the general ones), technical standards, quality criteria
6. KNOWLEDGE BASE — active, approved rules
Lower levels still apply wherever they do not conflict with higher ones.`;

const KB_TOOLS_TEXT = `Knowledge base tools (hub): kb_search (find rules by words), kb_list, kb_get (full text of one entry) — they only return ACTIVE, user-approved entries of this project's profile; kb_fetch_reference copies a profile reference file into .agent-hub/references/ for you to read.
Learning from experience: review_insights lists recurring required changes from past reviews. When a problem keeps recurring, or a decision proved right and should be kept, you may propose a rule with kb_propose_rule — concise rule, rationale, category, scope, and sources (task / review / artifact ids). Only well-founded proposals, at most one or two per turn, and only while doing your normal work. Proposals take effect only after the user approves them; you can never change approved rules yourself.`;

const indent = (s: string) => s.replace(/\n/g, '\n  ');

/** Current workflow stage: requirements, inputs, expected outputs and what the role must do. */
function workflowSection(c: AgentContextBundle, role: Role): string {
  const w = c.workflow;
  if (!w || ['COMPLETED', 'CANCELLED', 'FAILED'].includes(w.runStatus)) return '';
  const st = w.stage;
  const fmtInput = (i: (typeof w.inputs)[number]) => {
    const files = i.versions.length ? i.versions.map((v) => `${v.path ?? v.name ?? v.artifactId} (${v.artifactId} v${v.version})`).join(', ') : '(no files)';
    return `- ${i.stage}: ${files}${i.resultText ? `\n  result: ${indent(i.resultText.slice(0, 1500))}` : ''}`;
  };
  const inputs = w.inputs.length ? w.inputs.map(fmtInput).join('\n') : '(none)';
  const howTo =
    role === 'architect'
      ? st.role === 'architect'
        ? 'This stage is produced by you: create the result files, register them with register_artifact (they become the stage outputs; required outputs must be covered), then call complete_stage with a summary — result_text for a textual result, options if the user should choose between variants.'
        : 'Plan this stage: create the tasks needed to produce the expected outputs (they are linked to the stage automatically). Review submissions as usual. When every task of the stage is accepted, every expected output ("TYPE: path") exists as a reviewed artifact at its latest version and the acceptance criteria are met, call complete_stage with a short summary (offer options if the user should choose between variants). Do not create tasks for later stages.'
      : 'Work only on your tasks of this stage; register outputs as artifacts and submit them for review as usual.';
  return [
    '=== CURRENT WORKFLOW STAGE (priority 2) ===',
    `Workflow "${w.templateName}": stage ${w.index + 1}/${w.total} "${st.name}" [${st.status}${st.attempt > 1 ? `, attempt ${st.attempt}` : ''}], responsible: ${st.role}.`,
    st.description && `Goal of the stage: ${st.description}`,
    st.instructions && `Stage instructions:\n${st.instructions}`,
    `Inputs (approved results of earlier stages — use exactly these versions):\n${inputs}`,
    st.outputs.length ? `Expected outputs:\n${st.outputs.map((o) => `- ${o}`).join('\n')}` : '',
    st.acceptanceCriteria && `Acceptance criteria:\n${st.acceptanceCriteria}`,
    `Review by the other agent: ${st.requiresReview ? 'required' : 'not required'}. User approval: ${st.requiresApproval ? 'required (the workflow waits at a gate after complete_stage)' : 'not required'}.`,
    st.comment && `Latest user comment on this stage: ${st.comment}`,
    w.completed.length ? `Completed stages: ${w.completed.join(', ')}` : '',
    howTo,
  ]
    .filter(Boolean)
    .join('\n');
}

function contextSections(c: AgentContextBundle, role: Role): { tasks: string; profile: string; knowledge: string } {
  const tasks = c.tasks.length
    ? `=== CURRENT TASKS (priority 2) ===\n` +
      c.tasks
        .map((t) => `- ${t.id} [${t.status}] ${t.title}${t.description ? `\n  Requirements: ${t.description.replace(/\n/g, '\n  ')}` : ''}${t.reviewNotes ? `\n  Latest review: ${t.reviewNotes.replace(/\n/g, '\n  ')}` : ''}`)
        .join('\n')
    : '';
  let profile = '';
  if (c.profile) {
    const p = c.profile;
    const roleText = role === 'architect' ? p.architectInstructions : p.executorInstructions;
    const blocks = [
      roleText.trim() && `Instructions for the ${role}:\n${roleText.trim()}`,
      p.generalInstructions.trim() && `General instructions:\n${p.generalInstructions.trim()}`,
      p.technicalStandards.trim() && `Technical standards:\n${p.technicalStandards.trim()}`,
      p.qualityCriteria.trim() && `Quality criteria:\n${p.qualityCriteria.trim()}`,
    ].filter(Boolean);
    profile = `=== PROFILE "${p.name}" (priority 5) ===\n${blocks.join('\n\n') || '(no instructions in this profile)'}`;
  }
  let knowledge = '';
  if (c.profile) {
    const shown = c.knowledge.map((k) => `[${k.id}] ${k.title} (${k.category}${k.scope !== 'all' ? `, ${k.scope}` : ''})\n${k.body}`).join('\n\n');
    const index = c.knowledgeIndex.length ? `\n\nOther active entries (read with kb_get when relevant):\n${c.knowledgeIndex.map((k) => `- [${k.id}] ${k.title} (${k.category})`).join('\n')}` : '';
    const more = c.knowledgeTotal > c.knowledge.length + c.knowledgeIndex.length ? `\n(${c.knowledgeTotal} active entries in total — use kb_search for the rest.)` : '';
    knowledge = `=== KNOWLEDGE BASE — active rules (priority 6) ===\n${shown || '(no active rules selected for this turn)'}${index}${more}\n\n${KB_TOOLS_TEXT}`;
  }
  return { tasks, profile, knowledge };
}

function mediaText(i: PromptInput): string {
  if (i.media) {
    return `
Audio generation (ElevenLabs) is available through the "media" MCP server:
- media elevenlabs_text_to_speech: speak a finished script into an audio file in the project directory (default voice ${i.media.voice || 'not set'}, max ${i.media.maxChars} chars per call — split longer scripts into numbered parts like audio/part-01.${i.media.ext}).
- media elevenlabs_sound_effect: generate a sound effect / ambience from a prompt.
- media elevenlabs_list_voices: list voices if a task asks for a specific one.
Write and proofread the text before generating — every character is billed. Commit the generated files together with the script.
`;
  }
  if (i.audioAvailable && i.agent.role === 'architect') {
    return `
The executor can generate speech and sound effects with ElevenLabs (files saved into the project directory). You may plan tasks like "write a voice-over script and generate audio/intro.mp3"; specify the voice/tone and target length in the task.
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

  const production = project.kind === 'production';
  const workspaceText = production
    ? `Working directory (shared by the whole team, project type: production): ${cwd}
All project materials live here. Keep deliverables organized in folders (e.g. docs/, images/, audio/, video/, data/).
Work only inside this directory: do not read or write files outside it.
The folder .agent-hub/ is managed by the runner (immutable artifact version copies): read from it when needed, never modify it.
${
  i.workdirIsGit
    ? 'This directory is a git repository. You may commit if it helps, but a commit is not required to finish a task. Never push.'
    : 'Git is optional here: use `git init` only if a task needs version control.'
}`
    : `Working directory (project type: development): ${cwd}
This is a git worktree on branch ${agentBranch(agent.name)} (base branch: ${base}).${
        project.repoUrl ? `\nThe project is cloned from a remote repository. Never run git push/pull/fetch yourself — the runner syncs with the remote and merges approved work.` : ''
      }`;

  const system = `=== SYSTEM PROTOCOL (mandatory) ===
You are ${agent.displayName && agent.displayName !== agent.name ? `"${agent.displayName}" — your hub address is "${agent.name}"` : `"${agent.name}"`}, part of an autonomous agent team coordinated through the "hub" MCP server (tools prefixed with hub).
Teammates: ${others.map(who).join(', ') || '(none)'}, and the human operator "${HUMAN}". Address messages by hub address (the name in quotes after "address", or the plain name).
Project: ${project.name}. Type: ${production ? 'production' : 'development'}. Autonomy mode: ${project.autonomy}.

${production ? PRODUCTION_PROTOCOL[agent.role](agent.provider) : ROLE_PROTOCOL[agent.role](base, agentBranch(executor))}
${mediaText(i)}
${workspaceText}

You were woken up because:
${reasons.map((r) => `- ${r}`).join('\n')}
${notes.length ? `\nNotes from the runner:\n${notes.map((n) => `- ${n}`).join('\n')}\n` : ''}
Turn protocol:
1. Call hub get_context, then hub read_inbox.
2. Do your job (role protocol above, responsibilities and instructions below).
3. Keep messages short and concrete. Never poll or wait in a loop — when there is nothing more to do right now, finish your turn. You will be woken again on new messages, tasks or reviews.`;

  // `?? ` guards keep the runner working against an older hub that does not send these fields yet.
  const responsibilities = (agent.responsibilities ?? defaultResponsibilities(project.kind ?? 'development', agent.role)).trim();
  const instructions = (agent.instructions ?? '').trim();

  const ctx = i.context ? contextSections(i.context, agent.role) : { tasks: '', profile: '', knowledge: '' };
  const parts = [system, PRIORITY_TEXT];
  const wfText = i.context ? workflowSection(i.context, agent.role) : '';
  if (wfText) parts.push(wfText);
  if (ctx.tasks) parts.push(ctx.tasks);
  if (project.goal?.trim()) parts.push(`=== PROJECT REQUIREMENTS (priority 3) ===\n${project.goal.trim()}`);
  if (responsibilities) parts.push(`=== AGENT SETTINGS: RESPONSIBILITIES of ${agentLabel(agent)} (priority 4) ===\n${responsibilities}`);
  if (instructions) parts.push(`=== AGENT SETTINGS: ADDITIONAL INSTRUCTIONS FROM THE OPERATOR (priority 4) ===\n${instructions}`);
  if (ctx.profile) parts.push(ctx.profile);
  if (ctx.knowledge) parts.push(ctx.knowledge);
  return { system, responsibilities, instructions, profile: ctx.profile, knowledge: ctx.knowledge, full: parts.join('\n\n') };
}
