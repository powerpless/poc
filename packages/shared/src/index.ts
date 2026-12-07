// Shared protocol between hub, runner and web UI.

export type Autonomy = 'manual' | 'review' | 'auto' | 'bypass';
export const AUTONOMY_LEVELS: Autonomy[] = ['manual', 'review', 'auto', 'bypass'];

export type Provider = 'codex' | 'claude';
export type Role = 'architect' | 'executor';
export type ProjectStatus = 'running' | 'paused';

/**
 * development — git repository, per-agent worktrees, commit → review → merge (the original mode).
 * production  — one shared working directory, arbitrary deliverables (docs, images, audio, video…),
 *               review by the other agent, no git required to finish a task.
 */
export type ProjectKind = 'development' | 'production';
export const PROJECT_KINDS: ProjectKind[] = ['development', 'production'];

export interface Project {
  id: string;
  name: string;
  goal: string;
  /** Set at creation, never changes. Existing projects are 'development'. */
  kind: ProjectKind;
  /**
   * Absolute path on the runner machine.
   * development: the git repository (empty = runner clones repoUrl or creates a fresh repo).
   * production:  the shared working directory (empty = runner creates one in its workspace).
   */
  repoPath: string;
  /** Remote repository (https / ssh / file URL). Empty = local-only project. */
  repoUrl: string;
  /** Push the base branch to origin after every merge. */
  autoPush: boolean;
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
  /** Stable address used in messages, tasks, git branch hub/<name> and worktree. Not editable. */
  name: string;
  /** Human-facing name shown in the UI and used in the agent's prompt. Empty = same as `name`. */
  displayName: string;
  provider: Provider;
  role: Role;
  /** Role the agent was created with — restored by "reset to defaults". */
  defaultRole: Role;
  /** null = CLI / provider-settings default. */
  model: string | null;
  /** Editable description of duties. null = built-in default for the role (DEFAULT_RESPONSIBILITIES). */
  responsibilities: string | null;
  /** Free-form operator instructions appended to the prompt. */
  instructions: string;
  state: 'idle' | 'queued' | 'running' | 'error';
  lastRunAt: string | null;
}

/** Editable agent settings (PATCH /api/projects/:id/agents/:name). */
export interface AgentSettingsPatch {
  displayName?: string;
  role?: Role;
  responsibilities?: string | null;
  instructions?: string;
  model?: string | null;
}

export const agentLabel = (a: Pick<Agent, 'name' | 'displayName'>) => a.displayName || a.name;

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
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
  /** Files the executor reported as the result (paths relative to the project directory). */
  deliverables: string[];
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
  /** Attached generated media (audio player in the UI). */
  mediaId: string | null;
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
  media: Media[];
}

// ---------------------------------------------------------------- providers

/**
 * How the runner authenticates a provider CLI:
 * - cli:          use whatever the CLI is already configured with on that machine (login, config.toml, env vars)
 * - subscription: ChatGPT / Claude subscription login (provider API-key env vars are stripped)
 * - api_key:      API key, optionally against a custom base URL (proxy / gateway)
 */
export type AuthMode = 'cli' | 'subscription' | 'api_key';

export interface ProviderSettings {
  enabled: boolean;
  authMode: AuthMode;
  /** api_key mode. Never sent to the UI — only `hasApiKey`. */
  apiKey?: string;
  hasApiKey?: boolean;
  baseUrl: string;
  /** Claude only: long-lived subscription token from `claude setup-token` (for headless/remote runners). */
  oauthToken?: string;
  hasOauthToken?: boolean;
  /** Default model for agents without an explicit model. Empty = CLI default. */
  model: string;
  /** Codex: low|medium|high|xhigh, Claude: low|medium|high|xhigh|max. Empty = CLI default. */
  effort: string;
  /** Codex only: config profile name ($CODEX_HOME/<name>.config.toml). */
  profile: string;
}

export interface GitSettings {
  /** HTTPS token for private remotes (GitHub PAT, GitLab token…). Never sent to the UI. */
  token?: string;
  hasToken?: boolean;
  /** Username paired with the token: x-access-token (GitHub), oauth2 (GitLab)… */
  username: string;
  authorName: string;
  authorEmail: string;
}

export const DEFAULT_GIT_SETTINGS: GitSettings = {
  username: 'x-access-token',
  authorName: 'agent-hub',
  authorEmail: 'agent-hub@localhost',
};

export interface ElevenLabsSettings {
  enabled: boolean;
  /** Never sent to the UI — only `hasApiKey`. */
  apiKey?: string;
  hasApiKey?: boolean;
  /** API base (regional endpoint or proxy). */
  baseUrl: string;
  /** Default voice for text-to-speech. */
  voiceId: string;
  voiceName: string;
  modelId: string;
  /** codec_samplerate_bitrate, e.g. mp3_44100_128. */
  outputFormat: string;
  /** Hard cap per generation request (ElevenLabs bills per character). */
  maxCharsPerRequest: number;
}

export const DEFAULT_ELEVENLABS_SETTINGS: ElevenLabsSettings = {
  enabled: false,
  baseUrl: 'https://api.elevenlabs.io',
  voiceId: '',
  voiceName: '',
  modelId: 'eleven_multilingual_v2',
  outputFormat: 'mp3_44100_128',
  maxCharsPerRequest: 5000,
};

export const ELEVENLABS_FORMATS = ['mp3_44100_128', 'mp3_44100_192', 'mp3_44100_64', 'mp3_22050_32', 'opus_48000_128', 'wav_44100', 'wav_24000'];

/** File extension + MIME for an ElevenLabs output format. */
export function audioFormatInfo(format: string): { ext: string; mime: string } {
  if (format.startsWith('mp3')) return { ext: 'mp3', mime: 'audio/mpeg' };
  if (format.startsWith('opus')) return { ext: 'ogg', mime: 'audio/ogg' };
  if (format.startsWith('wav')) return { ext: 'wav', mime: 'audio/wav' };
  return { ext: 'bin', mime: 'application/octet-stream' };
}

export interface Settings {
  providers: Record<Provider, ProviderSettings>;
  git: GitSettings;
  elevenlabs: ElevenLabsSettings;
}

export interface Media {
  id: string;
  projectId: string;
  agent: string;
  kind: 'speech' | 'sfx';
  /** Path inside the repository the file was written to. */
  path: string;
  /** Spoken text or sound-effect prompt. */
  prompt: string;
  voice: string;
  mime: string;
  bytes: number;
  chars: number;
  createdAt: string;
}

/** Accepted remote URL forms. Option-like strings ("-…") and exotic transports are rejected. */
export const REPO_URL_RE = /^(https?:\/\/[^\s]+|ssh:\/\/[^\s]+|git@[\w.-]+:[^\s]+|file:\/\/[^\s]+)$/;

export const DEFAULT_PROVIDER_SETTINGS: ProviderSettings = {
  enabled: true,
  authMode: 'cli',
  baseUrl: '',
  model: '',
  effort: '',
  profile: '',
};

export interface ProviderStatus {
  provider: Provider;
  installed: boolean;
  version: string;
  /** Human-readable auth state as reported by the CLI. */
  auth: string;
  loggedIn: boolean | null;
  /** Models offered by the CLI (codex: `codex debug models`; claude: aliases from `claude --help` + known ids). */
  models?: ModelOption[];
  /** Result of the last "test connection" run. */
  test?: { ok: boolean; at: string; ms: number; output: string };
  /** Output of an in-flight / last login, logout or test command. */
  activity?: { action: string; running: boolean; output: string; at: string };
}

export interface RunnerStatus {
  online: boolean;
  host: string;
  platform: string;
  lastSeen: string;
  providers: Partial<Record<Provider, ProviderStatus>>;
}

/** login = browser flow on the runner machine; login_device = device code (for remote/headless runners). */
export type ProviderAction = 'check' | 'test' | 'login' | 'login_device' | 'logout';

/** Events pushed over the /ws socket. */
export type HubEvent =
  | { type: 'settings.updated'; settings: Settings }
  | { type: 'runner.status'; status: RunnerStatus }
  /** Runner instruction: run a provider management action. */
  | { type: 'runner.command'; provider: Provider; action: ProviderAction }
  | { type: 'project.updated'; projectId: string; project: Project }
  | { type: 'agent.updated'; projectId: string; agent: Agent }
  | { type: 'task.updated'; projectId: string; task: Task }
  | { type: 'message.created'; projectId: string; message: Message }
  /** ids = null means the whole chat was cleared. */
  | { type: 'messages.deleted'; projectId: string; ids: number[] | null }
  | { type: 'project.deleted'; projectId: string }
  | { type: 'media.created'; projectId: string; media: Media }
  /** Runner instruction: make sure the repo exists (clone it) and report. */
  | { type: 'project.prepare'; projectId: string }
  /** Runner instruction: fetch/fast-forward base from origin, optionally push. */
  | { type: 'project.sync'; projectId: string; push: boolean }
  | { type: 'approval.updated'; projectId: string; approval: Approval }
  | { type: 'run.updated'; projectId: string; run: Run }
  /** Runner instruction: start (or re-queue) an agent turn. */
  | { type: 'agent.wake'; projectId: string; agent: string; reason: string }
  /** Runner instruction: merge the executor branch into base. */
  | { type: 'task.merge'; projectId: string; taskId: string; branch: string };

export const HUMAN = 'human';
export const SYSTEM = 'system';

/**
 * Validate a path an agent reports relative to the project directory (deliverables etc.).
 * Returns the normalized forward-slash path, or null if it is absolute or escapes the directory.
 */
export function normalizeProjectRelPath(p: string): string | null {
  const s = p.trim().replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s) || s.includes('\0')) return null;
  const out: string[] = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    out.push(part);
  }
  return out.length ? out.join('/') : null;
}

/** Normalize an absolute directory path for overlap checks (case-insensitive on Windows drive paths). */
export function normalizeDirForCompare(p: string): string {
  let s = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

/** True if one directory is the same as, or nested inside, the other. */
export function dirsOverlap(a: string, b: string): boolean {
  const x = normalizeDirForCompare(a);
  const y = normalizeDirForCompare(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

/** Branch an agent works on inside its worktree. */
export const agentBranch = (agent: string) => `hub/${agent}`;
