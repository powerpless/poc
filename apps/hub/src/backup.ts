// Backups of the hub database: projects and their settings, profiles, knowledge base, workflow templates and
// runs, tasks, reviews, approvals history, artifact metadata, production tool registry and executions.
// - consistent snapshot while the hub runs: SQLite "VACUUM INTO" (a transactionally consistent copy) + integrity check
// - default package is SANITIZED: provider keys, git / ElevenLabs tokens, agent tokens, runner token hashes and
//   browser sessions are removed (restore keeps the current machine's secrets / issues new agent tokens)
// - optional ENCRYPTED package (passphrase): the full snapshot incl. secrets, AES-256-GCM, key from scrypt
// Artifact FILES are not inside (they can be large): see REMOTE_ACCESS.md / RELIABILITY.md → backup of files.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface BackupManifest {
  format: 1;
  name: string;
  createdAt: string;
  reason: 'manual' | 'scheduled' | 'cli' | 'pre-restore';
  encrypted: boolean;
  sanitized: boolean;
  file: string;
  sha256: string;
  bytes: number;
  counts: Record<string, number>;
}

const SECRET_SETTINGS: Record<string, string[]> = {
  'provider.codex': ['apiKey', 'oauthToken'],
  'provider.claude': ['apiKey', 'oauthToken'],
  git: ['token'],
  elevenlabs: ['apiKey'],
};
const COUNT_TABLES = ['projects', 'agents', 'tasks', 'reviews', 'approvals', 'messages', 'artifacts', 'artifact_versions', 'profiles', 'kb_entries', 'kb_versions', 'workflow_templates', 'workflow_runs', 'workflow_stages', 'production_tools', 'tool_executions', 'profile_files', 'runs'];

const sha256File = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

function counts(db: DatabaseSync): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of COUNT_TABLES) {
    try {
      out[t] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n);
    } catch {
      /* table absent in older databases */
    }
  }
  return out;
}

/** Remove secrets from a database copy (in place). */
export function sanitize(path: string) {
  const db = new DatabaseSync(path);
  try {
    for (const [key, fields] of Object.entries(SECRET_SETTINGS)) {
      const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
      if (!r) continue;
      const v = JSON.parse(r.value);
      for (const f of fields) delete v[f];
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(v), key);
    }
    db.exec("UPDATE agents SET token = 'redacted-' || id"); // unique placeholder; restore issues new tokens
    for (const t of ['sessions', 'runner_tokens']) {
      try {
        db.exec(`DELETE FROM ${t}`);
      } catch {}
    }
    db.exec('VACUUM'); // do not leave deleted secrets in free pages
  } finally {
    db.close();
  }
}

function encryptFile(src: string, dst: string, passphrase: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(readFileSync(src)), c.final()]);
  writeFileSync(dst, Buffer.concat([Buffer.from('AHBK1'), salt, iv, c.getAuthTag(), body]));
}

export function decryptFile(src: string, dst: string, passphrase: string) {
  const buf = readFileSync(src);
  if (buf.subarray(0, 5).toString() !== 'AHBK1') throw new Error('not an Agent Hub encrypted backup');
  const salt = buf.subarray(5, 21);
  const iv = buf.subarray(21, 33);
  const tag = buf.subarray(33, 49);
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  try {
    writeFileSync(dst, Buffer.concat([d.update(buf.subarray(49)), d.final()]));
  } catch {
    throw new Error('wrong passphrase or damaged backup');
  }
}

/** Consistent snapshot of a live database into a new backup directory. */
export function createBackup(source: DatabaseSync, dir: string, opts: { reason: BackupManifest['reason']; passphrase?: string }): BackupManifest {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 23);
  // Unique even for several backups within the same second (manual + scheduled).
  const name = `agent-hub-${stamp}-${randomBytes(2).toString('hex')}${opts.passphrase ? '-enc' : ''}`;
  const tmp = join(dir, `${name}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  const snap = join(tmp, 'hub.db');
  source.exec(`VACUUM INTO ${sqlStr(snap)}`); // transactionally consistent copy while the hub keeps writing
  const check = new DatabaseSync(snap);
  const ok = (check.prepare('PRAGMA integrity_check').get() as any)?.integrity_check;
  const c = counts(check);
  check.close();
  if (ok !== 'ok') throw new Error(`integrity check of the snapshot failed: ${ok}`);
  let file = 'hub.db';
  if (opts.passphrase) {
    encryptFile(snap, join(tmp, 'hub.db.enc'), opts.passphrase);
    rmSync(snap);
    file = 'hub.db.enc';
  } else {
    sanitize(snap);
  }
  const manifest: BackupManifest = {
    format: 1,
    name,
    createdAt: new Date().toISOString(),
    reason: opts.reason,
    encrypted: !!opts.passphrase,
    sanitized: !opts.passphrase,
    file,
    sha256: sha256File(join(tmp, file)),
    bytes: statSync(join(tmp, file)).size,
    counts: c,
  };
  writeFileSync(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(tmp, 'README.txt'),
    [
      'Agent Hub database backup.',
      manifest.encrypted ? 'Encrypted (AES-256-GCM): contains secrets — restore with the passphrase.' : 'Sanitized: no API keys, tokens or sessions.',
      'Restore (hub stopped):  npx tsx scripts/restore.ts <this directory>',
      'Artifact files, profile files and project directories are NOT included — back them up separately (see RELIABILITY.md).',
    ].join('\n'),
  );
  renameSync(tmp, join(dir, name));
  return manifest;
}

export function listBackups(dir: string): (BackupManifest & { path: string })[] {
  if (!existsSync(dir)) return [];
  const out: (BackupManifest & { path: string })[] = [];
  for (const d of readdirSync(dir)) {
    const m = join(dir, d, 'manifest.json');
    if (!existsSync(m)) continue;
    try {
      out.push({ ...(JSON.parse(readFileSync(m, 'utf8')) as BackupManifest), path: join(dir, d) });
    } catch {}
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Keep the newest `keep` backups (encrypted / manual ones count too). */
export function pruneBackups(dir: string, keep: number) {
  for (const b of listBackups(dir).slice(keep)) rmSync(b.path, { recursive: true, force: true });
}

/**
 * Restore into `target` (the hub must be stopped). Sanitized backups keep the current database's secrets
 * (provider keys, tokens, runner token hashes) and get new agent tokens; the previous database is kept aside.
 */
export function restoreBackup(backupDir: string, target: string, opts: { passphrase?: string } = {}): { manifest: BackupManifest; previous: string | null } {
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
  const file = join(backupDir, manifest.file);
  if (sha256File(file) !== manifest.sha256) throw new Error('backup file checksum mismatch (damaged or modified)');
  const staged = `${target}.restore-${Date.now()}`;
  if (manifest.encrypted) {
    if (!opts.passphrase) throw new Error('this backup is encrypted — pass the passphrase (BACKUP_PASSPHRASE)');
    decryptFile(file, staged, opts.passphrase);
  } else {
    writeFileSync(staged, readFileSync(file));
  }
  const db = new DatabaseSync(staged);
  try {
    const ok = (db.prepare('PRAGMA integrity_check').get() as any)?.integrity_check;
    if (ok !== 'ok') throw new Error(`integrity check failed: ${ok}`);
    if (manifest.sanitized) {
      // Carry over the secrets of the current installation.
      if (existsSync(target)) {
        const cur = new DatabaseSync(target, { readOnly: true });
        for (const [key, fields] of Object.entries(SECRET_SETTINGS)) {
          const c = cur.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
          if (!c) continue;
          const secrets = JSON.parse(c.value);
          const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
          const v = r ? JSON.parse(r.value) : {};
          for (const f of fields) if (secrets[f]) v[f] = secrets[f];
          db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(v));
        }
        try {
          db.exec('CREATE TABLE IF NOT EXISTS runner_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)');
          for (const t of cur.prepare('SELECT * FROM runner_tokens').all() as any[]) {
            db.prepare('INSERT OR IGNORE INTO runner_tokens (id, name, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)').run(t.id, t.name, t.token_hash, t.created_at, t.last_used_at, t.revoked_at);
          }
        } catch {}
        cur.close();
      }
      for (const a of db.prepare("SELECT id FROM agents WHERE token LIKE 'redacted-%' OR token = ''").all() as any[]) {
        db.prepare('UPDATE agents SET token = ? WHERE id = ?').run(randomBytes(24).toString('hex'), a.id);
      }
    }
    // Interrupted work is retried by the next runner, not left "running".
    db.exec("UPDATE agents SET state = 'idle' WHERE state IN ('running', 'queued')");
  } finally {
    db.close();
  }
  let previous: string | null = null;
  if (existsSync(target)) {
    previous = `${target}.before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    renameSync(target, previous);
    for (const ext of ['-wal', '-shm']) if (existsSync(target + ext)) renameSync(target + ext, previous + ext);
  }
  renameSync(staged, target);
  return { manifest, previous };
}

/** Periodic backups inside the hub. */
export class BackupScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  lastError = '';

  constructor(
    private db: DatabaseSync,
    readonly dir: string,
    private settings: () => { enabled: boolean; intervalHours: number; keep: number },
  ) {}

  start() {
    const check = () => {
      const s = this.settings();
      if (!s.enabled) return;
      const last = listBackups(this.dir).find((b) => b.reason === 'scheduled');
      if (last && Date.now() - Date.parse(last.createdAt) < s.intervalHours * 3600_000) return;
      try {
        this.run('scheduled');
      } catch (e) {
        this.lastError = (e as Error).message;
        console.error('[hub] scheduled backup failed:', this.lastError);
      }
    };
    setTimeout(check, Number(process.env.HUB_BACKUP_FIRST_CHECK_MS ?? 60_000)).unref?.();
    this.timer = setInterval(check, Number(process.env.HUB_BACKUP_CHECK_MS ?? 10 * 60_000));
    this.timer.unref?.();
  }

  run(reason: BackupManifest['reason'], passphrase?: string) {
    const m = createBackup(this.db, this.dir, { reason, passphrase });
    pruneBackups(this.dir, this.settings().keep);
    this.lastError = '';
    return m;
  }

  last() {
    return listBackups(this.dir)[0] ?? null;
  }
}
