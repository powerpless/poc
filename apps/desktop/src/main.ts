// Agent Hub desktop app.
//  - "Этот компьютер" (default): runs the hub itself (bundled, Electron's Node), generates the admin and runner
//    tokens on first start, logs in automatically and starts the runner — no terminal, no npm, no manual tokens.
//  - "Другой хаб": connects to a remote hub with an admin token and a runner token issued by that hub.
//  The embedded runner drives the codex / claude CLIs logged in on THIS machine.
import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeTheme, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, type WriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Runner } from '@agent-hub/runner';

type Mode = 'local' | 'remote';
interface Config {
  mode: Mode;
  /** Remote hub address (remote mode). */
  hubUrl: string;
  /** Admin token: generated for the local hub, entered for a remote one. */
  token: string;
  /** The runner's own token (never the admin token): generated locally, or issued by the remote hub. */
  runnerToken: string;
  workspace: string;
  runnerEnabled: boolean;
  /** Preferred port of the local hub (the next free one is used if it is taken). */
  port: number;
}

const userData = () => app.getPath('userData');
const configPath = () => join(userData(), 'config.json');
const dataDir = () => join(userData(), 'data');
const logDir = () => join(userData(), 'logs');
const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const defaultWorkspace = () => (process.platform === 'win32' ? 'C:\\AgentHub' : join(app.getPath('home'), 'AgentHub'));

const defaults = (): Config => ({
  mode: 'local',
  hubUrl: 'http://127.0.0.1:8787',
  token: '',
  runnerToken: '',
  workspace: defaultWorkspace(),
  runnerEnabled: true,
  port: 8787,
});

function loadConfig(): Config | null {
  try {
    if (!existsSync(configPath())) return null;
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'));
    // Configs from earlier versions (manual hub + manual tokens) move to the self-contained local mode.
    if (!raw.mode) return { ...defaults(), workspace: raw.workspace || defaultWorkspace(), runnerEnabled: raw.runnerEnabled ?? true, mode: 'local', token: '', runnerToken: '' };
    return { ...defaults(), ...raw };
  } catch {
    return null;
  }
}
function saveConfig(c: Config) {
  mkdirSync(userData(), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(c, null, 2));
}

/** Local mode: make sure both tokens exist (different random values). */
function ensureLocalTokens(c: Config): Config {
  if (c.mode !== 'local') return c;
  let changed = false;
  if (!c.token || c.token.startsWith('rnr_')) (c.token = newToken('adm')), (changed = true);
  if (!c.runnerToken || c.runnerToken === c.token) (c.runnerToken = newToken('rnr')), (changed = true);
  if (changed) saveConfig(c);
  return c;
}

// ---------------------------------------------------------------- local hub

const freePort = (start: number) =>
  new Promise<number>((resolve) => {
    const tryPort = (p: number) => {
      const srv = createServer();
      srv.once('error', () => tryPort(p + 1));
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '127.0.0.1');
    };
    tryPort(start);
  });

class LocalHub {
  private child: ChildProcess | null = null;
  private log: WriteStream | null = null;
  private stopping = false;
  private restarts = 0;
  url = '';
  lastError = '';

  private paths() {
    return app.isPackaged
      ? { hub: join(process.resourcesPath, 'hub', 'hub.mjs'), web: join(process.resourcesPath, 'web') }
      : { hub: join(__dirname, 'hub.mjs'), web: join(__dirname, '..', '..', 'web', 'dist') };
  }

  async start(c: Config): Promise<string> {
    if (this.child && this.url) return this.url;
    this.stopping = false;
    const port = await freePort(c.port);
    this.url = `http://127.0.0.1:${port}`;
    mkdirSync(dataDir(), { recursive: true });
    mkdirSync(logDir(), { recursive: true });
    this.log ??= createWriteStream(join(logDir(), 'hub.log'), { flags: 'a' });
    const p = this.paths();
    const child = spawn(process.execPath, [p.hub], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENT_HUB_SUPERVISED: '1',
        HUB_PORT: String(port),
        HUB_HOST: '127.0.0.1',
        HUB_ADMIN_TOKEN: c.token,
        HUB_RUNNER_TOKEN: c.runnerToken,
        HUB_DB_PATH: join(dataDir(), 'hub.db'),
        HUB_WEB_DIST: p.web,
        HUB_PUBLIC_URL: this.url,
        LOG_LEVEL: 'info',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.on('data', (d) => this.log?.write(d));
    child.stderr?.on('data', (d) => {
      this.log?.write(d);
      this.lastError = String(d).slice(-500);
    });
    child.on('exit', (code) => {
      this.log?.write(`\n[desktop] hub exited with code ${code}\n`);
      this.child = null;
      if (this.stopping) return;
      // Crashed: restart (with a growing pause), keep the same port if possible.
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(this.restarts++, 5));
      setTimeout(() => {
        const cfg = loadConfig();
        if (cfg && !this.stopping) void this.start({ ...cfg, port }).catch(() => {});
      }, wait);
      this.url = '';
    });
    for (let i = 0; i < 150; i++) {
      const ok = await fetch(`${this.url}/api/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (ok) {
        this.restarts = 0;
        return this.url;
      }
      if (!this.child) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`встроенный хаб не запустился${this.lastError ? `: ${this.lastError}` : ''} (журнал: ${join(logDir(), 'hub.log')})`);
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill();
        resolve();
      }, 6000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        child.stdin?.write('shutdown\n'); // graceful: closes the database cleanly
      } catch {
        child.kill();
      }
    });
    this.child = null;
    this.url = '';
  }

  get running() {
    return !!this.child && !!this.url;
  }
}

const localHub = new LocalHub();
let win: BrowserWindow | null = null;
let runner: Runner | null = null;
const runnerLog: string[] = [];

function startRunner(c: Config, hubUrl: string) {
  runner?.stop();
  runner = null;
  if (!c.runnerEnabled || !c.runnerToken) return;
  mkdirSync(c.workspace, { recursive: true });
  runner = new Runner({
    hubUrl,
    token: c.runnerToken,
    workspace: c.workspace,
    log: (m) => {
      const line = `${new Date().toLocaleTimeString()} ${m}`;
      runnerLog.push(line);
      if (runnerLog.length > 500) runnerLog.shift();
      // The window may already be gone (the runner logs "disconnected" while the app is closing).
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('runner-log', line);
    },
  });
  void runner.start();
}

const page = (title: string, body: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:15px system-ui,'Segoe UI',sans-serif;background:#0f1115;color:#e6e8ec}p{color:#8b93a1;max-width:560px;text-align:center}</style>${drag}<div><h2>${title}</h2>${body}</div>`)}`;

// ------------------------------------------------------------------ window theme
// The window has no system title bar: the page draws its own (36 px, draggable) and Windows draws only the
// min / max / close buttons over it (titleBarOverlay), recoloured to match the app's light / dark theme.
const TITLEBAR_H = 36;
interface WinTheme {
  dark: boolean;
  bg: string;
  fg: string;
}
const DARK: WinTheme = { dark: true, bg: '#171a21', fg: '#e6e8ec' };
const LIGHT: WinTheme = { dark: false, bg: '#ffffff', fg: '#16181d' };
const themeFile = () => join(app.getPath('userData'), 'window-theme.json');
function loadWinTheme(): WinTheme {
  try {
    const t = JSON.parse(readFileSync(themeFile(), 'utf8'));
    if (typeof t.dark === 'boolean' && /^#[0-9a-f]{6}$/i.test(t.bg) && /^#[0-9a-f]{6}$/i.test(t.fg)) return t;
  } catch {
    /* first start */
  }
  return nativeTheme.shouldUseDarkColors ? DARK : LIGHT;
}
function applyWinTheme(t: WinTheme) {
  nativeTheme.themeSource = t.dark ? 'dark' : 'light';
  if (!win || win.isDestroyed()) return;
  win.setBackgroundColor(t.dark ? '#0f1115' : '#f6f7f9');
  try {
    win.setTitleBarOverlay({ color: t.bg, symbolColor: t.fg, height: TITLEBAR_H });
  } catch {
    /* platforms without an overlay */
  }
}
const drag = `<div style="position:fixed;top:0;left:0;right:0;height:${TITLEBAR_H}px;-webkit-app-region:drag"></div>`;

function showSettings() {
  void win?.loadFile(join(__dirname, '..', 'src', 'settings.html'));
}

/** Open the hub UI and log in with the admin token (exchanged for an HttpOnly session; not kept in the page). */
async function showHub(url: string, token: string) {
  if (!win) return;
  await win.loadURL(url);
  await win.webContents.executeJavaScript(
    `(async () => {
       try { localStorage.removeItem('agent-hub.auth'); } catch {}
       const s = await fetch('/auth/session', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
       if (s.authenticated) return;
       const r = await fetch('/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-agent-hub-csrf': '1' }, body: JSON.stringify({ token: ${JSON.stringify(token)} }) });
       if (r.ok) location.reload();
     })()`,
  );
}

/** Start whatever the config says and show the hub. */
async function connect(c: Config) {
  if (c.mode === 'local') {
    c = ensureLocalTokens(c);
    void win?.loadURL(page('Запуск Agent Hub…', '<p>Запускаем хаб на этом компьютере.</p>'));
    const url = await localHub.start(c);
    startRunner(c, url);
    await showHub(url, c.token);
    return;
  }
  await localHub.stop();
  startRunner(c, c.hubUrl);
  await showHub(c.hubUrl, c.token);
}

function createWindow() {
  const theme = loadWinTheme();
  nativeTheme.themeSource = theme.dark ? 'dark' : 'light';
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Agent Hub',
    backgroundColor: theme.dark ? '#0f1115' : '#f6f7f9',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: theme.bg, symbolColor: theme.fg, height: TITLEBAR_H },
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, plugins: true /* built-in PDF viewer for artifacts */ },
  });
  win.on('closed', () => {
    win = null;
  });
  // External links open in the browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  // First start: nothing to fill in — the local hub is set up automatically.
  const c = loadConfig() ?? defaults();
  saveConfig(c);
  if (c.mode === 'remote' && (!c.token || !c.runnerToken)) return showSettings();
  connect(c).catch((e) => {
    void win?.loadURL(page('Не удалось запустить', `<p>${String((e as Error).message).replace(/</g, '&lt;')}</p><p>Меню «Agent Hub → Настройки».</p>`));
  });
}

ipcMain.handle('config:get', () => {
  const c = loadConfig() ?? defaults();
  return { ...c, localUrl: localHub.url, localRunning: localHub.running, logDir: logDir(), dataDir: dataDir() };
});
ipcMain.handle('config:save', async (_e, input: Partial<Config>) => {
  const prev = loadConfig() ?? defaults();
  const c: Config = { ...prev, ...input } as Config;
  if (c.mode === 'remote') {
    if (!c.token || !c.runnerToken) return { ok: false, error: 'Укажите токен администратора и токен runner’а удалённого хаба' };
    if (c.token === c.runnerToken) return { ok: false, error: 'Токен runner’а должен отличаться от токена администратора' };
    const r = await fetch(c.hubUrl.replace(/\/$/, '') + '/api/projects', { headers: { authorization: `Bearer ${c.token}` } }).catch((e) => e as Error);
    if (r instanceof Error) return { ok: false, error: `Хаб недоступен: ${r.message}` };
    if (!r.ok) return { ok: false, error: r.status === 401 ? 'Неверный токен администратора' : `HTTP ${r.status}` };
  } else {
    // Local mode keeps its generated tokens (switching back from remote creates new ones if needed).
    c.token = prev.mode === 'local' ? prev.token : '';
    c.runnerToken = prev.mode === 'local' ? prev.runnerToken : '';
  }
  saveConfig(c);
  try {
    await connect(c);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});
ipcMain.handle('token:copy', () => {
  const c = loadConfig();
  if (c?.token) clipboard.writeText(c.token);
  return !!c?.token;
});
ipcMain.handle('logs:open', () => shell.openPath(logDir()));
// The page reports its theme so the window buttons / background follow it.
ipcMain.on('window:theme', (_e, t: unknown) => {
  const v = t as Partial<WinTheme>;
  if (typeof v?.dark !== 'boolean' || !/^#[0-9a-f]{6}$/i.test(String(v.bg)) || !/^#[0-9a-f]{6}$/i.test(String(v.fg))) return;
  const theme = { dark: v.dark, bg: String(v.bg), fg: String(v.fg) };
  applyWinTheme(theme);
  try {
    writeFileSync(themeFile(), JSON.stringify(theme));
  } catch {
    /* not critical */
  }
});
// Former menu items, now in the app's own title bar menu.
ipcMain.handle('app:action', (_e, action: string) => {
  const c = loadConfig();
  if (action === 'settings') showSettings();
  else if (action === 'hub' && c) void connect(c).catch(() => showSettings());
  else if (action === 'browser') {
    const url = c?.mode === 'remote' ? c.hubUrl : localHub.url;
    if (url) void shell.openExternal(url);
  } else if (action === 'logs') void shell.openPath(logDir());
  else if (action === 'reload') win?.webContents.reload();
  else if (action === 'devtools') win?.webContents.toggleDevTools();
  else if (action === 'quit') app.quit();
});
ipcMain.handle('runner:log', () => runnerLog);

Menu.setApplicationMenu(
  Menu.buildFromTemplate([
    {
      label: 'Agent Hub',
      submenu: [
        { label: 'Настройки', click: showSettings },
        {
          label: 'Открыть хаб',
          click: () => {
            const c = loadConfig();
            if (c) void connect(c).catch(() => showSettings());
          },
        },
        {
          label: 'Открыть в браузере',
          click: () => {
            const c = loadConfig();
            const url = c?.mode === 'remote' ? c.hubUrl : localHub.url;
            if (url) void shell.openExternal(url);
          },
        },
        { label: 'Журналы', click: () => void shell.openPath(logDir()) },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
  ]),
);

// One instance only (two embedded hubs / runners would fight over the same data).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(createWindow);
}

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  runner?.stop();
  runner = null;
  void localHub.stop().finally(() => app.exit(0));
});
app.on('window-all-closed', () => app.quit());
