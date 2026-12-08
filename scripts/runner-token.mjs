#!/usr/bin/env node
// Issue a runner token (migration away from the shared admin token).
//   node scripts/runner-token.mjs [--name workstation] [--print-only]
// - generates a random token, stores only its SHA-256 in the hub database (runner_tokens);
// - unless --print-only: backs up .env, sets RUNNER_TOKEN=<token> and comments out HUB_TOKEN / HUB_RUNNER_TOKEN
//   (old shared-token settings). The admin token is untouched.
// Works while the hub is running (SQLite WAL); restart the runner afterwards.
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const ENV = args.includes('--env') ? resolve(args[args.indexOf('--env') + 1]) : join(ROOT, '.env');
const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : 'workstation';
const printOnly = args.includes('--print-only');

const envText = existsSync(ENV) ? readFileSync(ENV, 'utf8') : '';
const envVal = (k) =>
  process.env[k] ??
  envText
    .split(/\r?\n/)
    .map((l) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l))
    .find((m) => m && m[1] === k)?.[2];
const dbPath = resolve(ROOT, String(envVal('HUB_DB_PATH') ?? './data/hub.db'));
mkdirSync(dirname(dbPath), { recursive: true });

const token = 'rnr_' + randomBytes(32).toString('base64url');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');
db.exec(`CREATE TABLE IF NOT EXISTS runner_tokens (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`);
db.prepare('INSERT INTO runner_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(
  randomBytes(6).toString('hex'),
  name,
  createHash('sha256').update(token).digest('hex'),
  new Date().toISOString(),
);
db.close();

if (printOnly) {
  console.log(`Runner token issued (${name}). Put it into the runner's environment as RUNNER_TOKEN:\n${token}`);
  process.exit(0);
}

const backup = `${ENV}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
if (existsSync(ENV)) copyFileSync(ENV, backup);
const out = [];
let set = false;
for (const line of envText.split(/\r?\n/)) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
  if (m && (m[1] === 'HUB_TOKEN' || m[1] === 'HUB_RUNNER_TOKEN')) {
    out.push(`# ${m[1]}=… (removed: the runner now uses its own RUNNER_TOKEN)`);
    continue;
  }
  if (m && m[1] === 'RUNNER_TOKEN') {
    out.push(`RUNNER_TOKEN=${token}`);
    set = true;
    continue;
  }
  out.push(line);
}
if (!set) out.push('', '# Runner token issued by the hub (only its SHA-256 is stored in the database)', `RUNNER_TOKEN=${token}`);
writeFileSync(ENV, out.join('\n').replace(/\n{3,}/g, '\n\n'));
console.log(`Runner token issued (${name}) and written to .env as RUNNER_TOKEN.`);
if (existsSync(backup)) console.log(`Backup of the previous .env: ${backup}`);
console.log('Restart the runner (and the hub, if it used HUB_RUNNER_TOKEN) to apply.');
