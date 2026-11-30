import { app } from 'electron';
import type { WebContents } from 'electron';
import { AgentBrowser } from './agent-browser';
import type { AgentChrome } from './agent-browser';
import type { AgentControls, BrowserShell } from './browser/shell';
import type { CodexBridge } from './codex-bridge';
import { TabTransport } from './tab-transport';
import type { PageGuard } from './tab-transport';
import { broadcast, handle } from './trusted-ipc';

const HOLDER = 'agent-browser';

function guard(page: WebContents): PageGuard {
  const inspector = page.debugger;
  inspector.attach('1.3');
  return {
    send: (method, params) => inspector.sendCommand(method, params) as Promise<unknown>,
    onEvent: (listener) => {
      inspector.on('message', (_event, method, params: unknown) => {
        listener(method, params);
      });
    },
    close: () => {
      if (!page.isDestroyed() && inspector.isAttached()) inspector.detach();
    },
  };
}

function openAgentWindow(shell: BrowserShell): AgentChrome {
  const window = shell.open({ agent: true });
  const inspector = window.toolbar.webContents.debugger;
  inspector.attach('1.3');
  const transport = new TabTransport(
    {
      send: (method, params, sessionId) => inspector.sendCommand(method, params, sessionId) as Promise<unknown>,
      onEvent: (listener) => {
        inspector.on('message', (_event, method, params: unknown, sessionId) => {
          listener(method, params, sessionId);
        });
      },
      onClose: (listener) => {
        inspector.once('detach', listener);
      },
    },
    {
      list: () => window.targets(),
      open: (url, background) => window.newTab(url, { background, keepFocus: true }),
      close: (targetId) => {
        window.closeTargetKeepingWindow(targetId);
      },
      show: (targetId) => {
        window.showTarget(targetId);
      },
      bounds: () => window.bounds(),
      onOpened: (listener) => {
        window.onTabOpened((targetId, openedByPage) => {
          listener(targetId, openedByPage === undefined ? undefined : guard(openedByPage));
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
  const chrome: AgentChrome = { transport, exited: window.closed, stop: () => window.close() };
  if (process.env.BROWSERCLAW_KEELA_TEST === '1') {
    const main = globalThis as typeof globalThis & { __keelaTestAgentChrome?: AgentChrome };
    main.__keelaTestAgentChrome = chrome;
    void chrome.exited.then(() => {
      if (main.__keelaTestAgentChrome === chrome) delete main.__keelaTestAgentChrome;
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
  handle('agent-browser:hand-back', () => {
    browser.handBack();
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
        browser.handBack();
      },
    },
    finish: () => (browser.busy ? browser.stop() : undefined),
  };
}
