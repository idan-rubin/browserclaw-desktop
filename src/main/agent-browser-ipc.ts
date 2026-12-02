import { app, dialog } from 'electron';
import { AgentBrowser } from './agent-browser';
import type { AgentChrome } from './agent-browser';
import type { AgentControls, BrowserShell } from './browser/shell';
import type { CodexBridge } from './codex-bridge';
import { guardPopupRequests } from './popup-guard';
import { TabTransport } from './tab-transport';
import { broadcast, handle } from './trusted-ipc';

const HOLDER = 'agent-browser';

function openAgentWindow(shell: BrowserShell): AgentChrome {
  const window = shell.open({ agent: true });
  const inspector = window.toolbar.webContents.debugger;
  inspector.attach('1.3');
  const transport = new TabTransport(
    {
      close: () => {
        void window.close();
      },
      send: (method, params, sessionId) => inspector.sendCommand(method, params, sessionId) as Promise<unknown>,
      onEvent: (listener) => {
        inspector.on('message', (_event, method, params: unknown, sessionId) => {
          listener(method, params, sessionId);
        });
      },
      onClose: (listener) => {
        inspector.once('detach', () => {
          listener();
          void window.close();
        });
      },
    },
    {
      list: () => window.targets(),
      open: (url, background) => window.newAgentTarget(url, background),
      close: (targetId) => {
        window.closeTargetKeepingWindow(targetId);
      },
      show: (targetId) => {
        window.showTarget(targetId);
      },
      bounds: () => window.bounds(),
      onOpened: (listener) => {
        window.onTabOpened((targetId, openedByPage) => {
          if (openedByPage === undefined) {
            listener(targetId);
            return;
          }
          const held = guardPopupRequests(openedByPage.id, targetId);
          openedByPage.once('destroyed', () => {
            held.close();
          });
          listener(targetId, held);
        });
      },
      onClosed: (listener) => {
        window.onTabClosed(listener);
      },
    },
  );
  void window.closed.then(() => {
    transport.close();
  });
  const chrome: AgentChrome = {
    transport,
    exited: window.closed,
    beginPrivateSignIn: () => {
      window.beginPrivateSignIn();
    },
    finishPrivateSignIn: (signal) => window.finishPrivateSignIn(signal),
    stop: () => window.close(),
  };
  if (process.env.BROWSERCLAW_TEST === '1') {
    const main = globalThis as typeof globalThis & { __browserclawTestAgentChrome?: AgentChrome };
    main.__browserclawTestAgentChrome = chrome;
    void chrome.exited.then(() => {
      if (main.__browserclawTestAgentChrome === chrome) delete main.__browserclawTestAgentChrome;
    });
  }
  return chrome;
}

export function registerAgentBrowser(
  bridge: CodexBridge,
  shell: BrowserShell,
  onChange: () => void,
): { controls: AgentControls; finish: () => Promise<void> | undefined } {
  const browser = new AgentBrowser(
    app.getPath('userData'),
    async () => {
      await bridge.hold(HOLDER);
      try {
        const chrome = openAgentWindow(shell);
        void chrome.exited.then(() => bridge.release(HOLDER)).catch(() => undefined);
        return chrome;
      } catch (error) {
        await bridge.release(HOLDER);
        throw error;
      }
    },
    (state) => {
      broadcast('agent-browser:state', state);
      shell.refresh();
      onChange();
    },
  );
  for (const [path, route] of Object.entries(browser.routes())) bridge.route(path, route);

  handle('agent-browser:get-state', () => browser.state());
  handle('agent-browser:open', async () => {
    await browser.start();
    return browser.state();
  });
  handle('agent-browser:close', async () => {
    await browser.stop();
    return browser.state();
  });
  handle('agent-browser:take-control', () => {
    browser.takeControl();
    return browser.state();
  });
  handle('agent-browser:hand-back', async () => {
    await browser.handBack();
    return browser.state();
  });
  return {
    controls: {
      state: () => browser.state(),
      open: () => browser.start(),
      close: () => browser.stop(),
      takeControl: () => {
        browser.takeControl();
      },
      handBack: () => {
        void browser.handBack().catch((error: unknown) => {
          if (error instanceof Error && error.name === 'AbortError') return;
          dialog.showErrorBox(
            'Could not hand back the browser',
            `${error instanceof Error ? error.message : String(error)}\n\nThe agent is still disconnected.`,
          );
        });
      },
    },
    finish: async () => {
      try {
        if (browser.busy) await browser.stop();
      } finally {
        await bridge.release(HOLDER);
      }
    },
  };
}
