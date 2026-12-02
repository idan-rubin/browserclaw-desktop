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
import { setTimeout as delay } from 'node:timers/promises';
import { describeAccess, describeIncrease } from '../extension-access';
import { EXTENSION_ID, ExtensionPackages } from './extension-packages';
import type { Staged } from './extension-packages';
import { enforceExtensionAccess, extensionPage } from './extension-policy';
import { ExtensionUpdates } from './extension-updates';
import { serveWebStore } from './web-store';

const START_PATIENCE_MS = 3000;

export interface ExtensionHost {
  createTab(url: string | undefined, active: boolean): [WebContents, BaseWindow];
  selectTab(contents: WebContents): void;
  removeTab(contents: WebContents): void;
  createWindow(url: string | undefined): BaseWindow;
  removeWindow(window: Electron.BaseWindow): void;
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

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function ask(owner: BaseWindow | undefined, options: MessageBoxOptions): Promise<{ response: number }> {
  return owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options);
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
    this.api = new ElectronChromeExtensions({
      session: browsing,
      createTab: (details: { url?: string; active?: boolean }) =>
        Promise.resolve(host.createTab(details.url, details.active !== false)),
      selectTab: (contents) => {
        host.selectTab(contents);
      },
      removeTab: (contents) => {
        host.removeTab(contents);
      },
      createWindow: (details: { url?: string | string[] }) =>
        Promise.resolve(host.createWindow(strings([details.url].flat())[0])),
      removeWindow: (window) => {
        host.removeWindow(window);
      },
    });
    enforceExtensionAccess(this.api, session.defaultSession);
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

  start(): Promise<void> {
    const loading = serveWebStore(this.browsing, this.packages, {
      confirmInstall: (staged, frame) => this.confirm(staged, frame),
      confirmRemoval: (extension, frame) => this.remove(extension.id, this.owner(frame)),
    }).then(
      () => {
        this.updates.start();
      },
      (error: unknown) => {
        console.error('browserclaw could not load its extensions.', error);
      },
    );
    return Promise.race([loading, delay(START_PATIENCE_MS)]);
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  addTab(contents: WebContents, window: BaseWindow): void {
    this.api.addTab(contents, window);
  }

  selectTab(contents: WebContents): void {
    this.api.selectTab(contents);
  }

  menuItems(contents: WebContents, params: ContextMenuParams): Electron.MenuItem[] {
    return this.api.getContextMenuItems(contents, params);
  }

  installed(): Installed[] {
    return [...this.loaded.values()].map((extension) => {
      const manifest = extension.manifest as Manifest;
      const page = manifest.options_ui?.page ?? manifest.options_page;
      return {
        id: extension.id,
        name: extension.name,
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
      message: `Remove “${extension.name}” from browserclaw?`,
      buttons: ['Remove', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return false;
    return this.packages.exclusively(extension.id, async () => {
      if (this.browsing.extensions.getExtension(extension.id) === null) return false;
      this.browsing.extensions.removeExtension(extension.id);
      await this.packages.remove(extension.id);
      this.updates.forget(extension.id);
      return true;
    });
  }

  update(id: string, owner: BaseWindow | undefined): Promise<void> {
    return this.updates.update(id, async (current, staged) => {
      const { response } = await ask(owner, {
        type: 'question',
        message: `Update “${staged.name}”?`,
        detail: `The new version asks for more than the one you have.\n\n${describeIncrease(current.manifest, staged.manifest)}`,
        buttons: ['Update', 'Not Now'],
        defaultId: 1,
        cancelId: 1,
      });
      return response === 0;
    });
  }

  private owner(frame: WebFrameMain): BaseWindow | undefined {
    const page = webContents.fromFrame(frame);
    return page === undefined ? undefined : this.host.windowOf(page);
  }

  private async confirm(staged: Staged, frame: WebFrameMain): Promise<boolean> {
    const { response } = await ask(this.owner(frame), {
      type: 'question',
      message: `Add “${staged.name}” to browserclaw?`,
      detail: `${describeAccess(staged.manifest)}\n\nExtensions run in your personal browsing windows.`,
      buttons: ['Add Extension', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    return response === 0;
  }
}
