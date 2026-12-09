import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('agentHub', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (c: unknown) => ipcRenderer.invoke('config:save', c),
  copyToken: () => ipcRenderer.invoke('token:copy'),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  runnerLog: () => ipcRenderer.invoke('runner:log'),
  /** Desktop shell: own title bar (window buttons drawn by Windows on the right). */
  desktop: { titlebarHeight: 36 },
  setTheme: (t: { dark: boolean; bg: string; fg: string }) => ipcRenderer.send('window:theme', t),
  action: (name: 'settings' | 'hub' | 'browser' | 'logs' | 'reload' | 'devtools' | 'quit') => ipcRenderer.invoke('app:action', name),
  onRunnerLog: (fn: (line: string) => void) => ipcRenderer.on('runner-log', (_e, line) => fn(line)),
});
