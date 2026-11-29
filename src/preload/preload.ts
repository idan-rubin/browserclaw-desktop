import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type {
  AppState,
  CodexSharingState,
  EndedRunStatus,
  KeelaApi,
  PublicSettings,
  RunUpdate,
  ServiceState,
  SettingsUpdate,
  StartRunRequest,
  StartRunResult,
} from '../shared/api';

// A sandboxed preload can only require 'electron', so channel names are repeated from src/main/main.ts.
const api: KeelaApi = {
  getState: () => ipcRenderer.invoke('app:get-state') as Promise<AppState>,
  getCodexState: () => ipcRenderer.invoke('codex:get-state') as Promise<CodexSharingState>,
  shareCodexPage: (url: string) => ipcRenderer.invoke('codex:share', url) as Promise<CodexSharingState>,
  stopCodexSharing: () => ipcRenderer.invoke('codex:stop') as Promise<CodexSharingState>,
  copyCodexCommand: () => ipcRenderer.invoke('codex:copy-command') as Promise<void>,
  saveSettings: (update: SettingsUpdate) => ipcRenderer.invoke('settings:save', update) as Promise<PublicSettings>,
  startRun: (request: StartRunRequest) => ipcRenderer.invoke('run:start', request) as Promise<StartRunResult>,
  respond: (runId: string, text: string) => ipcRenderer.invoke('run:respond', runId, text) as Promise<void>,
  stopRun: (runId: string) => ipcRenderer.invoke('run:stop', runId) as Promise<void>,
  cleanUp: (status: EndedRunStatus) => ipcRenderer.invoke('run:clean-up', status) as Promise<void>,
  onRunUpdate: (listener: (update: RunUpdate) => void) => {
    const handler = (_event: IpcRendererEvent, payload: RunUpdate): void => {
      listener(payload);
    };
    ipcRenderer.on('run:update', handler);
    return () => {
      ipcRenderer.removeListener('run:update', handler);
    };
  },
  onServiceState: (listener: (state: ServiceState) => void) => {
    const handler = (_event: IpcRendererEvent, payload: ServiceState): void => {
      listener(payload);
    };
    ipcRenderer.on('service:state', handler);
    return () => {
      ipcRenderer.removeListener('service:state', handler);
    };
  },
};

contextBridge.exposeInMainWorld('browserclaw', api);
