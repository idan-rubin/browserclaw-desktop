import { app, clipboard, ipcMain } from 'electron';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Browser, BrowserType } from 'playwright-core';
import type { CodexSharingState } from '../shared/api';
import { CodexBridge } from './codex-bridge';
import { SharedPageReader } from './shared-page';

function connectChrome(): Promise<Browser> {
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), '.stage');
  const fromService = createRequire(join(resources, 'service', 'package.json'));
  const { chromium } = fromService('playwright-core') as { chromium: BrowserType };
  // The packaged test uses a disposable Chrome profile with a pre-approved local connection.
  const fixture =
    process.env.BROWSERCLAW_DESKTOP_TEST === '1' ? process.env.BROWSERCLAW_DESKTOP_TEST_CHROME_WS : undefined;
  if (fixture !== undefined && !/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(fixture)) {
    throw new Error('The Chrome test endpoint must belong to a local fixture.');
  }
  return chromium.connectOverCDP(fixture ?? 'chrome', { noDefaults: true, timeout: 60_000 }).catch(() => {
    throw new Error(
      'Chrome did not connect. Open Chrome 144 or later, enable remote debugging at chrome://inspect/#remote-debugging, and allow the connection when you share again.',
    );
  });
}

function setupCommand(userData: string): string {
  const server = app.isPackaged
    ? join(process.resourcesPath, 'codex-mcp.cjs')
    : join(app.getAppPath(), 'dist', 'tools', 'scripts', 'codex-mcp.cjs');
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  return `codex mcp add browserclaw_desktop --env ELECTRON_RUN_AS_NODE=1 -- ${quote(process.execPath)} ${quote(server)} --user-data ${quote(userData)}`;
}

export function registerCodexSharing(): void {
  const userData = app.getPath('userData');
  const reader = new SharedPageReader(connectChrome);
  const bridge = new CodexBridge(userData, () => reader.read());
  let sharedUrl: string | undefined;
  let changing = false;
  const shutdown = new AbortController();
  const state = (): CodexSharingState =>
    reader.enabled && sharedUrl !== undefined ? { sharing: true, url: sharedUrl } : { sharing: false };

  async function stop(): Promise<void> {
    sharedUrl = undefined;
    await Promise.all([reader.disable(), bridge.stop()]);
  }

  ipcMain.handle('codex:get-state', state);
  ipcMain.handle('codex:share', async (_event, url: unknown) => {
    if (typeof url !== 'string' || url.length > 8192) throw new Error('Enter the address of the page to share.');
    if (changing || shutdown.signal.aborted) throw new Error('A Chrome connection is already being updated.');
    if (state().sharing) throw new Error('Stop sharing the current page first.');
    changing = true;
    try {
      await reader.enable(url.trim());
      shutdown.signal.throwIfAborted();
      await bridge.start();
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
  ipcMain.handle('codex:stop', async () => {
    if (changing) throw new Error('Finish the pending Chrome connection first.');
    changing = true;
    try {
      await stop();
      return state();
    } finally {
      changing = false;
    }
  });
  ipcMain.handle('codex:copy-command', () => clipboard.writeText(setupCommand(userData)));
  app.once('will-quit', (event) => {
    shutdown.abort();
    if (!changing && sharedUrl === undefined) return;
    event.preventDefault();
    // Windows are already closed. Re-entering app.quit() while Electron is quitting
    // can leave its main process running after the last window disappears.
    const exit = (): void => {
      app.exit(0);
    };
    void stop().then(exit, exit);
  });
}
