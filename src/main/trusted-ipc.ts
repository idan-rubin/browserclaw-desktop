import { ipcMain } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';
import { ownPage } from './browser/own-pages';

interface Registration {
  url: string;
  toolbar: boolean;
  document: AbortController | undefined;
}

const trusted = new Map<WebContents, Registration>();

export function trust(contents: WebContents, page: 'renderer/browser/index.html' | 'renderer/index.html'): void {
  const registration: Registration = {
    url: ownPage(page),
    toolbar: page === 'renderer/browser/index.html',
    document: undefined,
  };
  trusted.set(contents, registration);
  let committed: WebFrameMain | undefined;
  const revoke = (): void => {
    const previous = registration.document;
    registration.document = undefined;
    previous?.abort();
  };
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) revoke();
  });
  contents.on('did-navigate', () => {
    revoke();
    committed = contents.mainFrame;
    registration.document = new AbortController();
  });
  contents.on('did-stop-loading', () => {
    // A canceled provisional load leaves the old document on screen without a new commit.
    // Its controls can work again, but authorizations issued before navigation stay revoked.
    if (
      registration.document === undefined &&
      committed !== undefined &&
      !contents.isDestroyed() &&
      !contents.isLoadingMainFrame() &&
      committed === contents.mainFrame &&
      !committed.detached
    )
      registration.document = new AbortController();
  });
  contents.on('render-process-gone', () => {
    committed = undefined;
    revoke();
  });
  contents.once('destroyed', () => {
    revoke();
    trusted.delete(contents);
  });
}

function documentFor(contents: WebContents, frame: WebFrameMain | null, channel: string): AbortSignal | undefined {
  const registration = trusted.get(contents);
  if (registration?.toolbar !== channel.startsWith('window:')) return undefined;
  if (contents.isDestroyed() || frame === null || frame.detached || frame !== contents.mainFrame) return undefined;
  if (frame.url.split(/[?#]/u, 1)[0] !== registration.url) return undefined;
  return registration.document?.signal;
}

export function trustedDocument(event: IpcMainInvokeEvent, channel: string): AbortSignal {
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
