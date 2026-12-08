import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('agentHub', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (c: unknown) => ipcRenderer.invoke('config:save', c),
  copyToken: () => ipcRenderer.invoke('token:copy'),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  runnerLog: () => ipcRenderer.invoke('runner:log'),
  onRunnerLog: (fn: (line: string) => void) => ipcRenderer.on('runner-log', (_e, line) => fn(line)),
});
