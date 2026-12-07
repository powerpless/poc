// Shared protocol between hub, runner and web UI.

export type Autonomy = 'manual' | 'review' | 'auto' | 'bypass';
export const AUTONOMY_LEVELS: Autonomy[] = ['manual', 'review', 'auto', 'bypass'];

export type Provider = 'codex' | 'claude';
export type Role = 'architect' | 'executor';
export type ProjectStatus = 'running' | 'paused';

export interface Project {
  id: string;
  name: string;
  goal: string;
  /** Absolute path on the runner machine. Empty = runner creates a fresh repo. */
  repoPath: string;
  baseBranch: string;
  autonomy: Autonomy;
  status: ProjectStatus;
  /** Hard cap on agent runs before the project auto-pauses. */
  maxRuns: number;
  runCount: number;
  /** Review rejections per task before escalating to a human. */
  maxIterations: number;
  createdAt: string;
}

export interface Agent {
  id: string;
  projectId: string;
  name: string; // 'gpt' | 'claude' — address used in messages
  provider: Provider;
  role: Role;
  model: string | null;
  state: 'idle' | 'queued' | 'running' | 'error';
  lastRunAt: string | null;
}

/** Agent including its secret MCP token. Only returned to runners/admins. */
export interface AgentWithToken extends Agent {
  token: string;
}

export type TaskStatus = 'proposed' | 'todo' | 'in_progress' | 'review' | 'merge_pending' | 'done' | 'cancelled';

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignee: string | null; // agent name
  createdBy: string; // agent name or 'human'
  iterations: number;
  reviewNotes: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: number;
  projectId: string;
  from: string; // agent name | 'human' | 'system'
  to: string | null; // agent name | 'human' | null (everyone)
  body: string;
  taskId: string | null;
  createdAt: string;
}

export type ApprovalKind = 'task' | 'merge' | 'question' | 'escalation';

export interface Approval {
  id: string;
  projectId: string;
  kind: ApprovalKind;
  requestedBy: string;
  taskId: string | null;
  title: string;
  details: string;
  status: 'pending' | 'approved' | 'rejected';
  response: string;
  createdAt: string;
}

export interface Run {
  id: string;
  projectId: string;
  agent: string;
  reason: string;
  status: 'running' | 'ok' | 'error';
  log: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ProjectState {
  project: Project;
  agents: Agent[];
  tasks: Task[];
  messages: Message[];
  approvals: Approval[];
  runs: Run[];
}

/** Events pushed over the /ws socket. */
export type HubEvent =
  | { type: 'project.updated'; projectId: string; project: Project }
  | { type: 'agent.updated'; projectId: string; agent: Agent }
  | { type: 'task.updated'; projectId: string; task: Task }
  | { type: 'message.created'; projectId: string; message: Message }
  | { type: 'approval.updated'; projectId: string; approval: Approval }
  | { type: 'run.updated'; projectId: string; run: Run }
  /** Runner instruction: start (or re-queue) an agent turn. */
  | { type: 'agent.wake'; projectId: string; agent: string; reason: string }
  /** Runner instruction: merge the executor branch into base. */
  | { type: 'task.merge'; projectId: string; taskId: string; branch: string };

export const HUMAN = 'human';
export const SYSTEM = 'system';

/** Branch an agent works on inside its worktree. */
export const agentBranch = (agent: string) => `hub/${agent}`;
