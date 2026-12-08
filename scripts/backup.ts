// Database backup from the command line (works while the hub runs — consistent snapshot — or when it is stopped).
//   npx tsx scripts/backup.ts [--dir data/backups] [--encrypt]      (passphrase: BACKUP_PASSPHRASE env)
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { createBackup, pruneBackups } from '../apps/hub/src/backup.ts';

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const dbPath = resolve(process.env.HUB_DB_PATH ?? './data/hub.db');
const dir = resolve(opt('dir') ?? process.env.HUB_BACKUP_DIR ?? join(dirname(dbPath), 'backups'));
const encrypt = args.includes('--encrypt');
if (!existsSync(dbPath)) {
  console.error(`database not found: ${dbPath}`);
  process.exit(1);
}
const passphrase = encrypt ? process.env.BACKUP_PASSPHRASE : undefined;
if (encrypt && (!passphrase || passphrase.length < 12)) {
  console.error('--encrypt needs BACKUP_PASSPHRASE (at least 12 characters) in the environment');
  process.exit(1);
}
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 10000');
const m = createBackup(db, dir, { reason: 'cli', passphrase });
db.close();
if (opt('keep')) pruneBackups(dir, Number(opt('keep')));
console.log(`backup: ${join(dir, m.name)}`);
console.log(`  ${m.encrypted ? 'encrypted (contains secrets)' : 'sanitized (no secrets)'} · ${(m.bytes / 1048576).toFixed(1)} MB · sha256 ${m.sha256.slice(0, 16)}…`);
console.log(`  ${Object.entries(m.counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
