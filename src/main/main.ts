import { app, autoUpdater, dialog, Menu, shell as desktop } from 'electron';
import { mkdirSync, readFileSync } from 'node:fs';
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
import { startUpdates } from './updates';
import { startChoice, unloadedPrompt, unstartedPrompt } from './unstarted-extensions';

const testData = process.env.BROWSERCLAW_TEST === '1' ? process.env.BROWSERCLAW_USER_DATA : undefined;
if (testData !== undefined && testData !== '') {
  app.setPath('userData', testData);
} else if (!app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
  // Stock Electron cannot read the packaged app's encrypted cookie store.
  const development = join(app.getPath('appData'), 'browserclaw Development');
  mkdirSync(development, { recursive: true, mode: 0o700 });
  app.setPath('userData', development);
  app.setPath('sessionData', development);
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
  const shutdown = new AbortController();
  app.on('before-quit', () => {
    shutdown.abort();
    shell?.freeze();
  });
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
    const browserclawVersion = readFileSync(join(__dirname, 'browserclaw-version.txt'), 'utf8').trim();
    const versions = `Desktop version ${app.getVersion()}\nBrowserClaw version ${browserclawVersion}`;
    app.setAboutPanelOptions({
      applicationName: `${APP_NAME} desktop`,
      applicationVersion: process.platform === 'darwin' ? '' : versions,
      version: '',
      ...(process.platform === 'darwin' ? { credits: versions } : {}),
    });
    const userData = app.getPath('userData');
    const browser = new BrowserShell(
      new Library(join(userData, 'library.json')),
      new Permissions(join(userData, 'permissions.json')),
      new Permissions(join(userData, 'agent-permissions.json')),
      new SessionStore(join(userData, 'session.json')),
      app.isPackaged || (await localFilesAreIsolated(process.execPath).catch(() => false)),
    );
    const prompt = await browser
      .start()
      .then((unstarted) => (unstarted.length > 0 ? unstartedPrompt(unstarted) : undefined), unloadedPrompt);
    if (prompt !== undefined && !shutdown.signal.aborted) {
      const choice = startChoice((await dialog.showMessageBox(prompt)).response);
      if (choice !== 'open') {
        if (choice === 'restart') app.relaunch();
        if (choice === 'show-folder') desktop.showItemInFolder(join(userData, 'Extensions'));
        app.quit();
        return;
      }
    }
    if (shutdown.signal.aborted) return;
    browser.allowWindows();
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

    if (!app.isPackaged || process.platform !== 'darwin' || process.env.BROWSERCLAW_TEST === '1') return;
    const packageFile = join(app.getAppPath(), 'package.json');
    const manifest = JSON.parse(readFileSync(packageFile, 'utf8')) as Record<string, unknown>;
    if (manifest.updateChannel !== 'release') return;
    startUpdates(autoUpdater, {
      platform: process.platform,
      arch: process.arch,
      version: app.getVersion(),
      shutdown: shutdown.signal,
      restart: async () => {
        const { response } = await dialog.showMessageBox({
          type: 'info',
          message: `A new version of ${APP_NAME} is ready`,
          detail:
            'Your personal web and local-file tabs will reopen. Restarting ends active agent sessions and page sharing. Choose Later to update the next time you open the app.',
          buttons: ['Restart', 'Later'],
          defaultId: 0,
          cancelId: 1,
        });
        return response === 0;
      },
      beforeRestart: () => {
        browser.freeze();
      },
      quitAfterInstallFailure: () => {
        try {
          dialog.showErrorBox(
            'Could not restart to install the update',
            'browserclaw will quit. Open it again to restore your saved tabs.',
          );
        } finally {
          app.quit();
        }
      },
    });
  });
}
