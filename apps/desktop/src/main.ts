// Agent Hub desktop app:
//  - shows the hub web UI (served by your hub, local or public)
//  - embeds a Runner that drives the codex / claude CLIs logged in on THIS machine
import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Runner } from '@agent-hub/runner';

interface Config {
  hubUrl: string;
  token: string;
  /** The runner's own token (issued by the hub: Settings → Runner tokens, or npm run runner:token). */
  runnerToken: string;
  workspace: string;
  runnerEnabled: boolean;
}

const configPath = () => join(app.getPath('userData'), 'config.json');
const defaults = (): Config => ({
  hubUrl: 'http://localhost:8787',
  token: '',
  runnerToken: '',
  workspace: join(app.getPath('documents'), 'AgentHub'),
  runnerEnabled: true,
});

function loadConfig(): Config | null {
  try {
    return existsSync(configPath()) ? { ...defaults(), ...JSON.parse(readFileSync(configPath(), 'utf8')) } : null;
  } catch {
    return null;
  }
}
function saveConfig(c: Config) {
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(c, null, 2));
}

let win: BrowserWindow | null = null;
let runner: Runner | null = null;
const runnerLog: string[] = [];

function startRunner(c: Config) {
  runner?.stop();
  runner = null;
  if (!c.runnerEnabled || !c.runnerToken) return;
  mkdirSync(c.workspace, { recursive: true });
  runner = new Runner({
    hubUrl: c.hubUrl,
    token: c.runnerToken,
    workspace: c.workspace,
    log: (m) => {
      const line = `${new Date().toLocaleTimeString()} ${m}`;
      runnerLog.push(line);
      if (runnerLog.length > 500) runnerLog.shift();
      win?.webContents.send('runner-log', line);
    },
  });
  void runner.start();
}

function showSettings() {
  void win?.loadFile(join(__dirname, '..', 'src', 'settings.html'));
}

async function showHub(c: Config) {
  if (!win) return;
  await win.loadURL(c.hubUrl);
  // Exchange the admin token for a session cookie (HttpOnly) so the user does not have to log in again.
  // The token itself is not stored in the page.
  await win.webContents.executeJavaScript(
    `(async () => {
       const s = await fetch('/auth/session', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
       if (s.authenticated) return;
       const r = await fetch('/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-agent-hub-csrf': '1' }, body: JSON.stringify({ token: ${JSON.stringify(c.token)} }) });
       if (r.ok) location.reload();
     })()`,
  );
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Agent Hub',
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, plugins: true /* built-in PDF viewer for artifacts */ },
  });
  // External links open in the browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  const c = loadConfig();
  if (c?.token) {
    startRunner(c);
    void showHub(c).catch(() => showSettings());
  } else {
    showSettings();
  }
}

ipcMain.handle('config:get', () => loadConfig() ?? defaults());
ipcMain.handle('config:save', async (_e, c: Config) => {
  const r = await fetch(c.hubUrl.replace(/\/$/, '') + '/api/projects', { headers: { authorization: `Bearer ${c.token}` } }).catch((e) => e as Error);
  if (r instanceof Error) return { ok: false, error: `Хаб недоступен: ${r.message}` };
  if (!r.ok) return { ok: false, error: r.status === 401 ? 'Неверный токен' : `HTTP ${r.status}` };
  saveConfig(c);
  startRunner(c);
  await showHub(c);
  return { ok: true };
});
ipcMain.handle('runner:log', () => runnerLog);

Menu.setApplicationMenu(
  Menu.buildFromTemplate([
    {
      label: 'Agent Hub',
      submenu: [
        { label: 'Настройки', click: showSettings },
        { label: 'Открыть хаб', click: () => { const c = loadConfig(); if (c) void showHub(c); } },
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

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  runner?.stop();
  app.quit();
});
