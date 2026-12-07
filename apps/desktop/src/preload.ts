import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('agentHub', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (c: unknown) => ipcRenderer.invoke('config:save', c),
  runnerLog: () => ipcRenderer.invoke('runner:log'),
  onRunnerLog: (fn: (line: string) => void) => ipcRenderer.on('runner-log', (_e, line) => fn(line)),
});
