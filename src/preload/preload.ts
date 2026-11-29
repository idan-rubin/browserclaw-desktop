import { contextBridge, ipcRenderer } from 'electron';
import type { CodexSharingState, KeelaApi } from '../shared/api';

const api: KeelaApi = {
  getCodexState: () => ipcRenderer.invoke('codex:get-state') as Promise<CodexSharingState>,
  shareCodexPage: (url: string) => ipcRenderer.invoke('codex:share', url) as Promise<CodexSharingState>,
  stopCodexSharing: () => ipcRenderer.invoke('codex:stop') as Promise<CodexSharingState>,
  copyCodexCommand: () => ipcRenderer.invoke('codex:copy-command') as Promise<void>,
};

contextBridge.exposeInMainWorld('browserclaw', api);
