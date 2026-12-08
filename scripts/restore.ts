// Restore the hub database from a backup directory. STOP THE HUB FIRST (npm run supervisor:stop).
//   npx tsx scripts/restore.ts <backup-dir> [--db data/hub.db] [--force]      (encrypted: BACKUP_PASSPHRASE env)
// The current database is kept as <db>.before-restore-<time>. Sanitized backups keep this machine's secrets
// (provider keys, tokens, runner tokens) and get new agent tokens; users log in again.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { restoreBackup } from '../apps/hub/src/backup.ts';

const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--db');
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
if (!src || !existsSync(resolve(src, 'manifest.json'))) {
  console.error('usage: npx tsx scripts/restore.ts <backup-dir> [--db data/hub.db] [--force]');
  process.exit(2);
}
const target = resolve(opt('db') ?? process.env.HUB_DB_PATH ?? './data/hub.db');
const port = Number(process.env.HUB_PORT ?? 8787);
const running = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false);
if (running && !args.includes('--force')) {
  console.error(`The hub is running on port ${port}. Stop it first (npm run supervisor:stop / Stop-ScheduledTask), then restore.`);
  process.exit(3);
}
const r = restoreBackup(resolve(src), target, { passphrase: process.env.BACKUP_PASSPHRASE });
console.log(`restored ${r.manifest.name} (${r.manifest.createdAt}) → ${target}`);
if (r.previous) console.log(`previous database kept as ${r.previous}`);
console.log(`  ${Object.entries(r.manifest.counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
console.log(r.manifest.sanitized ? 'Sanitized backup: secrets of this machine kept; agents got new tokens; log in again in the browser.' : 'Encrypted backup: secrets restored from the backup.');
