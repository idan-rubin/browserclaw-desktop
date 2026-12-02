import { app, clipboard } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CodexPagePreview, CodexSharingState } from '../shared/api';
import type { CodexBridge } from './codex-bridge';
import { previewText, SharedPageReader } from './shared-page';
import type { PageHost } from './shared-page';
import { handle, trustedDocument } from './trusted-ipc';

const HOLDER = 'page-sharing';

function setupCommand(userData: string): string {
  const server = app.isPackaged
    ? join(process.resourcesPath, 'codex-mcp.cjs')
    : join(app.getAppPath(), 'dist', 'tools', 'scripts', 'codex-mcp.cjs');
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  return `codex mcp add browserclaw_keela -- node ${quote(server)} --user-data ${quote(userData)}`;
}

// Returns the work to finish before quitting, if there is any.
export function registerCodexSharing(
  bridge: CodexBridge,
  pages: (address: string) => Promise<PageHost>,
): () => Promise<void> | undefined {
  const userData = app.getPath('userData');
  const reader = new SharedPageReader(pages);
  type Draft = CodexPagePreview & { url: string };
  let drafts = new WeakMap<AbortSignal, Draft>();
  let shared: Draft | undefined;
  let changing = false;
  const shutdown = new AbortController();
  const state = (): CodexSharingState =>
    shared === undefined ? { sharing: false } : { sharing: true, url: shared.url };
  bridge.route('/read-shared-page', {
    timeoutMs: 5000,
    handle: () => Promise.resolve(shared === undefined ? undefined : { title: shared.title, text: shared.text }),
  });

  async function stop(): Promise<void> {
    shared = undefined;
    drafts = new WeakMap();
    await Promise.all([reader.disable(), bridge.release(HOLDER)]);
  }

  handle('codex:get-state', state);
  handle('codex:preview', async (event, input: unknown): Promise<CodexPagePreview> => {
    const document = trustedDocument(event, 'codex:preview');
    if (typeof input !== 'string' || input.length > 8192) throw new Error('Enter the address of the page to preview.');
    if (changing || shutdown.signal.aborted) throw new Error('Page sharing is already changing.');
    if (shared !== undefined) throw new Error('Stop sharing the current page first.');
    changing = true;
    drafts.delete(document);
    const url = input.trim();
    let canceled: Promise<void> | undefined;
    const cancel = (): void => {
      canceled = reader.disable();
      // The preview finally block awaits cleanup even if the originating renderer has gone away.
      void canceled.catch(() => undefined);
    };
    document.addEventListener('abort', cancel, { once: true });
    try {
      await reader.enable(url);
      const { title, text } = previewText(await reader.read());
      shutdown.signal.throwIfAborted();
      const id = randomUUID();
      if (trustedDocument(event, 'codex:preview') !== document)
        throw new Error('Preview the page again before sharing.');
      drafts.set(document, { id, title, text, url });
      return { id, title, text };
    } finally {
      try {
        document.removeEventListener('abort', cancel);
        await (canceled ?? reader.disable());
      } finally {
        changing = false;
      }
    }
  });
  handle('codex:discard-preview', (event, id: unknown) => {
    const document = trustedDocument(event, 'codex:discard-preview');
    if (typeof id === 'string' && drafts.get(document)?.id === id) drafts.delete(document);
  });
  handle('codex:share', async (event, id: unknown) => {
    const document = trustedDocument(event, 'codex:share');
    const draft = drafts.get(document);
    if (draft === undefined || draft.id !== id) throw new Error('Preview the page again before sharing.');
    if (changing || shutdown.signal.aborted || shared !== undefined)
      throw new Error('Page sharing is already changing.');
    drafts = new WeakMap();
    changing = true;
    try {
      await bridge.hold(HOLDER);
      shutdown.signal.throwIfAborted();
      if (document !== trustedDocument(event, 'codex:share')) throw new Error('Preview the page again before sharing.');
      shared = draft;
      return state();
    } catch (error) {
      await stop();
      throw error;
    } finally {
      changing = false;
    }
  });
  handle('codex:stop', async () => {
    if (changing) throw new Error('Page sharing is still starting. Try again in a moment.');
    changing = true;
    try {
      await stop();
      return state();
    } finally {
      changing = false;
    }
  });
  handle('codex:copy-command', () => clipboard.writeText(setupCommand(userData)));
  return () => {
    shutdown.abort();
    return changing || shared !== undefined ? stop() : undefined;
  };
}
