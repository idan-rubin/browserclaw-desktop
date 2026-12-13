import type { WindowApi, WindowCommand } from '../../shared/api';

declare global {
  interface Window {
    browserclawWindow: WindowApi;
  }
}

export const api = window.browserclawWindow;

export function command(action: WindowCommand) {
  return () => {
    api.run(action);
  };
}
