import { app, dialog, Menu, shell as desktop } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerAgentBrowser } from './agent-browser-ipc';
import { APP_NAME, menuTemplate } from './browser/menu';
import { BackgroundPages } from './browser/background-pages';
import { registerOwnPages } from './browser/own-pages';
import { BrowserShell } from './browser/shell';
import { CodexBridge } from './codex-bridge';
import { registerCodexSharing } from './codex-sharing';
import { localFilesAreIsolated } from './browser/local-files';
import { Library } from './library';
import { Permissions } from './permissions';
import { SessionStore } from './session-store';

if (process.env.BROWSERCLAW_KEELA_TEST === '1') {
  const dir = process.env.BROWSERCLAW_KEELA_USER_DATA;
  if (dir !== undefined && dir !== '') app.setPath('userData', dir);
}

const isLink = (text: string): boolean => /^https?:\/\//i.test(text);

function browserUserAgent(fallback: string): string {
  const platform = /^Mozilla\/5\.0 \(([^)]+)\)/.exec(fallback)?.[1] ?? 'Macintosh; Intel Mac OS X 10_15_7';
  const major = process.versions.chrome.split('.')[0] ?? '';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let shell: BrowserShell | undefined;
  const waiting = process.argv.slice(1).filter(isLink);
  const openLink = (url: string): void => {
    if (shell === undefined) waiting.push(url);
    else shell.openLink(url);
  };
  app.userAgentFallback = browserUserAgent(app.userAgentFallback);
  registerOwnPages();

  app.on('open-url', (event, url) => {
    event.preventDefault();
    openLink(url);
  });
  app.on('open-file', (event, path) => {
    event.preventDefault();
    openLink(pathToFileURL(path).href);
  });
  app.on('second-instance', (_event, argv) => {
    const links = argv.slice(1).filter(isLink);
    for (const link of links) openLink(link);
    if (links.length === 0) (shell?.current() ?? shell?.open())?.focus();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  void app.whenReady().then(async () => {
    if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '..', '..', 'resources', 'icon.png'));
    app.setAboutPanelOptions({ applicationName: APP_NAME });
    const userData = app.getPath('userData');
    const browser = new BrowserShell(
      new Library(join(userData, 'library.json')),
      new Permissions(join(userData, 'permissions.json')),
      new Permissions(join(userData, 'agent-permissions.json')),
      new SessionStore(join(userData, 'session.json')),
      app.isPackaged || (await localFilesAreIsolated(process.execPath).catch(() => false)),
    );
    try {
      const unstarted = await browser.start();
      if (unstarted.length > 0) {
        const one = unstarted.length === 1;
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message: one ? 'An installed extension could not start.' : 'Some installed extensions could not start.',
          detail: `${unstarted.join('\n')}\n\nkeela can open without ${one ? 'it' : 'them'}. Pages will load without ${one ? 'its' : 'their'} protection and features.`,
          buttons: [
            one ? 'Open Without It' : 'Open Without Them',
            'Restart',
            'Show Extensions Folder and Quit',
            'Quit',
          ],
          defaultId: 0,
          cancelId: 3,
        });
        if (response !== 0) {
          if (response === 1) app.relaunch();
          if (response === 2) desktop.showItemInFolder(join(userData, 'Extensions'));
          app.quit();
          return;
        }
      }
    } catch (error) {
      const { response } = await dialog.showMessageBox({
        type: 'error',
        message: 'keela could not load your installed extensions.',
        detail: `Your saved tabs will reopen after your extensions load.\n\n${error instanceof Error ? error.message : String(error)}`,
        buttons: ['Quit', 'Restart', 'Show Extensions Folder and Quit'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1) app.relaunch();
      if (response === 2) desktop.showItemInFolder(join(userData, 'Extensions'));
      app.quit();
      return;
    }
    app.on('before-quit', () => {
      browser.freeze();
    });
    shell = browser;
    const showMenu = (): void => {
      Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(browser)));
    };
    const bridge = new CodexBridge(userData);
    const agent = registerAgentBrowser(bridge, browser, showMenu);
    browser.agent = agent.controls;
    browser.permissions.onChange = showMenu;
    browser.agentPermissions.onChange = showMenu;
    browser.library.onChange(showMenu);
    browser.extensions.onChange(showMenu);
    app.on('did-become-active', showMenu);
    showMenu();

    const pageBridge = new CodexBridge(userData, 'page');
    const cleanups = [
      registerCodexSharing(pageBridge, (address) => Promise.resolve(new BackgroundPages(address))),
      agent.finish,
    ];
    app.once('will-quit', (event) => {
      const pending = cleanups.map((cleanup) => cleanup()).filter((work) => work !== undefined);
      if (pending.length === 0) return;
      event.preventDefault();
      // app.quit() during a quit can leave the main process running after the last window closes.
      void Promise.allSettled(pending).then(() => {
        app.exit(0);
      });
    });
    if (!browser.restore() && waiting.length === 0) browser.open();
    for (const link of waiting.splice(0)) browser.openLink(link);

    app.on('activate', () => {
      if (browser.count() === 0) browser.open();
    });
  });
}
