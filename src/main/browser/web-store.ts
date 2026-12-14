import { app, ipcMain } from 'electron';
import type { Extension, IpcMainInvokeEvent, Session, WebFrameMain } from 'electron';
import { EXTENSION_ID } from './extension-packages';
import type { ExtensionPackages, Staged } from './extension-packages';

export const WEB_STORE = 'https://chromewebstore.google.com/';
const STORE_ORIGIN = new URL(WEB_STORE).origin;
const OLDEST_MANIFEST = 3;

const FIXED_ANSWERS: Record<string, unknown> = {
  'chromeWebstore.enableAppLauncher': true,
  'chromeWebstore.getBrowserLogin': '',
  'chromeWebstore.getFullChromeVersion': { version_number: process.versions.chrome, app_name: 'browserclaw desktop' },
  'chromeWebstore.getIsLauncherEnabled': true,
  'chromeWebstore.getMV2DeprecationStatus': 'soft_disable',
  'chromeWebstore.getReferrerChain': 'EgIIAA==',
  'chromeWebstore.getStoreLogin': '',
  'chromeWebstore.isInIncognitoMode': false,
  'chromeWebstore.isPendingCustodianApproval': false,
  'chromeWebstore.setStoreLogin': true,
};

interface Manifest {
  short_name?: unknown;
  description?: unknown;
  manifest_version?: unknown;
  homepage_url?: unknown;
  update_url?: unknown;
  options_page?: unknown;
  permissions?: unknown;
  host_permissions?: unknown;
  icons?: unknown;
}

export interface StoreHost {
  confirmInstall(staged: Staged, frame: WebFrameMain): Promise<boolean>;
  confirmRemoval(extension: Extension, frame: WebFrameMain): Promise<boolean>;
}

type Answer = (frame: WebFrameMain, ...args: unknown[]) => unknown;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function parsed(source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    return undefined;
  }
}

function described(extension: Extension): object {
  const manifest = extension.manifest as Manifest;
  const icons = typeof manifest.icons === 'object' && manifest.icons !== null ? Object.keys(manifest.icons) : [];
  const options = text(manifest.options_page);
  return {
    description: text(manifest.description),
    enabled: true,
    homepageUrl: text(manifest.homepage_url),
    hostPermissions: Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [],
    icons: icons.map((size) => ({
      size: Number.parseInt(size, 10),
      url: `chrome://extension-icon/${extension.id}/${size}/0`,
    })),
    id: extension.id,
    installType: 'normal',
    isApp: false,
    mayDisable: false,
    name: extension.name,
    offlineEnabled: false,
    optionsUrl: options === '' ? '' : `chrome-extension://${extension.id}/${options}`,
    permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
    shortName: text(manifest.short_name) || extension.name,
    type: 'extension',
    updateUrl: text(manifest.update_url),
    version: extension.version,
  };
}

export async function serveWebStore(
  browsing: Session,
  packages: ExtensionPackages,
  host: StoreHost,
): Promise<string[]> {
  const answer = (channel: string, reply: Answer): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const frame = event.senderFrame;
      if (frame?.origin !== STORE_ORIGIN || event.sender.session !== browsing) return undefined;
      return reply(frame, ...args);
    });
  };

  const install = (id: string, frame: WebFrameMain): Promise<string> =>
    packages.staged(id, async (staged) => {
      if (staged === undefined) return 'manifest_error';
      if (
        frame.isDestroyed() ||
        !(await host.confirmInstall(staged, frame)) ||
        frame.isDestroyed() ||
        frame.origin !== STORE_ORIGIN
      )
        return 'user_cancelled';
      const home = await packages.adopt(id, staged);
      const extension = await packages.activate(browsing, id, home).catch(async (error: unknown) => {
        await packages.discard(home).catch((discarding: unknown) => {
          console.warn('browserclaw desktop could not clear an extension that failed to install.', discarding);
        });
        throw error;
      });
      if (!frame.isDestroyed()) frame.send('chrome.management.onInstalled', described(extension));
      return 'success';
    });

  for (const [channel, fixed] of Object.entries(FIXED_ANSWERS)) answer(channel, () => fixed);

  answer('chromeWebstore.getWebGLStatus', async () => {
    await app.getGPUInfo('basic');
    const { webgl } = app.getGPUFeatureStatus();
    return webgl.startsWith('enabled') ? 'webgl_allowed' : 'webgl_blocked';
  });

  answer('chromeWebstore.getExtensionStatus', (_frame, id, manifest) => {
    const offered = parsed(text(manifest)) as Manifest | null | undefined;
    if (typeof offered?.manifest_version === 'number' && offered.manifest_version < OLDEST_MANIFEST) {
      return 'deprecated_manifest_version';
    }
    return browsing.extensions.getExtension(text(id)) === null ? 'installable' : 'enabled';
  });

  answer('chromeWebstore.beginInstall', async (frame, details) => {
    const id = text((details as { id?: unknown } | undefined)?.id);
    if (!EXTENSION_ID.test(id)) return { result: 'invalid_id' };
    if (packages.isBusy(id)) return { result: 'install_in_progress' };
    if (browsing.extensions.getExtension(id) !== null) return { result: 'already_installed' };
    try {
      return { result: await install(id, frame) };
    } catch (error) {
      console.error('browserclaw desktop could not add an extension.', error);
      return { result: 'install_error', message: error instanceof Error ? error.message : String(error) };
    }
  });

  const installed = (id: unknown): boolean =>
    EXTENSION_ID.test(text(id)) && browsing.extensions.getExtension(text(id)) !== null;
  answer('chromeWebstore.completeInstall', (_frame, id) => (installed(id) ? 'success' : 'install_error'));
  answer('chromeWebstore.install', (_frame, id) => (installed(id) ? 'success' : 'install_error'));
  answer('chrome.management.setEnabled', (_frame, id, enabled) => {
    if (installed(id) && enabled === true) return true;
    throw new Error(
      'browserclaw desktop manages installed extensions in its Extensions menu. Remove an extension there to stop it.',
    );
  });

  answer('chrome.management.getAll', () => browsing.extensions.getAllExtensions().map(described));

  answer('chrome.management.uninstall', async (frame, id) => {
    const extension = browsing.extensions.getExtension(text(id));
    if (extension === null || !(await host.confirmRemoval(extension, frame))) return 'user_cancelled';
    if (!frame.isDestroyed()) frame.send('chrome.management.onUninstalled', extension.id);
    return 'success';
  });

  browsing.registerPreloadScript({
    id: 'chrome-web-store',
    type: 'frame',
    filePath: require.resolve('electron-chrome-web-store/preload'),
  });
  await packages.clearStaging();
  return packages.loadInstalled(browsing);
}
