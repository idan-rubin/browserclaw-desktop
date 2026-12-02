import { contextBridge, ipcRenderer } from 'electron';
import { injectBrowserAction } from 'electron-chrome-extensions/browser-action';
import type { WindowApi, WindowState } from '../shared/api';

const api: WindowApi = {
  getState: () => ipcRenderer.invoke('window:get-state') as Promise<WindowState>,
  run: (command) => {
    ipcRenderer.send('window:command', command);
  },
  onState: (listener) => {
    ipcRenderer.on('window:state', (_event, state: WindowState) => {
      listener(state);
    });
  },
  onFocusAddress: (listener) => {
    ipcRenderer.on('window:focus-address', () => {
      listener();
    });
  },
  onFocusFind: (listener) => {
    ipcRenderer.on('window:focus-find', () => {
      listener();
    });
  },
};

contextBridge.exposeInMainWorld('browserclawWindow', api);
injectBrowserAction();
