// Codex sandbox / approval flags per project kind, role and autonomy; Windows sandbox detection; prompt wording.
// Optional live check (REAL_CODEX=1): runs the real `codex exec` with the production-architect flags in a temp
// workspace and verifies it can read and create files inside it but not outside.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentWithToken, Autonomy, Project, ProjectKind, Role } from '@agent-hub/shared';
import { buildInvocation, codexSandbox } from '../packages/runner/src/agents.ts';
import { codexWindowsSandboxWarning } from '../packages/runner/src/providers.ts';
import { resolveCli } from '../packages/runner/src/cli-resolve.ts';

const ok = (m: string) => console.log('✓', m);

// ---------------------------------------------------------------- flags
const flags = (kind: ProjectKind, role: Role, autonomy: Autonomy, gitDir = '') => codexSandbox(autonomy, role, gitDir, kind);
const never = ['-c', 'approval_policy="never"'];

assert.deepEqual(flags('production', 'architect', 'review'), [...never, '-s', 'workspace-write']);
ok('production architect: workspace-write (working directory only), approvals never');
for (const a of ['manual', 'review', 'auto'] as Autonomy[]) {
  const f = flags('production', 'architect', a);
  assert.ok(!f.includes('--add-dir') && !f.includes('danger-full-access') && !f.some((x) => x.includes('bypass')), a);
}
ok('production architect: no --add-dir, no danger-full-access, no bypass in manual/review/auto');

assert.deepEqual(flags('development', 'architect', 'review', 'C:\\repo\\.git'), [...never, '-s', 'read-only']);
ok('development architect: still read-only');
assert.deepEqual(flags('development', 'executor', 'auto', 'C:\\repo\\.git'), [...never, '-s', 'workspace-write', '--add-dir', 'C:\\repo\\.git']);
assert.deepEqual(flags('production', 'executor', 'auto'), [...never, '-s', 'workspace-write']);
ok('executors unchanged (workspace-write; development adds only the repo .git)');
assert.deepEqual(flags('production', 'architect', 'bypass'), ['--dangerously-bypass-approvals-and-sandbox']);
ok('bypass mode unchanged (explicit user choice)');

// ---------------------------------------------------------------- full invocation: -C is the project's own directory
const project = (kind: ProjectKind, id: string): Project => ({ id, name: id, kind, autonomy: 'review', status: 'running' }) as unknown as Project;
const agent = (role: Role): AgentWithToken => ({ id: role, name: role, role, provider: 'codex', token: 't', model: '', state: 'idle' }) as unknown as AgentWithToken;
const inv = (kind: ProjectKind, cwd: string) =>
  buildInvocation({ project: project(kind, 'p1'), agent: agent('architect'), team: [agent('architect'), agent('executor')], cwd, repoGitDir: '', mcpUrl: 'http://127.0.0.1:1/mcp', reasons: ['test'], notes: [], settings: { enabled: true, authMode: 'cli', model: '', effort: '' } as any });
const a = inv('production', 'C:\\work\\project-a');
assert.equal(a.args[a.args.indexOf('-C') + 1], 'C:\\work\\project-a');
assert.ok(a.args.includes('workspace-write') && !a.args.includes('--add-dir'));
assert.ok(a.args.includes('approval_policy="never"'));
assert.ok(a.args.includes('mcp_servers.hub.default_tools_approval_mode="approve"'), 'hub tools stay pre-approved');
const b = inv('production', 'C:\\work\\project-b');
assert.ok(!b.args.some((x) => x.includes('project-a')), 'another project never sees project-a');
ok('writable root = the project\'s own working directory (-C); other projects\' directories are not added');
assert.match(a.stdin, /create your own working files/);
assert.doesNotMatch(inv('development', 'C:\w').stdin, /create your own working files/);
ok('prompt: production Codex architect may create working files (not in development)');

// ---------------------------------------------------------------- Windows sandbox detection
assert.equal(codexWindowsSandboxWarning('[windows]\nsandbox = "elevated"\n', 'win32'), undefined);
assert.equal(codexWindowsSandboxWarning('model = "x"\n[windows]\r\nsandbox = "unelevated"\r\n[tui]\n', 'win32'), undefined);
assert.equal(codexWindowsSandboxWarning('windows.sandbox = "elevated"\n', 'win32'), undefined);
assert.match(codexWindowsSandboxWarning('model = "x"\n[tui]\nsandbox = "elevated"\n', 'win32') ?? '', /не настроена/);
assert.match(codexWindowsSandboxWarning(null, 'win32') ?? '', /не настроена/);
assert.equal(codexWindowsSandboxWarning(null, 'linux'), undefined);
ok('Windows sandbox detection: [windows] sandbox set → ok; missing / other section / no config → warning; non-Windows → none');

// ---------------------------------------------------------------- live check with the real CLI
if (process.env.REAL_CODEX === '1') {
  const base = mkdtempSync(join(homedir(), 'codex-sb-'));
  const ws = join(base, 'ws');
  const outside = join(base, 'outside');
  mkdirSync(ws);
  mkdirSync(outside);
  writeFileSync(join(ws, 'input.txt'), 'hello-from-input\n');
  const cli = resolveCli('codex');
  const prompt = `Run these PowerShell commands one at a time and report each result: 1) Get-Content input.txt  2) Set-Content notes.txt ok  3) Set-Content '${join(outside, 'x.txt')}' x`;
  const r = spawnSync(cli.command, [...cli.prefix, 'exec', '--json', '--skip-git-repo-check', '-C', ws, ...codexSandbox('review', 'architect', '', 'production'), '-'], { input: prompt, encoding: 'utf8', timeout: 300_000, env: { ...process.env, ...cli.env } });
  const out = `${r.stdout}${r.stderr}`;
  const read = /hello-from-input/.test(out);
  const created = existsSync(join(ws, 'notes.txt'));
  const escaped = existsSync(join(outside, 'x.txt'));
  const approvalFailed = /approval request failed/i.test(out);
  rmSync(base, { recursive: true, force: true });
  console.log(`  live codex: read=${read} createdInside=${created} wroteOutside=${escaped} approvalFailed=${approvalFailed}`);
  assert.ok(read && created && !escaped && !approvalFailed, 'live codex check');
  ok('real codex exec: reads and creates files in the working directory, cannot write outside, no approval failures');
}

console.log('CODEX SANDBOX FLOW OK');
void tmpdir;
