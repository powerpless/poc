// Backup & restore of the hub database: consistent snapshot while writing, sanitized vs encrypted packages,
// rotation, scheduled backups, CLI, restore (refused while the hub runs; secrets of this machine kept).
//   npx tsx scripts/backup-flow.ts
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Runner } from '../packages/runner/src/runner.ts';
import { decryptFile } from '../apps/hub/src/backup.ts';

const PORT = 9000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'bk-admin-' + Math.random().toString(36).slice(2);
const RUNNER_TOKEN = 'bk-runner-' + Math.random().toString(36).slice(2);
const dir = mkdtempSync(join(tmpdir(), 'hub-backup-'));
const DB = join(dir, 'hub.db');
const BK = join(dir, 'backups');
const SECRET = 'sk-ant-backup-secret-0123456789';
const EL = 'el-backup-secret-abcdef0123456';
const GIT = 'ghp_backupSecretToken0123456789';
const PASS = 'correct horse battery staple';

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error('ASSERT: ' + msg);
  console.log('  ✓', msg);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + what);
}
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${path.includes('/api/runner/') ? RUNNER_TOKEN : ADMIN}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
};
const env = { ...process.env, HUB_PORT: String(PORT), HUB_ADMIN_TOKEN: ADMIN, HUB_RUNNER_TOKEN: RUNNER_TOKEN, HUB_DB_PATH: DB, HUB_BACKUP_DIR: BK, HUB_BACKUP_FIRST_CHECK_MS: '1500', HUB_BACKUP_CHECK_MS: '1000', LOG_LEVEL: 'warn' };
let hub: ChildProcess;
const startHub = async () => {
  hub = spawn(process.execPath, ['--import', 'tsx', 'apps/hub/src/index.ts'], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  await until(() => fetch(`${BASE}/api/health`).then((r) => r.ok), 'hub');
};
const stopHub = async () => {
  hub.kill();
  await until(async () => !(await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)), 'hub down', 10_000);
};
const bytesHave = (file: string, s: string) => readFileSync(file).includes(Buffer.from(s));
let runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {} });

try {
  await startHub();
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner');

  // ---- data across the whole model
  await api('PUT', '/api/settings/providers/claude', { apiKey: SECRET });
  await api('PUT', '/api/settings/elevenlabs', { apiKey: EL });
  await api('PUT', '/api/settings/git', { token: GIT });
  const prof = await api('POST', '/api/profiles', { name: 'Канал', description: 'профиль' });
  await api('POST', `/api/profiles/${prof.id}/entries`, { category: 'GUIDELINE', title: 'Тон', body: 'Дружелюбно' });
  const tpl = await api('POST', '/api/workflow-templates', { name: 'Backup WF', stages: [{ key: 'a', name: 'A', requiresApproval: true }] });
  const { project } = await api('POST', '/api/projects', { name: 'Бэкап', kind: 'production', autonomy: 'review', goal: '[noop] backup', profileId: prof.id, workflowTemplateId: tpl.id });
  await until(async () => (await api('GET', `/api/projects/${project.id}`)).project.repoPath, 'workdir');
  await api('POST', `/api/projects/${project.id}/messages`, { to: null, body: 'перед резервной копией' });
  const login = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: ADMIN }) });
  assert(login.ok, 'setup: settings with secrets, profile + KB, template, project with workflow, a browser session');
  const before = await api('GET', `/api/projects/${project.id}`);

  // ---- consistent snapshot while writing
  console.log('\n  backup');
  let writing = true;
  let written = 0;
  const writer = (async () => {
    while (writing) {
      await api('POST', `/api/projects/${project.id}/messages`, { to: null, body: `запись ${written++}` }).catch(() => {});
    }
  })();
  await sleep(300);
  const m = await api('POST', '/api/backups', {});
  writing = false;
  await writer;
  const file = join(BK, m.name, 'hub.db');
  const snap = new DatabaseSync(file, { readOnly: true });
  const integrity = (snap.prepare('PRAGMA integrity_check').get() as any).integrity_check;
  const msgCount = Number((snap.prepare('SELECT COUNT(*) AS n FROM messages').get() as any).n);
  assert(integrity === 'ok' && written > 5 && msgCount > 1, `consistent snapshot while the hub was writing (${written} writes during the backup; integrity ok)`);
  assert(m.counts.projects === 1 && m.counts.profiles === 1 && m.counts.kb_entries === 1 && m.counts.workflow_templates >= 2 && m.counts.workflow_runs === 1 && m.counts.approvals !== undefined && m.counts.artifacts !== undefined, 'manifest: projects, profiles, KB, templates, workflow runs, approvals, artifacts metadata');
  const settingsRows = (snap.prepare('SELECT value FROM settings').all() as any[]).map((r) => r.value).join(' ');
  const agentTok = (snap.prepare('SELECT token FROM agents').all() as any[]).map((r) => r.token);
  const sessions = Number((snap.prepare('SELECT COUNT(*) AS n FROM sessions').get() as any).n);
  snap.close();
  assert(!settingsRows.includes(SECRET) && !settingsRows.includes(EL) && !settingsRows.includes(GIT), 'sanitized: no provider keys, ElevenLabs key or git token in the settings');
  assert(![SECRET, EL, GIT, ADMIN, RUNNER_TOKEN].some((s) => bytesHave(file, s)), 'sanitized: no secret anywhere in the file bytes (free pages vacuumed)');
  assert(agentTok.every((t) => t.startsWith('redacted-')) && sessions === 0, 'sanitized: agent tokens and browser sessions removed');
  assert(m.sha256 && existsSync(join(BK, m.name, 'manifest.json')) && existsSync(join(BK, m.name, 'README.txt')), 'manifest with checksum + README');

  const enc = await api('POST', '/api/backups', { passphrase: PASS });
  const encFile = join(BK, enc.name, 'hub.db.enc');
  assert(enc.encrypted && existsSync(encFile) && ![SECRET, 'SQLite format'].some((s) => bytesHave(encFile, s)), 'encrypted package: unreadable without the passphrase');
  const out = join(dir, 'dec.db');
  let wrong = false;
  try {
    decryptFile(encFile, out, 'wrong passphrase!!');
  } catch {
    wrong = true;
  }
  decryptFile(encFile, out, PASS);
  assert(wrong && bytesHave(out, SECRET), 'wrong passphrase refused; with it the full snapshot (incl. secrets) is recovered');

  // ---- rotation & schedule
  await api('PUT', '/api/settings/backup', { keep: 3, intervalHours: 1, enabled: true });
  for (let i = 0; i < 3; i++) await api('POST', '/api/backups', {});
  const list = (await api('GET', '/api/backups')).backups;
  assert(list.length === 3, 'rotation keeps the configured number of backups');
  await until(async () => (await api('GET', '/api/backups')).backups.some((b: any) => b.reason === 'scheduled'), 'scheduled backup', 20_000);
  assert(true, 'scheduled backup created by the hub');
  const diag = await api('GET', '/api/diagnostics');
  assert(diag.backup.last && !diag.problems.some((p: string) => p.includes('Резервных копий ещё нет')), 'diagnostics show the last backup');
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/backup.ts', '--dir', join(dir, 'cli-backups')], { env, encoding: 'utf8' });
  assert(cli.status === 0 && /sanitized/.test(cli.stdout) && readdirSync(join(dir, 'cli-backups')).length === 1, 'CLI backup works while the hub is running');

  // ---- restore
  console.log('\n  restore');
  const enc2 = await api('POST', '/api/backups', { passphrase: PASS });
  const target = (await api('GET', '/api/backups')).backups.find((b: any) => !b.encrypted).name; // rotation removed older ones
  await api('POST', '/api/projects', { name: 'После копии', kind: 'production', goal: '[noop]' });
  const restoreWhileRunning = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/restore.ts', join(BK, target)], { env, encoding: 'utf8' });
  assert(restoreWhileRunning.status === 3 && /Stop it first/.test(restoreWhileRunning.stderr), 'restore refuses while the hub is running');
  runner.stop();
  await stopHub();
  const restoreEncNoPass = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/restore.ts', join(BK, enc2.name)], { env: { ...env, BACKUP_PASSPHRASE: '' }, encoding: 'utf8' });
  assert(restoreEncNoPass.status !== 0 && /encrypted/.test(restoreEncNoPass.stderr), 'encrypted backup needs the passphrase');
  const res = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/restore.ts', join(BK, target)], { env, encoding: 'utf8' });
  const kept = readdirSync(dir).find((f) => f.startsWith('hub.db.before-restore-') && !f.endsWith('-wal') && !f.endsWith('-shm'));
  assert(/restored/.test(res) && kept, 'restored; the previous database is kept aside');
  await startHub();
  runner = new Runner({ hubUrl: BASE, token: RUNNER_TOKEN, workspace: join(dir, 'ws'), log: () => {} });
  await runner.start();
  await until(async () => (await api('GET', '/api/settings')).runner.online, 'runner after restore');
  const projects = await api('GET', '/api/projects');
  assert(projects.length === 1 && projects[0].id === project.id, 'state of the backup: the project created afterwards is gone');
  const after = await api('GET', `/api/projects/${project.id}`);
  assert(after.workflow?.run.templateName === 'Backup WF' && after.project.profileId === prof.id && after.messages.length >= before.messages.length, 'project, workflow, messages restored');
  assert((await api('GET', '/api/profiles')).some((p: any) => p.id === prof.id) && (await api('GET', '/api/workflow-templates')).some((t: any) => t.id === tpl.id), 'profiles / KB and workflow templates restored');
  const raw = await api('GET', '/api/runner/settings');
  assert(raw.providers.claude.apiKey === SECRET && raw.elevenlabs.apiKey === EL && raw.git.token === GIT, 'secrets of this machine carried over (not taken from the backup)');
  const team = await api('GET', `/api/runner/projects/${project.id}/agents`);
  assert(team.every((a: any) => !a.token.startsWith('redacted-')), 'agents received new tokens');
  const mcp = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${team[0].token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_context', arguments: {} } }) });
  assert(mcp.ok && (await mcp.text()).includes('Бэкап'), 'agents work with the new tokens');
  const oldSession = await fetch(`${BASE}/api/projects`, { headers: { cookie: (login.headers.get('set-cookie') ?? '').split(';')[0] } });
  assert(oldSession.status === 401, 'browser sessions are not restored (log in again)');

  console.log('\nBACKUP FLOW OK');
} catch (e) {
  console.error('\nBACKUP FLOW FAILED:', e);
  process.exitCode = 1;
} finally {
  runner.stop();
  hub?.kill();
  setTimeout(() => process.exit(), 500);
}
