import { app, BrowserWindow, ipcMain } from 'electron';
import { join } from 'node:path';
import { AgentBrowser } from './agent-browser';
import { findChrome, launchAgentChrome } from './agent-chrome';
import type { AgentChrome } from './agent-chrome';
import type { CodexBridge } from './codex-bridge';

const HOLDER = 'agent-browser';

async function launch(userData: string): Promise<AgentChrome> {
  const testing = process.env.BROWSERCLAW_KEELA_TEST === '1';
  const fixture = testing ? (process.env.BROWSERCLAW_TEST_CHROME_EXECUTABLE ?? '') : '';
  return launchAgentChrome({
    executable: fixture !== '' ? fixture : findChrome(),
    profile: join(userData, 'agent-browser-profile'),
    extraArgs: testing
      ? [
          '--disable-background-networking',
          '--disable-sync',
          '--use-mock-keychain',
          '--password-store=basic',
          ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        ]
      : [],
  });
}

// Returns the work to finish before quitting, if there is any.
export function registerAgentBrowser(bridge: CodexBridge): () => Promise<void> | undefined {
  const userData = app.getPath('userData');
  const browser = new AgentBrowser(
    userData,
    () => launch(userData),
    (state) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('agent-browser:state', state);
      if (!state.running) void bridge.release(HOLDER).catch(() => undefined);
    },
  );
  for (const [path, route] of Object.entries(browser.routes())) bridge.route(path, route);

  ipcMain.handle('agent-browser:get-state', () => browser.state());
  ipcMain.handle('agent-browser:open', async () => {
    await bridge.hold(HOLDER);
    try {
      await browser.start();
    } catch (error) {
      await bridge.release(HOLDER);
      throw error;
    }
    return browser.state();
  });
  ipcMain.handle('agent-browser:close', async () => {
    await browser.stop();
    return browser.state();
  });
  ipcMain.handle('agent-browser:take-control', () => {
    browser.takeControl();
    return browser.state();
  });
  ipcMain.handle('agent-browser:hand-back', () => {
    browser.handBack();
    return browser.state();
  });
  return () => (browser.busy ? browser.stop() : undefined);
}
