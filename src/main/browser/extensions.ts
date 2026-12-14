import { app, dialog, session, webContents } from 'electron';
import type {
  BaseWindow,
  ContextMenuParams,
  Extension,
  MessageBoxOptions,
  Session,
  WebContents,
  WebFrameMain,
} from 'electron';
import { ElectronChromeExtensions } from 'electron-chrome-extensions';
import {
  describeIncrease,
  extensionLabel,
  extensionName,
  identifyMenuItems,
  installAccessDetails,
  menuOwnerNames,
} from '../extension-access';
import { EXTENSION_ID, ExtensionPackages } from './extension-packages';
import { protectMenuRendering } from './extension-menus';
import type { Staged } from './extension-packages';
import { enforceExtensionAccess, extensionPage } from './extension-policy';
import { ExtensionUpdates } from './extension-updates';
import { serveWebStore } from './web-store';

export interface ExtensionHost {
  createTab(url: string | undefined, active: boolean): [WebContents, BaseWindow];
  selectTab(contents: WebContents): void;
  removeTab(contents: WebContents): void;
  createWindow(url: string | undefined): BaseWindow;
  removeWindow(window: Electron.BaseWindow): void;
  selectedTab(toolbar: WebContents): number | undefined;
  windowOf(contents: WebContents): BaseWindow | undefined;
}

export interface Installed {
  id: string;
  name: string;
  options: string | undefined;
  updateWaiting: boolean;
}

interface Manifest {
  options_page?: unknown;
  options_ui?: { page?: unknown };
}

function ask(owner: BaseWindow | undefined, options: MessageBoxOptions): Promise<{ response: number }> {
  return owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options);
}

async function approve(
  owner: BaseWindow | undefined,
  message: string,
  detail: string,
  action: string,
): Promise<boolean> {
  const limit = 640;
  const pages: string[] = [];
  let left = detail;
  while (left.length > limit) {
    const breakAt = Math.max(left.lastIndexOf('\n', limit), left.lastIndexOf(' ', limit));
    const end = breakAt > 0 ? breakAt : limit;
    pages.push(left.slice(0, end));
    left = left.slice(end).trimStart();
  }
  pages.push(left);
  for (const [i, page] of pages.entries()) {
    const next = i + 1 < pages.length;
    const { response } = await ask(owner, {
      type: 'question',
      message,
      detail: pages.length > 1 ? `Permissions (${String(i + 1)} of ${String(pages.length)})\n\n${page}` : page,
      buttons: [next ? 'Continue' : action, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
  }
  return true;
}

export class Extensions {
  private readonly api: ElectronChromeExtensions;
  private readonly listeners = new Set<() => void>();
  private readonly loaded = new Map<string, Extension>();
  private readonly packages = new ExtensionPackages(app.getPath('userData'));
  private readonly updates: ExtensionUpdates;

  constructor(
    private readonly browsing: Session,
    private readonly host: ExtensionHost,
  ) {
    let openTabs = 0;
    let openWindows = 0;
    this.api = new ElectronChromeExtensions({
      session: browsing,
      createTab: (details: { url?: string; active?: boolean }) => {
        if (openTabs >= 32) throw new Error('Too many tabs opened by extensions.');
        const opened = host.createTab(details.url, details.active !== false);
        openTabs++;
        opened[0].once('destroyed', () => {
          openTabs--;
        });
        return Promise.resolve(opened);
      },
      selectTab: (contents) => {
        host.selectTab(contents);
      },
      removeTab: (contents) => {
        host.removeTab(contents);
      },
      createWindow: (details: { url?: string | string[] }) => {
        if (openWindows >= 8) throw new Error('Too many windows opened by extensions.');
        const window = host.createWindow(Array.isArray(details.url) ? details.url[0] : details.url);
        openWindows++;
        window.once('closed', () => {
          openWindows--;
        });
        return Promise.resolve(window);
      },
      removeWindow: (window) => {
        host.removeWindow(window);
      },
    });
    enforceExtensionAccess(this.api, session.defaultSession, (toolbar) => host.selectedTab(toolbar));
    protectMenuRendering(this.api);
    ElectronChromeExtensions.handleCRXProtocol(session.defaultSession);
    const changed = (): void => {
      for (const listener of this.listeners) listener();
    };
    for (const extension of browsing.extensions.getAllExtensions()) this.loaded.set(extension.id, extension);
    browsing.extensions.on('extension-loaded', (_event, extension) => {
      this.loaded.set(extension.id, extension);
      changed();
    });
    browsing.extensions.on('extension-unloaded', (_event, extension) => {
      this.loaded.delete(extension.id);
      changed();
    });
    this.updates = new ExtensionUpdates(browsing, this.packages, changed);
  }

  async start(): Promise<string[]> {
    const unstarted = await serveWebStore(this.browsing, this.packages, {
      confirmInstall: (staged, frame) => this.confirm(staged, frame),
      confirmRemoval: (extension, frame) => this.remove(extension.id, this.owner(frame)),
    });
    this.updates.start();
    return unstarted;
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  addTab(contents: WebContents, window: BaseWindow): void {
    const clearFavicon = (): void => {
      delete (contents as WebContents & { favicon?: string }).favicon;
    };
    const navigating = (event: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      if (event.isMainFrame && !event.isSameDocument) clearFavicon();
    };
    contents.on('did-start-navigation', navigating);
    contents.on('did-redirect-navigation', navigating);
    contents.on('did-navigate', () => {
      clearFavicon();
      contents.emit('tab-updated');
    });
    this.api.addTab(contents, window);
  }

  selectTab(contents: WebContents): void {
    this.api.selectTab(contents);
  }

  menuItems(contents: WebContents, params: ContextMenuParams): Electron.MenuItem[] {
    const items = this.api.getContextMenuItems(contents, params);
    const owners = menuOwnerNames(this.loaded.values());
    const actions = items.flatMap((item) => {
      const grouped = item.id.startsWith('group');
      const id = (grouped ? item.id.slice('group'.length) : item.id.split('/')[0]) ?? '';
      const owner = owners.get(id);
      return owner === undefined
        ? []
        : [{ id, item, label: grouped ? owner : `${owner} — ${extensionName(item.label)}` }];
    });
    return identifyMenuItems(actions).map(({ item, label }) => {
      item.label = label;
      return item;
    });
  }

  installed(): Installed[] {
    const owners = menuOwnerNames(this.loaded.values());
    return [...this.loaded.values()].map((extension) => {
      const manifest = extension.manifest as Manifest;
      const page = manifest.options_ui?.page ?? manifest.options_page;
      return {
        id: extension.id,
        name: owners.get(extension.id) ?? extension.id,
        options: extensionPage(extension.id, page),
        updateWaiting: this.updates.needsApproval(extension.id),
      };
    });
  }

  async remove(id: string, owner: BaseWindow | undefined): Promise<boolean> {
    const extension = this.browsing.extensions.getExtension(id);
    if (extension === null || !EXTENSION_ID.test(extension.id)) return false;
    const { response } = await ask(owner, {
      type: 'question',
      message: `Remove ${extensionLabel(extension.name)} from browserclaw desktop?\nExtension ID ${extension.id}`,
      buttons: ['Remove', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    return this.packages.exclusively(extension.id, async () => {
      if (this.browsing.extensions.getExtension(extension.id) === null) return false;
      try {
        await this.packages.remove(extension.id, () => {
          this.browsing.extensions.removeExtension(extension.id);
        });
      } catch {
        await ask(owner?.isDestroyed() === true ? undefined : owner, {
          type: 'error',
          message: 'browserclaw desktop could not finish removing this extension.',
          detail: 'Check that the app can write to your browser profile, then try Remove again.',
        });
        return false;
      }
      this.updates.forget(extension.id);
      return true;
    });
  }

  async update(id: string, owner: BaseWindow | undefined): Promise<void> {
    try {
      await this.updates.update(id, (current, staged) =>
        approve(
          owner,
          `Update ${extensionLabel(current.name)}?\nNew version name ${extensionLabel(staged.name)}\nExtension ID ${current.id}`,
          describeIncrease(current.manifest, staged.manifest),
          'Update',
        ),
      );
    } catch (error) {
      await ask(owner?.isDestroyed() === true ? undefined : owner, {
        type: 'error',
        message: 'browserclaw desktop could not update this extension.',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private owner(frame: WebFrameMain): BaseWindow | undefined {
    const page = webContents.fromFrame(frame);
    return page === undefined ? undefined : this.host.windowOf(page);
  }

  private confirm(staged: Staged, frame: WebFrameMain): Promise<boolean> {
    return approve(
      this.owner(frame),
      `Add ${extensionLabel(staged.name)} to browserclaw desktop?\nExtension ID ${staged.id}`,
      installAccessDetails(staged.manifest),
      'Add Extension',
    );
  }
}
