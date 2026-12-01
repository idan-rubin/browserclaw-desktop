import { ipcMain } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';
import { ownPage } from './browser/own-pages';

interface Registration {
  url: string;
  toolbar: boolean;
  document: symbol | undefined;
}

const trusted = new Map<WebContents, Registration>();

export function trust(contents: WebContents, page: 'renderer/browser/index.html' | 'renderer/index.html'): void {
  const registration: Registration = {
    url: ownPage(page),
    toolbar: page === 'renderer/browser/index.html',
    document: undefined,
  };
  trusted.set(contents, registration);
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) registration.document = undefined;
  });
  contents.on('did-navigate', () => {
    registration.document = Symbol();
  });
  contents.once('destroyed', () => {
    trusted.delete(contents);
  });
}

function documentFor(contents: WebContents, frame: WebFrameMain | null, channel: string): symbol | undefined {
  const registration = trusted.get(contents);
  if (registration?.toolbar !== channel.startsWith('window:')) return undefined;
  if (contents.isDestroyed() || frame === null || frame.detached || frame !== contents.mainFrame) return undefined;
  if (frame.url.split(/[?#]/u, 1)[0] !== registration.url) return undefined;
  return registration.document;
}

export function trustedDocument(event: IpcMainInvokeEvent, channel: string): symbol {
  const doc = documentFor(event.sender, event.senderFrame, channel);
  if (doc === undefined) throw new Error('This page cannot use keela.');
  return doc;
}

export function handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    trustedDocument(event, channel);
    return handler(event, ...args);
  });
}

export function listen(channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void): void {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    if (documentFor(event.sender, event.senderFrame, channel) !== undefined) handler(event, ...args);
  });
}

export function broadcast(channel: string, payload: unknown): void {
  for (const contents of trusted.keys()) {
    if (documentFor(contents, contents.mainFrame, channel) !== undefined) contents.send(channel, payload);
  }
}
