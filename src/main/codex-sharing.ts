import { app, clipboard } from 'electron';
import { join } from 'node:path';
import type { CodexSharingState } from '../shared/api';
import type { CodexBridge } from './codex-bridge';
import { SharedPageReader, sharedPageRoute } from './shared-page';
import type { PageHost } from './shared-page';
import { handle } from './trusted-ipc';

const HOLDER = 'page-sharing';

function setupCommand(userData: string): string {
  const server = app.isPackaged
    ? join(process.resourcesPath, 'codex-mcp.cjs')
    : join(app.getAppPath(), 'dist', 'tools', 'scripts', 'codex-mcp.cjs');
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  return `codex mcp add browserclaw_keela --env ELECTRON_RUN_AS_NODE=1 -- ${quote(process.execPath)} ${quote(server)} --user-data ${quote(userData)}`;
}

// Returns the work to finish before quitting, if there is any.
export function registerCodexSharing(
  bridge: CodexBridge,
  pages: () => Promise<PageHost>,
): () => Promise<void> | undefined {
  const userData = app.getPath('userData');
  const reader = new SharedPageReader(pages);
  bridge.route('/read-shared-page', sharedPageRoute(reader));
  let sharedUrl: string | undefined;
  let changing = false;
  const shutdown = new AbortController();
  const state = (): CodexSharingState =>
    reader.enabled && sharedUrl !== undefined ? { sharing: true, url: sharedUrl } : { sharing: false };

  async function stop(): Promise<void> {
    sharedUrl = undefined;
    await Promise.all([reader.disable(), bridge.release(HOLDER)]);
  }

  handle('codex:get-state', state);
  handle('codex:share', async (_event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 8192) throw new Error('Enter the address of the page to share.');
    if (changing || shutdown.signal.aborted) throw new Error('Page sharing is already changing.');
    if (state().sharing) throw new Error('Stop sharing the current page first.');
    changing = true;
    try {
      await reader.enable(url.trim());
      shutdown.signal.throwIfAborted();
      await bridge.hold(HOLDER);
      shutdown.signal.throwIfAborted();
      sharedUrl = url.trim();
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
    return changing || sharedUrl !== undefined ? stop() : undefined;
  };
}
