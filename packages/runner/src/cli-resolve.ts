// Locate a CLI on Windows without going through a shell.
// `spawn('codex')` without a shell only finds .exe/.com. CLIs installed with `npm i -g` are .cmd shims
// (e.g. %APPDATA%\npm\codex.cmd); running them would need cmd.exe and its quoting rules. Instead the shim is
// read and the JavaScript entry point it wraps is run with node directly — arguments stay separate argv entries.
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export interface ResolvedCommand {
  command: string;
  /** Arguments to put before the caller's own (e.g. the script for node). */
  prefix: string[];
  /** Extra environment (Electron's own binary as node). */
  env?: Record<string, string>;
}

const cache = new Map<string, ResolvedCommand>();

function searchDirs(): string[] {
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
  // Usual install locations even if PATH of this process is stale (app started before the CLI was installed).
  const extra = [
    process.env.APPDATA && join(process.env.APPDATA, 'npm'),
    process.env.USERPROFILE && join(process.env.USERPROFILE, '.local', 'bin'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'nodejs'),
  ].filter(Boolean) as string[];
  return [...dirs, ...extra.filter((d) => !dirs.includes(d))];
}

function findNode(shimDir: string): ResolvedCommand | null {
  if (existsSync(join(shimDir, 'node.exe'))) return { command: join(shimDir, 'node.exe'), prefix: [] };
  for (const d of searchDirs()) if (existsSync(join(d, 'node.exe'))) return { command: join(d, 'node.exe'), prefix: [] };
  // Inside the desktop app Electron's own binary can act as node.
  if (process.versions.electron) return { command: process.execPath, prefix: [], env: { ELECTRON_RUN_AS_NODE: '1' } };
  return null;
}

/** How to start `cmd` (codex / claude / …) on this machine. Non-Windows: unchanged. */
export function resolveCli(cmd: string): ResolvedCommand {
  if (process.platform !== 'win32' || isAbsolute(cmd) || /[\\/]/.test(cmd)) return { command: cmd, prefix: [] };
  const hit = cache.get(cmd);
  if (hit) return hit;
  let result: ResolvedCommand = { command: cmd, prefix: [] };
  for (const dir of searchDirs()) {
    const exe = join(dir, `${cmd}.exe`);
    if (existsSync(exe)) {
      result = { command: exe, prefix: [] };
      break;
    }
    const shim = join(dir, `${cmd}.cmd`);
    if (existsSync(shim)) {
      // npm cmd-shim: … "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
      const text = readFileSync(shim, 'utf8');
      const m = /"%~?dp0%?\\([^"]+\.(?:js|cjs|mjs))"/i.exec(text);
      const node = m && findNode(dir);
      if (m && node && existsSync(join(dir, m[1]))) {
        result = { ...node, prefix: [join(dir, m[1])] };
        break;
      }
    }
  }
  // Cache only successful lookups: the CLI may be installed while the app runs.
  if (result.command !== cmd) cache.set(cmd, result);
  return result;
}
