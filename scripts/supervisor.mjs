#!/usr/bin/env node
// Agent Hub supervisor: keeps the hub, the runner and (optionally) cloudflared running without a browser.
//   node scripts/supervisor.mjs run [--only hub,runner,tunnel]   start and supervise (used by the Windows autostart)
//   node scripts/supervisor.mjs stop                              graceful stop of a running supervisor
//   node scripts/supervisor.mjs status                            component status + health checks
// - crashed processes are restarted with exponential backoff (1 s … 60 s, reset after 60 s of uptime)
// - the hub is health-checked over HTTP; 3 failed checks in a row → restart
// - graceful stop: "shutdown" on the child's stdin (Windows has no SIGTERM), then a process-tree kill after 10 s
// - logs: <data>/logs/<component>.log, rotated at 10 MB (3 files kept); status: <data>/supervisor.json
// Environment: .env in the repository root (same as npm run hub / runner); SUPERVISOR_DIR overrides <data>.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(process.env.SUPERVISOR_DIR ?? join(ROOT, 'data'));
const LOGS = join(DATA, 'logs');
const STATUS = join(DATA, 'supervisor.json');
const STOP = join(DATA, 'supervisor.stop');
const LOG_MAX = Number(process.env.SUPERVISOR_LOG_MAX_MB ?? 10) * 1024 * 1024;

/** .env values (process env wins) — the same file npm run hub / runner use. */
function env() {
  const out = {};
  const file = join(ROOT, '.env');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return { ...out, ...process.env };
}
const E = env();
const HUB_PORT = Number(E.HUB_PORT ?? 8787);
const HUB_HEALTH = `http://127.0.0.1:${HUB_PORT}/api/health`;

function which(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? String(r.stdout).split(/\r?\n/)[0].trim() : null;
}

const COMPONENTS = {
  hub: { cmd: process.execPath, args: ['--env-file-if-exists=.env', '--import', 'tsx', 'apps/hub/src/index.ts'], health: HUB_HEALTH },
  runner: { cmd: process.execPath, args: ['--env-file-if-exists=.env', '--import', 'tsx', 'packages/runner/src/cli.ts'] },
  // Cloudflare Tunnel: TUNNEL_TOKEN (dashboard-managed tunnel) or CLOUDFLARED_TUNNEL (named tunnel + config.yml).
  tunnel: {
    cmd: E.CLOUDFLARED_PATH || which('cloudflared') || 'cloudflared',
    args: E.TUNNEL_TOKEN ? ['tunnel', '--no-autoupdate', 'run'] : ['tunnel', '--no-autoupdate', ...(E.CLOUDFLARED_CONFIG ? ['--config', E.CLOUDFLARED_CONFIG] : []), 'run', E.CLOUDFLARED_TUNNEL ?? ''],
    enabled: () => !!(E.TUNNEL_TOKEN || E.CLOUDFLARED_TUNNEL),
  },
};

const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readStatus = () => {
  try {
    return JSON.parse(readFileSync(STATUS, 'utf8'));
  } catch {
    return null;
  }
};
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
}

// ------------------------------------------------------------------ run

async function run(only) {
  mkdirSync(LOGS, { recursive: true });
  const prev = readStatus();
  if (prev && prev.pid !== process.pid && alive(prev.pid) && prev.state !== 'stopped') {
    console.error(`supervisor is already running (pid ${prev.pid})`);
    process.exit(3);
  }
  // A previous supervisor that was terminated hard (Task Scheduler "End", crash) may have left children behind.
  for (const [n, c] of Object.entries(prev?.components ?? {})) {
    if (c.pid && alive(c.pid)) {
      killTree(c.pid);
      appendFileSync(join(LOGS, 'supervisor.log'), `${new Date().toISOString()} killed orphaned ${n} (pid ${c.pid}) from a previous run\n`);
    }
  }
  rmSync(STOP, { force: true });
  const names = Object.keys(COMPONENTS).filter((n) => (only ? only.includes(n) : COMPONENTS[n].enabled ? COMPONENTS[n].enabled() : true));
  const state = { pid: process.pid, startedAt: new Date().toISOString(), state: 'running', components: {} };
  const procs = {};
  let stopping = false;

  const log = (name, text) => {
    const file = join(LOGS, `${name}.log`);
    try {
      if (existsSync(file) && statSync(file).size > LOG_MAX) {
        for (let i = 2; i >= 1; i--) if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
        renameSync(file, `${file}.1`);
      }
      appendFileSync(file, text);
    } catch {}
  };
  const save = () => {
    try {
      writeFileSync(STATUS, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
    } catch {}
  };
  const note = (msg) => log('supervisor', `${new Date().toISOString()} ${msg}\n`);

  const start = (name) => {
    const c = COMPONENTS[name];
    const s = (state.components[name] ??= { pid: null, state: 'starting', restarts: 0, lastExit: null, startedAt: null, healthFails: 0, backoffMs: 1000 });
    const child = spawn(c.cmd, c.args, { cwd: ROOT, env: { ...process.env, AGENT_HUB_SUPERVISED: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    procs[name] = child;
    s.pid = child.pid ?? null;
    s.state = 'running';
    s.startedAt = new Date().toISOString();
    s.healthFails = 0;
    note(`${name} started (pid ${child.pid})`);
    const stamp = (d) => String(d).replace(/^(?=.)/gm, `${new Date().toISOString()} `);
    child.stdout.on('data', (d) => log(name, stamp(d)));
    child.stderr.on('data', (d) => log(name, stamp(d)));
    child.on('error', (e) => note(`${name}: failed to start: ${e.message}`));
    child.on('exit', (code, sig) => {
      s.lastExit = { code, signal: sig, at: new Date().toISOString() };
      s.pid = null;
      if (stopping) {
        s.state = 'stopped';
        save();
        return;
      }
      const upMs = Date.now() - Date.parse(s.startedAt);
      if (upMs > 60_000) s.backoffMs = 1000;
      s.state = 'restarting';
      s.restarts++;
      note(`${name} exited (code ${code}${sig ? `, ${sig}` : ''}) — restart in ${s.backoffMs / 1000} s`);
      save();
      setTimeout(() => !stopping && start(name), s.backoffMs);
      s.backoffMs = Math.min(60_000, s.backoffMs * 2);
    });
    save();
  };

  const stopAll = async (why) => {
    if (stopping) return;
    stopping = true;
    note(`stopping (${why})`);
    state.state = 'stopping';
    save();
    await Promise.all(
      Object.entries(procs).map(
        ([name, child]) =>
          new Promise((res) => {
            if (child.exitCode !== null || !child.pid) return res();
            const t = setTimeout(() => {
              note(`${name} did not stop in time — killing the process tree`);
              killTree(child.pid);
              res();
            }, Number(process.env.SUPERVISOR_STOP_TIMEOUT_MS ?? 10_000));
            child.once('exit', () => {
              clearTimeout(t);
              res();
            });
            try {
              child.stdin.write('shutdown\n');
            } catch {
              killTree(child.pid);
            }
          }),
      ),
    );
    state.state = 'stopped';
    for (const s of Object.values(state.components)) s.state = 'stopped';
    save();
    rmSync(STOP, { force: true });
    note('stopped');
    process.exit(0);
  };

  for (const n of names) start(n);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => void stopAll(sig));

  // Stop requests (Windows-friendly) and health checks.
  setInterval(() => existsSync(STOP) && void stopAll('stop request'), 1000);
  setInterval(async () => {
    for (const n of names) {
      const c = COMPONENTS[n];
      const s = state.components[n];
      if (!c.health || s.state !== 'running' || Date.now() - Date.parse(s.startedAt) < Number(process.env.SUPERVISOR_HEALTH_GRACE_MS ?? 30_000)) continue;
      const ok = await fetch(c.health, { signal: AbortSignal.timeout(5000) })
        .then((r) => r.ok)
        .catch(() => false);
      s.healthFails = ok ? 0 : s.healthFails + 1;
      s.lastHealth = { ok, at: new Date().toISOString() };
      if (s.healthFails >= 3) {
        note(`${n} failed 3 health checks — restarting`);
        s.healthFails = 0;
        killTree(s.pid);
      }
    }
    save();
  }, Number(process.env.SUPERVISOR_HEALTH_MS ?? 30_000));
  note(`supervisor started (pid ${process.pid}): ${names.join(', ')}`);
}

// ---------------------------------------------------------------- stop / status

async function stop() {
  const s = readStatus();
  if (!s || !alive(s.pid) || s.state === 'stopped') return console.log('supervisor is not running');
  writeFileSync(STOP, String(Date.now()));
  for (let i = 0; i < 300 && alive(s.pid); i++) await new Promise((r) => setTimeout(r, 100));
  console.log(alive(s.pid) ? 'stop requested (still stopping)' : 'stopped');
}

async function status() {
  const s = readStatus();
  const running = !!s && alive(s.pid) && s.state !== 'stopped';
  console.log(`supervisor: ${running ? `running (pid ${s.pid}, since ${s.startedAt})` : 'not running'}`);
  for (const [n, c] of Object.entries(s?.components ?? {})) {
    console.log(`  ${n.padEnd(7)} ${c.state.padEnd(10)} pid ${c.pid ?? '—'} · restarts ${c.restarts}${c.lastExit ? ` · last exit ${c.lastExit.code} at ${c.lastExit.at}` : ''}`);
  }
  const health = await fetch(HUB_HEALTH, { signal: AbortSignal.timeout(5000) })
    .then((r) => (r.ok ? 'ok' : `HTTP ${r.status}`))
    .catch((e) => `unreachable (${e.message})`);
  console.log(`hub health (${HUB_HEALTH}): ${health}`);
  const admin = E.HUB_ADMIN_TOKEN;
  if (admin && health === 'ok') {
    const r = await fetch(`http://127.0.0.1:${HUB_PORT}/api/settings`, { headers: { authorization: `Bearer ${admin}` } })
      .then((x) => x.json())
      .catch(() => null);
    const rs = r?.runner;
    if (rs) console.log(`runner: ${rs.online ? 'online' : 'offline'}${rs.heartbeatAt ? ` · heartbeat ${rs.heartbeatAt}` : ''}${rs.metrics?.connection?.lastError ? ` · last error: ${rs.metrics.connection.lastError}` : ''}`);
  }
  console.log(`logs: ${LOGS}`);
  process.exitCode = running && health === 'ok' ? 0 : 1;
}

const [cmd = 'run', ...rest] = process.argv.slice(2);
const onlyArg = rest.indexOf('--only');
const only = onlyArg >= 0 ? rest[onlyArg + 1]?.split(',') : null;
if (cmd === 'run') await run(only);
else if (cmd === 'stop') await stop();
else if (cmd === 'status') await status();
else {
  console.error('usage: node scripts/supervisor.mjs run [--only hub,runner,tunnel] | stop | status');
  process.exit(2);
}
