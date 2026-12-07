// Production projects: one shared working directory per project, isolated from everything else.
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { dirsOverlap, normalizeDirForCompare } from '@agent-hub/shared';

export interface WorkdirCheck {
  /** Runner workspace root (contains repos/, worktrees/, projects/). */
  workspace: string;
  /** Directories of the other projects known to the hub. */
  otherProjectDirs: string[];
}

/** Resolve symlinks/junctions for the longest existing prefix, so checks see the real location. */
function realish(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(cur.slice(up.length).replace(/^[\\/]/, ''));
    cur = up;
  }
  try {
    cur = realpathSync.native(cur);
  } catch {
    /* keep as is */
  }
  return rest.length ? join(cur, ...rest) : cur;
}

/**
 * Throw if `dir` is unsafe as a project working directory:
 * filesystem roots, the user's home directory itself, the runner's own workspace folders,
 * or a directory overlapping (equal / parent / child) another project's directory.
 */
export function assertSafeWorkdir(dir: string, c: WorkdirCheck): string {
  if (!dir.trim()) throw new Error('путь к рабочей папке пуст');
  const abs = realish(dir);
  const same = (a: string, b: string) => normalizeDirForCompare(a) === normalizeDirForCompare(b);
  if (same(abs, parse(abs).root)) throw new Error(`${abs}: корень диска нельзя использовать как рабочую папку`);
  if (same(abs, homedir())) throw new Error(`${abs}: домашнюю папку целиком нельзя использовать — укажите отдельную подпапку`);
  const ws = realish(c.workspace);
  for (const reserved of [ws, join(ws, 'repos'), join(ws, 'worktrees'), join(ws, 'projects')]) {
    if (same(abs, reserved)) throw new Error(`${abs}: служебная папка runner’а`);
  }
  // Inside the workspace only projects/<name> is allowed for production work.
  if (dirsOverlap(abs, ws) && !normalizeDirForCompare(abs).startsWith(normalizeDirForCompare(join(ws, 'projects')) + '/')) {
    throw new Error(`${abs}: пересекается с рабочей папкой runner’а (${ws})`);
  }
  for (const other of c.otherProjectDirs) {
    if (other && dirsOverlap(abs, realish(other))) throw new Error(`${abs}: пересекается с папкой другого проекта (${other})`);
  }
  if (existsSync(abs) && !statSync(abs).isDirectory()) throw new Error(`${abs}: это файл, а не папка`);
  return abs;
}

/** Create the directory if needed (after the safety check). */
export function ensureWorkdir(dir: string, c: WorkdirCheck): string {
  const abs = assertSafeWorkdir(dir, c);
  mkdirSync(abs, { recursive: true });
  return abs;
}
