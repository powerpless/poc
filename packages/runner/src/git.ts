import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface GitResult {
  ok: boolean;
  out: string;
}

export function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim() });
    });
  });
}

async function must(cwd: string, args: string[]) {
  const r = await git(cwd, args);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${r.out}`);
  return r.out;
}

const AUTHOR = ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@localhost'];

/** Create a fresh repository with an initial commit. */
export async function initRepo(path: string, base: string) {
  mkdirSync(path, { recursive: true });
  if (!existsSync(join(path, '.git'))) {
    await must(path, ['init', '-b', base]);
    await must(path, [...AUTHOR, 'commit', '--allow-empty', '-m', 'Initial commit (agent-hub)']);
  }
}

/** Ensure the repo exists and has the base branch with at least one commit. */
export async function checkRepo(path: string, base: string) {
  if (!existsSync(join(path, '.git'))) throw new Error(`${path} is not a git repository`);
  const head = await git(path, ['rev-parse', '--verify', base]);
  if (!head.ok) throw new Error(`base branch "${base}" not found in ${path}`);
}

/** One worktree per agent, on branch hub/<agent>, created from base. */
export async function ensureWorktree(repo: string, wtPath: string, branch: string, base: string) {
  if (existsSync(join(wtPath, '.git'))) return;
  await git(repo, ['worktree', 'prune']);
  const exists = (await git(repo, ['rev-parse', '--verify', branch])).ok;
  mkdirSync(join(wtPath, '..'), { recursive: true });
  await must(repo, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, base]);
}

/** Bring the agent branch up to date with base. Returns a note for the agent if it could not. */
export async function syncWithBase(wt: string, base: string): Promise<string | null> {
  await autoCommit(wt, 'WIP: uncommitted changes saved by agent-hub before sync');
  const r = await git(wt, [...AUTHOR, 'merge', '--no-edit', base]);
  if (r.ok) return null;
  await git(wt, ['merge', '--abort']);
  return `Your branch could not be auto-merged with ${base} (conflicts). Run \`git merge ${base}\`, resolve conflicts and commit before continuing.\n${r.out.slice(0, 1500)}`;
}

/** Commit anything the agent left uncommitted so work is never lost. */
export async function autoCommit(wt: string, message: string): Promise<boolean> {
  const status = await git(wt, ['status', '--porcelain']);
  if (!status.ok || !status.out) return false;
  await git(wt, ['add', '-A']);
  return (await git(wt, [...AUTHOR, 'commit', '-m', message])).ok;
}

/** Merge an agent branch into base inside the main repo. */
export async function mergeIntoBase(repo: string, base: string, branch: string, message: string): Promise<GitResult> {
  const head = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.out !== base) {
    // Never switch branches in the user's checkout behind their back.
    return { ok: false, out: `Main repo has "${head.out}" checked out, expected "${base}". Check out ${base} in ${repo}.` };
  }
  const dirty = await git(repo, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty.out) return { ok: false, out: `Main repo ${repo} has uncommitted changes; refusing to merge.\n${dirty.out}` };
  const r = await git(repo, [...AUTHOR, 'merge', '--no-ff', '-m', message, branch]);
  if (!r.ok) await git(repo, ['merge', '--abort']);
  const log = r.ok ? (await git(repo, ['log', '--oneline', '-1'])).out : '';
  return { ok: r.ok, out: r.ok ? log : r.out.slice(0, 2000) };
}
