import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GitSettings } from '@agent-hub/shared';

export interface GitResult {
  ok: boolean;
  out: string;
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 10 * 60_000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: env ?? process.env, maxBuffer: 20 * 1024 * 1024, windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        resolve({ ok: !err, out: `${stdout}${stderr}`.trim() });
      },
    );
  });
}

async function must(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const r = await git(cwd, args, env);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${r.out}`);
  return r.out;
}

// ------------------------------------------------------------ identity/auth

let AUTHOR = ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@localhost'];

/** Identity used for commits made by the runner itself (initial commit, merges, auto-commits). */
export function setAuthor(name: string, email: string) {
  AUTHOR = ['-c', `user.name=${name || 'agent-hub'}`, '-c', `user.email=${email || 'agent-hub@localhost'}`];
}

/** Env vars giving agent CLIs the same commit identity (works even without a global git config). */
export function authorEnv(g: GitSettings): Record<string, string> {
  const name = g.authorName || 'agent-hub';
  const email = g.authorEmail || 'agent-hub@localhost';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/**
 * Environment for network git operations against `url`.
 * The token goes in via GIT_CONFIG_* env vars as an HTTP auth header scoped to the remote's origin, so it
 * never appears in process arguments, the remote URL, or .git/config. Without a token, the machine's own
 * credentials (Git Credential Manager, SSH keys) are used.
 */
export function remoteEnv(url: string, g: GitSettings): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (g.token && /^https?:\/\//i.test(url)) {
    const origin = new URL(url).origin;
    const basic = Buffer.from(`${g.username || 'x-access-token'}:${g.token}`).toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = `http.${origin}/.extraheader`;
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

/** Strip credentials embedded in a URL before showing it anywhere. */
export const redactUrl = (s: string) => s.replace(/(https?:\/\/)[^@/\s]+@/gi, '$1***@');

// -------------------------------------------------------------- repo setup

/** Create a fresh repository with an initial commit. */
export async function initRepo(path: string, base: string) {
  mkdirSync(path, { recursive: true });
  if (!existsSync(join(path, '.git'))) {
    await must(path, ['init', '-b', base]);
    await must(path, [...AUTHOR, 'commit', '--allow-empty', '-m', 'Initial commit (agent-hub)']);
  }
}

/**
 * Clone a remote and make sure `base` exists locally. Returns the base branch actually used:
 * if the requested one does not exist on the remote, the remote's default branch is used instead.
 */
export async function cloneRepo(url: string, path: string, base: string, g: GitSettings): Promise<{ base: string; note: string }> {
  if (existsSync(path) && readdirSync(path).length) throw new Error(`папка ${path} уже существует и не пуста`);
  mkdirSync(join(path, '..'), { recursive: true });
  const env = remoteEnv(url, g);
  const r = await git(join(path, '..'), ['clone', '--no-recurse-submodules', '--', url, path], env, 30 * 60_000);
  if (!r.ok) throw new Error(`не удалось клонировать ${redactUrl(url)}:\n${redactUrl(r.out).slice(0, 1500)}`);

  // Empty remote: HEAD is unborn — start the base branch with an initial commit.
  if (!(await git(path, ['rev-parse', '--verify', 'HEAD'])).ok) {
    await must(path, ['symbolic-ref', 'HEAD', `refs/heads/${base}`]);
    await must(path, [...AUTHOR, 'commit', '--allow-empty', '-m', 'Initial commit (agent-hub)']);
    return { base, note: 'удалённый репозиторий пуст — создан первый коммит' };
  }
  if ((await git(path, ['rev-parse', '--verify', `refs/heads/${base}`])).ok) {
    await must(path, ['checkout', base]);
    return { base, note: '' };
  }
  if ((await git(path, ['rev-parse', '--verify', `refs/remotes/origin/${base}`])).ok) {
    await must(path, ['checkout', '-b', base, '--track', `origin/${base}`]);
    return { base, note: '' };
  }
  const current = (await must(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  return { base: current, note: `ветки "${base}" нет в удалённом репозитории — используется "${current}"` };
}

/** Ensure the repo exists and has the base branch with at least one commit. */
export async function checkRepo(path: string, base: string) {
  if (!existsSync(join(path, '.git'))) throw new Error(`${path} is not a git repository`);
  const head = await git(path, ['rev-parse', '--verify', base]);
  if (!head.ok) throw new Error(`base branch "${base}" not found in ${path}`);
}

export async function originUrl(repo: string): Promise<string | null> {
  const r = await git(repo, ['remote', 'get-url', 'origin']);
  return r.ok && r.out ? r.out : null;
}

// ------------------------------------------------------------------ remote

/** Is the main checkout on `base` and clean? Returns a reason if not. */
async function baseCheckoutProblem(repo: string, base: string): Promise<string | null> {
  const head = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.out !== base) return `в ${repo} открыта ветка "${head.out}", ожидалась "${base}"`;
  const dirty = await git(repo, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty.out) return `в ${repo} есть незакоммиченные изменения`;
  return null;
}

/** Fetch origin and bring local base up to date with origin/base (fast-forward, else merge). */
export async function pullBase(repo: string, base: string, g: GitSettings): Promise<GitResult> {
  const url = await originUrl(repo);
  if (!url) return { ok: false, out: 'у репозитория нет remote "origin"' };
  const env = remoteEnv(url, g);
  const f = await git(repo, ['fetch', '--prune', 'origin'], env);
  if (!f.ok) return { ok: false, out: `fetch не удался:\n${redactUrl(f.out).slice(0, 1500)}` };
  if (!(await git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${base}`])).ok) {
    return { ok: true, out: `ветки ${base} в origin ещё нет` };
  }
  const behind = (await git(repo, ['rev-list', '--count', `${base}..origin/${base}`])).out.trim();
  if (behind === '0') return { ok: true, out: 'уже актуально' };
  const problem = await baseCheckoutProblem(repo, base);
  if (problem) return { ok: false, out: `не могу обновить ${base}: ${problem}` };
  const ff = await git(repo, ['merge', '--ff-only', `origin/${base}`]);
  if (ff.ok) return { ok: true, out: `получено коммитов: ${behind}` };
  const m = await git(repo, [...AUTHOR, 'merge', '--no-edit', `origin/${base}`]);
  if (m.ok) return { ok: true, out: `получено коммитов: ${behind} (слито с локальными изменениями)` };
  await git(repo, ['merge', '--abort']);
  return { ok: false, out: `конфликт при слиянии origin/${base} в ${base}:\n${m.out.slice(0, 1500)}` };
}

/** Push base to origin; if rejected because the remote moved, pull and retry once. */
export async function pushBase(repo: string, base: string, g: GitSettings): Promise<GitResult> {
  const url = await originUrl(repo);
  if (!url) return { ok: false, out: 'у репозитория нет remote "origin"' };
  const env = remoteEnv(url, g);
  let r = await git(repo, ['push', 'origin', `refs/heads/${base}:refs/heads/${base}`], env);
  if (!r.ok && /rejected|fetch first|non-fast-forward/i.test(r.out)) {
    const pulled = await pullBase(repo, base, g);
    if (!pulled.ok) return { ok: false, out: `push отклонён, а обновиться не удалось: ${pulled.out}` };
    r = await git(repo, ['push', 'origin', `refs/heads/${base}:refs/heads/${base}`], env);
  }
  return { ok: r.ok, out: r.ok ? `отправлено в ${redactUrl(url)} (${base})` : `push не удался:\n${redactUrl(r.out).slice(0, 1500)}` };
}

// --------------------------------------------------------------- worktrees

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
  const problem = await baseCheckoutProblem(repo, base);
  // Never switch branches or touch uncommitted work in the user's checkout.
  if (problem) return { ok: false, out: `Слияние невозможно: ${problem}.` };
  const r = await git(repo, [...AUTHOR, 'merge', '--no-ff', '-m', message, branch]);
  if (!r.ok) await git(repo, ['merge', '--abort']);
  const log = r.ok ? (await git(repo, ['log', '--oneline', '-1'])).out : '';
  return { ok: r.ok, out: r.ok ? log : r.out.slice(0, 2000) };
}
