import { dialog, session, webContents } from 'electron';
import type { BaseWindow, ContextMenuParams, MessageBoxOptions, Session, WebContents, WebFrameMain } from 'electron';
import { ElectronChromeExtensions } from 'electron-chrome-extensions';
import { installChromeWebStore, uninstallExtension } from 'electron-chrome-web-store';
import { setTimeout as delay } from 'node:timers/promises';

export const WEB_STORE = 'https://chromewebstore.google.com/';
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
}

interface Manifest {
  permissions?: unknown;
  host_permissions?: unknown;
  options_page?: unknown;
  options_ui?: { page?: unknown };
}

interface Install {
  localizedName: string;
  manifest: object;
  frame: WebFrameMain;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function access(manifest: Manifest): string {
  const wanted = [...strings(manifest.permissions), ...strings(manifest.host_permissions)];
  return wanted.length === 0 ? 'It asks for no special access.' : `It asks for: ${wanted.join(', ')}.`;
}

function ask(owner: BaseWindow | undefined, options: MessageBoxOptions): Promise<{ response: number }> {
  return owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options);
}

export class Extensions {
  private readonly api: ElectronChromeExtensions;
  private readonly listeners = new Set<() => void>();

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
    ElectronChromeExtensions.handleCRXProtocol(session.defaultSession);
    const changed = (): void => {
      for (const listener of this.listeners) listener();
    };
    browsing.extensions.on('extension-loaded', changed);
    browsing.extensions.on('extension-unloaded', changed);
  }

  start(): Promise<void> {
    const loading = installChromeWebStore({
      session: this.browsing,
      beforeInstall: (details) => this.confirm(details),
    }).catch((error: unknown) => {
      console.error('keela could not load its extensions.', error);
    });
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
    return this.browsing.extensions.getAllExtensions().map((extension) => {
      const manifest = extension.manifest as Manifest;
      const page = manifest.options_ui?.page ?? manifest.options_page;
      return {
        id: extension.id,
        name: extension.name,
        options: typeof page === 'string' ? new URL(page, extension.url).href : undefined,
      };
    });
  }

  async remove(id: string, owner: BaseWindow | undefined): Promise<void> {
    const extension = this.browsing.extensions.getExtension(id);
    if (extension === null) return;
    const { response } = await ask(owner, {
      type: 'question',
      message: `Remove “${extension.name}” from keela?`,
      buttons: ['Remove', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response === 0) await uninstallExtension(id, { session: this.browsing });
  }

  private async confirm(install: Install): Promise<{ action: 'allow' | 'deny' }> {
    const page = webContents.fromFrame(install.frame);
    const { response } = await ask(page === undefined ? undefined : this.host.windowOf(page), {
      type: 'question',
      message: `Add “${install.localizedName}” to keela?`,
      detail: `${access(install.manifest)}\n\nExtensions run in every keela window, including the agent window.`,
      buttons: ['Add Extension', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    return { action: response === 0 ? 'allow' : 'deny' };
  }
}
