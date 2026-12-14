import { contextBridge, ipcRenderer } from 'electron';
import type { AgentBrowserState, CodexPagePreview, CodexSharingState, BrowserclawApi } from '../shared/api';

const api: BrowserclawApi = {
  getCodexState: () => ipcRenderer.invoke('codex:get-state') as Promise<CodexSharingState>,
  previewCodexPage: (url: string) => ipcRenderer.invoke('codex:preview', url) as Promise<CodexPagePreview>,
  discardCodexPreview: (id: string) => ipcRenderer.invoke('codex:discard-preview', id) as Promise<void>,
  shareCodexPage: (id: string) => ipcRenderer.invoke('codex:share', id) as Promise<CodexSharingState>,
  stopCodexSharing: () => ipcRenderer.invoke('codex:stop') as Promise<CodexSharingState>,
  copyAgentSetup: (format) => ipcRenderer.invoke('agent:copy-setup', format) as Promise<void>,
  getAgentBrowserState: () => ipcRenderer.invoke('agent-browser:get-state') as Promise<AgentBrowserState>,
  openAgentBrowser: () => ipcRenderer.invoke('agent-browser:open') as Promise<AgentBrowserState>,
  closeAgentBrowser: () => ipcRenderer.invoke('agent-browser:close') as Promise<AgentBrowserState>,
  takeControl: () => ipcRenderer.invoke('agent-browser:take-control') as Promise<AgentBrowserState>,
  handBack: () => ipcRenderer.invoke('agent-browser:hand-back') as Promise<AgentBrowserState>,
  onAgentBrowserState: (listener) => {
    ipcRenderer.on('agent-browser:state', (_event, state: AgentBrowserState) => {
      listener(state);
    });
  },
};

contextBridge.exposeInMainWorld('browserclaw', api);
