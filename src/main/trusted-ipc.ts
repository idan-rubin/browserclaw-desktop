import { ipcMain } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';

const trusted = new Set<WebContents>();

export function trust(contents: WebContents): void {
  trusted.add(contents);
  contents.once('destroyed', () => {
    trusted.delete(contents);
  });
}

export function handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!trusted.has(event.sender)) throw new Error('This page cannot use browserclaw.');
    return handler(event, ...args);
  });
}

export function listen(channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void): void {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    if (trusted.has(event.sender)) handler(event, ...args);
  });
}

export function broadcast(channel: string, payload: unknown): void {
  for (const contents of trusted) contents.send(channel, payload);
}
