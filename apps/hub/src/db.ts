import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      repo_path TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main',
      autonomy TEXT NOT NULL DEFAULT 'review',
      status TEXT NOT NULL DEFAULT 'paused',
      max_runs INTEGER NOT NULL DEFAULT 60,
      run_count INTEGER NOT NULL DEFAULT 0,
      max_iterations INTEGER NOT NULL DEFAULT 3,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      role TEXT NOT NULL,
      model TEXT,
      token TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL DEFAULT 'idle',
      last_run_at TEXT,
      inbox_cursor INTEGER NOT NULL DEFAULT 0,
      UNIQUE(project_id, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      assignee TEXT,
      created_by TEXT NOT NULL,
      iterations INTEGER NOT NULL DEFAULT 0,
      review_notes TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      sender TEXT NOT NULL,
      recipient TEXT,
      body TEXT NOT NULL,
      task_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_project ON messages(project_id, id);

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      task_id TEXT,
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      response TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent TEXT NOT NULL,
      kind TEXT NOT NULL,
      path TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      voice TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      chars INTEGER NOT NULL DEFAULT 0,
      file TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL,
      created_by TEXT NOT NULL,
      path TEXT NOT NULL,
      latest_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts(project_id, created_at);

    -- Immutable: rows are only ever inserted.
    CREATE TABLE IF NOT EXISTS artifact_versions (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      task_id TEXT,
      author TEXT NOT NULL,
      path TEXT NOT NULL,
      snapshot_path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      stored_on_hub INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(artifact_id, version)
    );
    CREATE INDEX IF NOT EXISTS artifact_versions_sha ON artifact_versions(project_id, sha256);

    -- Structured reviews (one per review decision). Immutable once inserted.
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      decision TEXT NOT NULL,
      assessment TEXT NOT NULL DEFAULT '',
      score INTEGER,
      comments TEXT NOT NULL DEFAULT '[]',
      required_changes TEXT NOT NULL DEFAULT '[]',
      iteration INTEGER NOT NULL,
      artifact_versions TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reviews_task ON reviews(project_id, task_id);

    -- Reusable project profiles (domain-agnostic instructions + knowledge base).
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      general_instructions TEXT NOT NULL DEFAULT '',
      architect_instructions TEXT NOT NULL DEFAULT '',
      executor_instructions TEXT NOT NULL DEFAULT '',
      technical_standards TEXT NOT NULL DEFAULT '',
      quality_criteria TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_entries (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      always_include INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- Content is immutable per version; only status moves DRAFT → ACTIVE → DEPRECATED.
    CREATE TABLE IF NOT EXISTS kb_versions (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      category TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'all',
      tags TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      author TEXT NOT NULL,
      origin TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      rationale TEXT NOT NULL DEFAULT '',
      sources TEXT NOT NULL DEFAULT '[]',
      project_id TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(entry_id, version)
    );
    CREATE INDEX IF NOT EXISTS kb_versions_profile ON kb_versions(profile_id, status);

    CREATE TABLE IF NOT EXISTS profile_files (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      entry_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Workflow templates (sequential stages as JSON); version increments on every edit.
    CREATE TABLE IF NOT EXISTS workflow_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      stages TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      builtin_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- A workflow run of a project, with a frozen copy of the template's stages.
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      template_id TEXT NOT NULL,
      template_name TEXT NOT NULL,
      template_version INTEGER NOT NULL,
      stages_snapshot TEXT NOT NULL,
      status TEXT NOT NULL,
      current_index INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workflow_runs_project ON workflow_runs(project_id, created_at);

    CREATE TABLE IF NOT EXISTS production_tools (
      id TEXT PRIMARY KEY,
      def TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0,
      builtin_rev INTEGER NOT NULL DEFAULT 0,
      user_edited INTEGER NOT NULL DEFAULT 0,
      availability TEXT NOT NULL DEFAULT 'unknown',
      availability_detail TEXT NOT NULL DEFAULT '',
      checked_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tool_executions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tool_id TEXT NOT NULL,
      tool_snapshot TEXT NOT NULL,
      params TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      task_id TEXT,
      stage_id TEXT,
      stage_attempt INTEGER,
      idem_key TEXT NOT NULL,
      status TEXT NOT NULL,
      awaiting_approval INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      register_outputs INTEGER NOT NULL DEFAULT 1,
      progress REAL,
      exit_code INTEGER,
      error TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '',
      log TEXT NOT NULL DEFAULT '',
      outputs TEXT NOT NULL DEFAULT '[]',
      artifacts TEXT NOT NULL DEFAULT '[]',
      stale INTEGER NOT NULL DEFAULT 0,
      queued_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS tool_exec_status ON tool_executions(status, queued_at);
    CREATE INDEX IF NOT EXISTS tool_exec_idem ON tool_executions(project_id, idem_key);

    CREATE TABLE IF NOT EXISTS workflow_stages (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      result_text TEXT NOT NULL DEFAULT '',
      output_versions TEXT NOT NULL DEFAULT '[]',
      approved_versions TEXT NOT NULL DEFAULT '[]',
      options TEXT NOT NULL DEFAULT '[]',
      chosen_option TEXT,
      comment TEXT NOT NULL DEFAULT '',
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(run_id, idx)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      log TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  migrate(db);
  return db;
}

/** Additive column migrations for databases created by older versions. */
function migrate(db: DatabaseSync) {
  const add = (table: string, column: string, ddl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  };
  add('projects', 'repo_url', "TEXT NOT NULL DEFAULT ''");
  add('projects', 'auto_push', 'INTEGER NOT NULL DEFAULT 0');
  add('messages', 'media_id', 'TEXT');
  // Per-run token usage reported by the CLI (JSON, null = not reported) and the workflow stage at run start.
  add('runs', 'usage', 'TEXT');
  // Automatic returns to an earlier stage made by the AUTOMATIC policy in this run (loop guard).
  add('workflow_runs', 'auto_returns', 'INTEGER NOT NULL DEFAULT 0');
  add('runs', 'stage_id', 'TEXT');
  // Artifact versions produced directly for an architect-owned workflow stage (no task).
  add('artifact_versions', 'stage_id', 'TEXT');
  // Editable agent settings. responsibilities NULL = role default; default_role backfilled from role.
  add('agents', 'display_name', "TEXT NOT NULL DEFAULT ''");
  add('agents', 'responsibilities', 'TEXT');
  add('agents', 'instructions', "TEXT NOT NULL DEFAULT ''");
  add('agents', 'default_role', 'TEXT');
  db.exec('UPDATE agents SET default_role = role WHERE default_role IS NULL');
  // Project types: existing projects become 'development' through the column default.
  add('projects', 'kind', "TEXT NOT NULL DEFAULT 'development'");
  // Files the executor reported as a task's result (JSON array of paths relative to the project dir).
  add('tasks', 'deliverables', "TEXT NOT NULL DEFAULT '[]'");
  // Artifact versions bound to a task submission / an acceptance decision (JSON array of ArtifactRef).
  add('tasks', 'artifact_versions', "TEXT NOT NULL DEFAULT '[]'");
  add('approvals', 'artifact_versions', "TEXT NOT NULL DEFAULT '[]'");
  // Review cycle: submission counter (= review iteration) and why a task is paused.
  add('tasks', 'submissions', 'INTEGER NOT NULL DEFAULT 0');
  add('tasks', 'paused_reason', "TEXT NOT NULL DEFAULT ''");
  // Profiles: a project may use one; knowledge approvals point at the proposed KB version.
  add('projects', 'profile_id', 'TEXT');
  add('approvals', 'kb_version_id', 'TEXT');
  // Workflow: tasks belong to a stage; stage approval gates point at their stage.
  add('tasks', 'stage_id', 'TEXT');
  add('approvals', 'stage_id', 'TEXT');
  // Workflow corrections: automatic recovery of STALE dependents; task idempotency per stage attempt.
  add('workflow_templates', 'auto_recover', 'INTEGER NOT NULL DEFAULT 0');
  add('workflow_runs', 'auto_recover', 'INTEGER NOT NULL DEFAULT 0');
  add('workflow_templates', 'builtin_rev', 'INTEGER NOT NULL DEFAULT 1');
  add('workflow_templates', 'user_edited', 'INTEGER NOT NULL DEFAULT 0');
  add('tasks', 'stage_attempt', 'INTEGER');
  add('tasks', 'request_id', 'TEXT');
  add('approvals', 'tool_execution_id', 'TEXT');
  // Reliability: per-agent limits / pauses, technical retries, task duration, failure details.
  add('agents', 'max_runs', 'INTEGER');
  add('agents', 'run_count', 'INTEGER NOT NULL DEFAULT 0');
  add('agents', 'fail_count', 'INTEGER NOT NULL DEFAULT 0');
  add('agents', 'paused_reason', "TEXT NOT NULL DEFAULT ''");
  add('agents', 'pause_kind', "TEXT NOT NULL DEFAULT ''");
  add('agents', 'paused_until', 'TEXT');
  add('agents', 'retry_at', 'TEXT');
  add('projects', 'max_tech_retries', 'INTEGER NOT NULL DEFAULT 3');
  add('projects', 'max_task_minutes', 'INTEGER NOT NULL DEFAULT 0');
  // Stage approval policy (production workflows); existing projects keep manual approvals.
  add('projects', 'approval_policy', "TEXT NOT NULL DEFAULT 'MANUAL'");
  // Who / when closed an approval; automatic = closed by the AUTOMATIC policy, not by the owner.
  add('approvals', 'decided_by', 'TEXT');
  add('approvals', 'decided_at', 'TEXT');
  add('approvals', 'automatic', 'INTEGER NOT NULL DEFAULT 0');
  add('tasks', 'started_at', 'TEXT');
  add('runs', 'failure', 'TEXT');
}
