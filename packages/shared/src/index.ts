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
  /** Reusable profile (instructions + knowledge base) shared by several projects; null = none. */
  profileId: string | null;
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
  /** Automatic retries after technical errors (crash, network, timeout) before the agent is paused. */
  maxTechRetries: number;
  /** A task running longer than this is paused for the user (0 = no limit). */
  maxTaskMinutes: number;
  /**
   * Production workflows: who closes stage approval gates. MANUAL — the owner (default); AUTOMATIC — the hub,
   * once the stage meets every existing completion rule. Independent of autonomy and agent permissions.
   */
  approvalPolicy: ApprovalPolicy;
  createdAt: string;
}

export type ApprovalPolicy = 'MANUAL' | 'AUTOMATIC';
export const APPROVAL_POLICIES: ApprovalPolicy[] = ['MANUAL', 'AUTOMATIC'];
/** decidedBy of approvals closed by the AUTOMATIC policy (never the owner). */
export const AUTOMATIC_DECIDER = 'policy:AUTOMATIC';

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
  state: 'idle' | 'queued' | 'running' | 'error' | 'paused';
  lastRunAt: string | null;
  /** Per-agent run limit (null = none) and runs counted since the last resume. */
  maxRuns: number | null;
  runCount: number;
  /** Consecutive technical failures (reset by a successful turn). */
  failCount: number;
  /** Why the agent is paused / waiting (empty = not paused). */
  pausedReason: string;
  pauseKind: AgentPauseKind | '';
  /** Automatic continuation time (CLI limit reset) or next technical retry. */
  pausedUntil: string | null;
  retryAt: string | null;
}

export type AgentPauseKind = 'cli_limit' | 'cli_auth' | 'model' | 'tech_errors' | 'run_limit' | 'disk';



/** Editable agent settings (PATCH /api/projects/:id/agents/:name). */
export interface AgentSettingsPatch {
  displayName?: string;
  role?: Role;
  responsibilities?: string | null;
  instructions?: string;
  model?: string | null;
  /** Per-agent run limit (null = none). */
  maxRuns?: number | null;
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

/** paused: automatic fix cycles exhausted — waiting for a human decision (see Task.pausedReason). */
export type TaskStatus = 'proposed' | 'todo' | 'in_progress' | 'review' | 'merge_pending' | 'paused' | 'done' | 'cancelled';

export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED';

export interface ReviewComment {
  text: string;
  artifactId?: string;
  version?: number;
}

/** One review of one submission. Immutable once recorded. */
export interface Review {
  id: string;
  projectId: string;
  taskId: string;
  /** Agent address of the reviewer, or "human". */
  reviewer: string;
  decision: ReviewDecision;
  /** Overall assessment of the result. */
  assessment: string;
  /** Optional score 1–10. */
  score: number | null;
  comments: ReviewComment[];
  requiredChanges: string[];
  /** Submission number of the task this review is about (1 = first submission). */
  iteration: number;
  /** Exactly the artifact versions that were reviewed (production). */
  artifactVersions: ArtifactRef[];
  createdAt: string;
}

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
  /** How many times the task was submitted for review (the current review iteration). */
  submissions: number;
  /** Why the task is paused (status 'paused'). */
  pausedReason: string;
  /** Workflow stage this task belongs to (set automatically while a stage runs). */
  stageId: string | null;
  /** Attempt of the stage the task was created in (idempotency is scoped to it). */
  stageAttempt: number | null;
  /** Production: the exact artifact versions submitted for review (set by submit_for_review). */
  artifactVersions: ArtifactRef[];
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

/** knowledge: an agent-proposed knowledge-base rule waiting for the user's approval. */
/** stage: a workflow approval gate (result of a stage, bound to artifact versions). */
/** rollback: the architect asks to return the workflow to an earlier stage (stageId = the target stage). */
export type ApprovalKind = 'task' | 'merge' | 'question' | 'escalation' | 'knowledge' | 'stage' | 'tool' | 'rollback';

/** What returning a workflow to an earlier stage would touch (shown before the owner confirms). */
export interface StageReturnPreview {
  target: { id: string; index: number; name: string };
  /** The target and every later stage that already started — they will be re-run (later ones marked STALE). */
  stages: { id: string; index: number; name: string; status: string }[];
  /** Open tasks of those stages — cancelled (kept in history, not deleted). */
  tasks: { id: string; title: string; status: string; assignee: string | null }[];
  /** Pending approvals of those stages / tasks — superseded. */
  approvals: { id: string; kind: string; title: string }[];
  /** Artifacts produced in those stages — all files and versions are kept and can be reused. */
  artifacts: { artifactId: string; version: number; path?: string; sha256?: string }[];
  /** Why the return cannot happen right now (running agents / tools). Empty = allowed. */
  blockers: string[];
}

export interface Approval {
  id: string;
  projectId: string;
  kind: ApprovalKind;
  requestedBy: string;
  taskId: string | null;
  title: string;
  details: string;
  /** superseded: the artifact versions it referred to changed, so the decision no longer applies. */
  status: 'pending' | 'approved' | 'rejected' | 'superseded';
  response: string;
  /** Artifact versions this decision is about (production acceptance). */
  artifactVersions: ArtifactRef[];
  /** knowledge approvals: the proposed knowledge-base version. */
  kbVersionId: string | null;
  /** stage approvals: the workflow stage. */
  stageId: string | null;
  /** tool approvals (paid operations): the tool execution waiting for permission. */
  toolExecutionId?: string | null;
  /** Who closed it: 'human', 'system' (superseded / cancelled by the hub) or AUTOMATIC_DECIDER; null for older records. */
  decidedBy: string | null;
  decidedAt: string | null;
  /** Closed automatically by the project's approval policy (not by the owner). */
  automatic: boolean;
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
  /** Workflow stage that was current when the turn started (null outside a workflow). */
  stageId?: string | null;
  /** Usage reported by the CLI for this turn; null when the CLI reported nothing (older runs, other runners). */
  usage?: RunUsage | null;
}

/**
 * Token usage of one turn as reported by the CLI itself. null = not reported (not available), never "0".
 * inputTokens is uncached input; costUsd is the CLI's own estimate at API rates — it is NOT the consumption of a
 * subscription limit (the CLIs do not report that).
 */
export interface RunUsage {
  provider: Provider;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
  /** Model API requests (Claude: distinct responses); null when not reported (Codex). */
  requests: number | null;
  /** Duration reported by the CLI (the run's own start / finish times are separate). */
  durationMs: number | null;
  costUsd: number | null;
  model?: string | null;
}

export interface ProjectState {
  project: Project;
  agents: Agent[];
  tasks: Task[];
  messages: Message[];
  approvals: Approval[];
  runs: Run[];
  media: Media[];
  artifacts: Artifact[];
  reviews: Review[];
  workflow: WorkflowState | null;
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
  tools: ToolLimits;
  limits: LimitSettings;
  backup: BackupSettings;
}

/** Limits independent of the autonomy mode (manual / review / auto / bypass). */
export interface LimitSettings {
  /** Paid operations: 'always' = every run needs approval; 'over_limit' = only when a daily limit would be exceeded. */
  paidApproval: 'always' | 'over_limit';
  paidRunsPerDay: number;
  /** ElevenLabs characters per day (counted from the texts actually sent). */
  paidCharsPerDay: number;
  /** Free space thresholds (MB) for the runner workspace and the hub data directory. */
  warnFreeMb: number;
  criticalFreeMb: number;
  /** Maximum total size of all project directories (MB), 0 = no limit. */
  maxProjectsMb: number;
}
export const DEFAULT_LIMITS: LimitSettings = { paidApproval: 'over_limit', paidRunsPerDay: 20, paidCharsPerDay: 20000, warnFreeMb: 10240, criticalFreeMb: 2048, maxProjectsMb: 0 };

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  keep: number;
}
export const DEFAULT_BACKUP: BackupSettings = { enabled: true, intervalHours: 24, keep: 7 };

/** Runner-side concurrency limits for production tools. */
export interface ToolLimits {
  maxParallel: number;
  maxHeavy: number;
  /** GPU operations at the same time (default 1). */
  maxGpu: number;
}
export const DEFAULT_TOOL_LIMITS: ToolLimits = { maxParallel: 3, maxHeavy: 2, maxGpu: 1 };

// --------------------------------------------------------------- artifacts

export const ARTIFACT_TYPES = [
  'TEXT',
  'DOCUMENT',
  'RESEARCH',
  'SCRIPT',
  'STORYBOARD',
  'IMAGE',
  'AUDIO',
  'VIDEO',
  'SUBTITLE',
  'SOURCE_CODE',
  'REPORT',
  'METADATA',
  'OTHER',
] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/** One immutable version of an artifact. */
export interface ArtifactVersion {
  id: string;
  artifactId: string;
  projectId: string;
  version: number;
  taskId: string | null;
  /** Workflow stage the version was produced for directly (architect-owned stages; tasks use taskId). */
  stageId: string | null;
  author: string;
  /** Path of the source file in the project directory at registration time. */
  path: string;
  /** Immutable copy on the runner, relative to the project directory (.agent-hub/versions/…). */
  snapshotPath: string;
  mime: string;
  size: number;
  sha256: string;
  note: string;
  /** A copy is stored on the hub and can be downloaded from the UI. */
  storedOnHub: boolean;
  createdAt: string;
}

export interface Artifact {
  id: string;
  projectId: string;
  /** Task the artifact was first registered for. */
  taskId: string | null;
  name: string;
  description: string;
  type: ArtifactType;
  /** Agent (or human) that registered it. */
  author: string;
  /** Current path in the project directory (path of the latest version). */
  path: string;
  latestVersion: number;
  createdAt: string;
  /** Present in list responses: all versions, newest first. */
  versions?: ArtifactVersion[];
}

/** Reference to a specific version — what tasks and approvals bind to. */
export interface ArtifactRef {
  artifactId: string;
  version: number;
  name?: string;
  path?: string;
  sha256?: string;
}

const EXT_TYPES: [RegExp, ArtifactType][] = [
  [/\.(png|jpe?g|gif|webp|svg|bmp|tiff?|avif|heic)$/i, 'IMAGE'],
  [/\.(mp3|wav|ogg|opus|flac|m4a|aac|aiff?)$/i, 'AUDIO'],
  [/\.(mp4|mov|mkv|webm|avi|m4v)$/i, 'VIDEO'],
  [/\.(srt|vtt|ass|ssa|sub)$/i, 'SUBTITLE'],
  [/\.(pdf|docx?|odt|rtf|pptx?|odp|xlsx?|ods|md|markdown|html?)$/i, 'DOCUMENT'],
  [/\.(json|ya?ml|xml|toml|csv|tsv)$/i, 'METADATA'],
  [/\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|swift|sh|ps1|sql|css|scss|vue|svelte)$/i, 'SOURCE_CODE'],
  [/\.(txt|log)$/i, 'TEXT'],
];

/** Best-guess artifact type from a file name (agents may override). */
export function guessArtifactType(path: string): ArtifactType {
  for (const [re, t] of EXT_TYPES) if (re.test(path)) return t;
  return 'OTHER';
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  tif: 'image/tiff', tiff: 'image/tiff', avif: 'image/avif', heic: 'image/heic',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', aif: 'audio/aiff', aiff: 'audio/aiff',
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo', m4v: 'video/mp4',
  srt: 'application/x-subrip', vtt: 'text/vtt', ass: 'text/x-ssa', ssa: 'text/x-ssa',
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text', rtf: 'application/rtf', ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html', txt: 'text/plain', log: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', yaml: 'application/yaml', yml: 'application/yaml', xml: 'application/xml', toml: 'application/toml',
  js: 'text/javascript', mjs: 'text/javascript', ts: 'text/plain', tsx: 'text/plain', py: 'text/x-python', css: 'text/css', sh: 'text/x-shellscript',
  zip: 'application/zip',
};

export function guessMime(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return MIME[ext] ?? 'application/octet-stream';
}

/** Textual content that may be returned inline (small files only). */
export const isTextMime = (mime: string) => /^text\//.test(mime) || /(json|yaml|xml|toml|x-subrip|markdown|x-ssa)/.test(mime);

/** Messages over the runner socket: the hub asks, the runner answers via POST /api/runner/requests/:id. */
export interface ArtifactIngestRequest {
  requestId: string;
  projectId: string;
  /** Path relative to the project directory. */
  path: string;
}

// ---------------------------------------------------------------- workflow

/** One stage of a workflow template (sequential; order = position in the list). */
export interface WorkflowStageDef {
  /** Stable key, unique within the template (used for dependencies). */
  key: string;
  name: string;
  description: string;
  /** executor: tasks are executed by the executor and reviewed by the architect; architect: the architect writes the stage result itself. */
  role: Role;
  instructions: string;
  /** Keys of earlier stages whose approved outputs are this stage's inputs (default: the previous stage). */
  inputStages: string[];
  /** Expected output artifacts, one per line (free text: name / type / format). */
  outputs: string[];
  acceptanceCriteria: string;
  /** Results must pass review by the other agent (the existing review cycle). */
  requiresReview: boolean;
  /** The user must approve the stage result before the workflow continues. */
  requiresApproval: boolean;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  stages: WorkflowStageDef[];
  /** Incremented on every edit; runs keep the version they were created from. */
  version: number;
  /** After corrected inputs are approved, STALE dependent stages restart automatically (in order). */
  autoRecoverStale: boolean;
  /** Built-in templates (e.g. "media-production") — still editable. */
  builtinKey: string | null;
  createdAt: string;
  updatedAt: string;
}

export const STAGE_STATUSES = ['PENDING', 'RUNNING', 'IN_REVIEW', 'WAITING_APPROVAL', 'COMPLETED', 'PAUSED', 'FAILED', 'CANCELLED', 'STALE'] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];
export type RunStatus = 'PENDING' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED';

/** A variant offered for the user to choose at an approval gate. */
export interface StageOption {
  key: string;
  label: string;
  description: string;
  artifactIds: string[];
}

export interface WorkflowStage {
  id: string;
  runId: string;
  projectId: string;
  index: number;
  key: string;
  name: string;
  status: StageStatus;
  /** How many times the stage was started (re-runs after changes / staleness increment it). */
  attempt: number;
  /** Why the stage is paused / failed / stale / waiting. */
  reason: string;
  /** Architect-written result (architect stages) or the completion summary. */
  resultText: string;
  /** Artifact versions the stage produced (bound to the approval). */
  outputVersions: ArtifactRef[];
  /** Versions accepted when the stage completed (what later stages depend on). */
  approvedVersions: ArtifactRef[];
  options: StageOption[];
  chosenOption: string | null;
  /** Last user comment at the gate. */
  comment: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface WorkflowRun {
  id: string;
  projectId: string;
  templateId: string;
  templateName: string;
  templateVersion: number;
  /** Frozen copy of the template stages taken when the run was created. */
  stages: WorkflowStageDef[];
  status: RunStatus;
  /** Copied from the template; can be toggled per run. */
  autoRecoverStale: boolean;
  currentIndex: number;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowState {
  run: WorkflowRun;
  stages: WorkflowStage[];
  /** Current version of the template the run was created from (null: template deleted). */
  latestTemplateVersion?: number | null;
}

/** Workflow part of an agent's turn context. */
export interface WorkflowContext {
  templateName: string;
  runStatus: RunStatus;
  index: number;
  total: number;
  stage: WorkflowStageDef & { id: string; status: StageStatus; attempt: number; comment: string };
  inputs: { stage: string; resultText: string; versions: ArtifactRef[] }[];
  completed: string[];
}

// ------------------------------------------------- profiles & knowledge base

export const KB_CATEGORIES = ['GUIDELINE', 'STANDARD', 'REFERENCE', 'DECISION', 'LESSON_LEARNED', 'TECHNICAL_RULE', 'QUALITY_RULE', 'OTHER'] as const;
export type KbCategory = (typeof KB_CATEGORIES)[number];
export const KB_STATUSES = ['DRAFT', 'ACTIVE', 'DEPRECATED'] as const;
export type KbStatus = (typeof KB_STATUSES)[number];
/** Who a rule applies to. */
export type KbScope = 'all' | 'architect' | 'executor';

/** Reusable, domain-agnostic project profile. */
export interface Profile {
  id: string;
  name: string;
  description: string;
  generalInstructions: string;
  architectInstructions: string;
  executorInstructions: string;
  technicalStandards: string;
  qualityCriteria: string;
  createdAt: string;
  updatedAt: string;
}

export interface KbSource {
  projectId?: string;
  taskId?: string;
  reviewId?: string;
  artifactId?: string;
  version?: number;
}

/** One immutable version of a knowledge-base entry; only its status changes over time. */
export interface KbVersion {
  id: string;
  entryId: string;
  profileId: string;
  version: number;
  title: string;
  body: string;
  category: KbCategory;
  scope: KbScope;
  tags: string[];
  status: KbStatus;
  /** "human", "import" or the proposing agent's address. */
  author: string;
  origin: 'user' | 'import' | 'agent';
  note: string;
  /** Proposals: why the rule is needed. */
  rationale: string;
  sources: KbSource[];
  /** Project an agent proposal came from. */
  projectId: string | null;
  createdAt: string;
}

export interface KbEntry {
  id: string;
  profileId: string;
  /** Always included in agent prompts (critical rules), regardless of relevance. */
  alwaysInclude: boolean;
  createdAt: string;
  /** Newest first. */
  versions: KbVersion[];
  /** The ACTIVE version, if any — the only one agents may use. */
  active: KbVersion | null;
}

export interface ProfileFile {
  id: string;
  profileId: string;
  entryId: string | null;
  name: string;
  description: string;
  mime: string;
  size: number;
  sha256: string;
  createdAt: string;
}

/** Profile/knowledge context the hub prepares for one agent turn. */
export interface AgentContextBundle {
  profile: Pick<Profile, 'id' | 'name' | 'generalInstructions' | 'architectInstructions' | 'executorInstructions' | 'technicalStandards' | 'qualityCriteria'> | null;
  /** Selected ACTIVE entries, full text (always-include + most relevant). */
  knowledge: { id: string; title: string; category: KbCategory; scope: KbScope; body: string }[];
  /** Other ACTIVE entries, titles only — readable with kb_get. */
  knowledgeIndex: { id: string; title: string; category: KbCategory }[];
  knowledgeTotal: number;
  /** Open tasks relevant to this agent (requirements of the current work). */
  tasks: { id: string; title: string; status: TaskStatus; description: string; reviewNotes: string }[];
  /** Current workflow stage, if the project runs a workflow. */
  workflow?: WorkflowContext | null;
}

export interface ReferenceFetchRequest {
  requestId: string;
  projectId: string;
  agent: string;
  fileId: string;
  name: string;
  sha256: string;
}

export interface ArtifactIngestResult {
  path: string;
  snapshotPath: string;
  mime: string;
  size: number;
  sha256: string;
  storedOnHub: boolean;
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
  /** Problem that does not stop the CLI from starting but breaks agent turns (e.g. Codex Windows sandbox not set up). */
  warning?: string;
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
  /** Last heartbeat from the runner (every ~15 s). */
  heartbeatAt?: string;
  metrics?: RunnerMetrics;
}

export interface RunnerMetrics {
  version: string;
  uptimeSec: number;
  /** interactive = a logged-on user session (CLI logins available); service = no user profile / session. */
  session: 'interactive' | 'service' | 'unknown';
  cpu: { model: string; cores: number; usagePct: number | null; load1: number | null };
  memory: { totalMb: number; freeMb: number };
  gpus: { name: string; utilPct: number | null; memUsedMb: number | null; memTotalMb: number | null }[];
  disk: { path: string; freeMb: number; totalMb: number } | null;
  agents: { active: string[]; queued: number };
  tools: { running: number; queued: number; gpuRunning: number };
  connection: { connectedAt: string | null; reconnects: number; lastError: string; lastErrorAt: string | null };
  /** Size of each project directory (scanned every few minutes). */
  projects?: { projectId: string; bytes: number; versionsBytes: number; referencesBytes: number; scannedAt: string }[];
}

export interface ArtifactStreamRequest {
  requestId: string;
  projectId: string;
  /** Snapshot path relative to the project directory (.agent-hub/versions/…). */
  snapshotPath: string;
  size: number;
  sha256: string;
  start: number;
  end: number;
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
  | { type: 'artifact.updated'; projectId: string; artifact: Artifact }
  /** Runner instruction: read, hash, snapshot and upload a file from the project directory. */
  | { type: 'artifact.ingest'; projectId: string; request: ArtifactIngestRequest }
  /** Runner instruction: download a profile reference file into the agent's working directory. */
  | { type: 'reference.fetch'; projectId: string; request: ReferenceFetchRequest }
  | { type: 'knowledge.updated'; profileId: string }
  | { type: 'workflow.updated'; projectId: string }
  | { type: 'templates.updated' }
  /** Runner instruction: make sure the repo exists (clone it) and report. */
  | { type: 'project.prepare'; projectId: string }
  /** Runner instruction: fetch/fast-forward base from origin, optionally push. */
  | { type: 'project.sync'; projectId: string; push: boolean }
  | { type: 'approval.updated'; projectId: string; approval: Approval }
  | { type: 'run.updated'; projectId: string; run: Run }
  /** Runner instruction: start (or re-queue) an agent turn. */
  | { type: 'agent.wake'; projectId: string; agent: string; reason: string }
  /** Runner instruction: merge the executor branch into base. */
  | { type: 'task.merge'; projectId: string; taskId: string; branch: string }
  /** Runner instruction: stream a byte range of an artifact version kept only on the runner. */
  | { type: 'artifact.stream'; projectId: string; request: ArtifactStreamRequest }
  /** Runner instruction: measure / delete files for storage cleanup (paths relative to the project directory). */
  | { type: 'storage.scan' | 'storage.delete'; projectId: string; request: StorageRequest }
  /** Runner instruction: a production tool execution was queued. */
  | { type: 'tool.dispatch'; projectId: string; executionId: string }
  /** Runner instruction: stop a running execution (and its child processes). */
  | { type: 'tool.cancel'; projectId: string; executionId: string }
  /** Runner instruction: re-check tool availability. */
  | { type: 'tools.check' }
  | { type: 'tool.updated'; projectId: string; execution: ToolExecution }
  | { type: 'tools.updated' };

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

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n',
  о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ә: 'a', ғ: 'g', қ: 'k', ң: 'n', ө: 'o', ұ: 'u', ү: 'u', һ: 'h',
};

/** Folder-safe slug: Cyrillic transliterated ("Тест 2" → "test-2"), anything else non-alphanumeric → "-". */
export function slugify(name: string, fallback = 'project'): string {
  const s = [...name.toLowerCase()]
    .map((ch) => TRANSLIT[ch] ?? ch)
    .join('')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return s || fallback;
}

/** Branch an agent works on inside its worktree. */
export const agentBranch = (agent: string) => `hub/${agent}`;

// ------------------------------------------------------------ production tools

/**
 * Typed tool parameters. Paths are always relative to the project working directory and checked on the
 * runner (no "..", no .git / .agent-hub, symlinks resolved). Values are passed as separate argv entries —
 * never through a shell.
 */
export const TOOL_PARAM_TYPES = ['string', 'number', 'integer', 'boolean', 'enum', 'input_path', 'output_path', 'output_dir'] as const;
export type ToolParamType = (typeof TOOL_PARAM_TYPES)[number];

export interface ToolParam {
  name: string;
  type: ToolParamType;
  description: string;
  required: boolean;
  default?: string | number | boolean;
  enum?: string[];
  min?: number;
  max?: number;
  /** Strings: allowed characters (regex source), e.g. "^[\w .,-]{1,200}$". */
  pattern?: string;
}

/** Expected output file(s): a template over the params, "*" matches within one directory. */
export interface ToolOutputSpec {
  path: string;
  type: ArtifactType;
  /** Register as artifacts after success (can be overridden per run). */
  register: boolean;
  /** Missing → the execution FAILS. */
  required: boolean;
  description?: string;
}

/** Argument template entry: a string with {param} placeholders, or a group included only when `if` is set/true. */
export type ToolArg = string | { if: string; args: string[] };

export type ToolAdapter = 'process' | 'elevenlabs_tts';
export type ToolAvailability = 'unknown' | 'available' | 'unavailable';

export interface ProductionTool {
  id: string;
  name: string;
  description: string;
  adapter: ToolAdapter;
  /** Executable (PATH name or absolute path). .bat/.cmd/.ps1 are not allowed (they would need a shell). */
  command: string;
  args: ToolArg[];
  params: ToolParam[];
  outputs: ToolOutputSpec[];
  /** Working directory relative to the project directory ('' = project root). */
  cwd: string;
  timeoutSec: number;
  resources: { gpu: boolean; heavy: boolean };
  /** Agent roles allowed to run the tool. */
  roles: Role[];
  enabled: boolean;
  /** Paid external operation: needs the related service enabled; in manual mode every run needs approval. */
  paid: boolean;
  /**
   * Diagnostic (read-only status checks): agents may run it before the project's workflow is started. Off by
   * default; never together with paid. Such a run belongs to no stage and registers no outputs.
   */
  diagnostic?: boolean;
  /** 'ffmpeg': parse "-progress pipe:1" against the input duration; 'lines': "PROGRESS 0.42" / "PROGRESS 42%". */
  progress: 'none' | 'ffmpeg' | 'lines';
  /** output_path param that receives stdout (e.g. ffprobe JSON). */
  stdoutTo: string | null;
  builtin: boolean;
  availability: ToolAvailability;
  availabilityDetail: string;
  checkedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export const TOOL_EXECUTION_STATUSES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'] as const;
export type ToolExecutionStatus = (typeof TOOL_EXECUTION_STATUSES)[number];
export const TOOL_TERMINAL: ToolExecutionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'];

export interface ToolExecution {
  id: string;
  projectId: string;
  toolId: string;
  toolName: string;
  /** Frozen copy of the tool definition at queue time. */
  tool: ProductionTool;
  params: Record<string, string | number | boolean>;
  requestedBy: string;
  taskId: string | null;
  stageId: string | null;
  stageAttempt: number | null;
  status: ToolExecutionStatus;
  /** Queued but waiting for the user's permission (paid operation in manual mode). */
  awaitingApproval: boolean;
  cancelRequested: boolean;
  registerOutputs: boolean;
  progress: number | null;
  exitCode: number | null;
  error: string;
  /** Captured stdout (when not redirected to a file), truncated. */
  result: string;
  outputs: { path: string; size: number }[];
  artifacts: ArtifactRef[];
  /** Finished after its stage attempt was superseded: outputs were not registered, nobody was woken. */
  stale: boolean;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Runner → hub: one execution's spec, with the project directory resolved by the runner. */
export interface ToolJob {
  execution: ToolExecution;
}
export * from './failures.ts';

/** Hub → runner storage request (cleanup). Paths are relative to the project directory. */
export interface StorageRequest {
  requestId: string;
  projectId: string;
  paths: string[];
  dirs: string[];
}

/** Sum of reported usage over runs of ONE provider. A field stays null if no run reported it. */
export interface UsageTotals {
  runs: number;
  /** Runs with any usage reported by the CLI. */
  withData: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
  requests: number | null;
  /** Wall-clock time of the runs (start → finish, from the hub), seconds. */
  durationSec: number | null;
  costUsd: number | null;
}

export function sumUsage(runs: Pick<Run, 'usage' | 'startedAt' | 'finishedAt'>[]): UsageTotals {
  const t: UsageTotals = { runs: runs.length, withData: 0, inputTokens: null, outputTokens: null, cacheCreationTokens: null, cacheReadTokens: null, requests: null, durationSec: null, costUsd: null };
  const add = (k: keyof UsageTotals, v: number | null | undefined) => {
    if (v == null) return;
    (t as unknown as Record<string, number | null>)[k] = ((t[k] as number | null) ?? 0) + v;
  };
  for (const r of runs) {
    if (r.finishedAt) add('durationSec', (Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000);
    const u = r.usage;
    if (!u) continue;
    t.withData++;
    add('inputTokens', u.inputTokens);
    add('outputTokens', u.outputTokens);
    add('cacheCreationTokens', u.cacheCreationTokens);
    add('cacheReadTokens', u.cacheReadTokens);
    add('requests', u.requests);
    add('costUsd', u.costUsd);
  }
  return t;
}
