import { app, ipcMain } from 'electron';
import type { Extension, IpcMainInvokeEvent, Session, WebFrameMain } from 'electron';
import { downloadExtension, loadAllExtensions, updateExtensions } from 'electron-chrome-web-store';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { message, messageName } from '../extension-access';

export const WEB_STORE = 'https://chromewebstore.google.com/';
export const EXTENSION_ID = /^[a-p]{32}$/;
const STORE_ORIGIN = new URL(WEB_STORE).origin;
const LOCALE = /^[A-Za-z_]+$/;
const OLDEST_MANIFEST = 3;
const UPDATE_EVERY_MS = 5 * 60 * 60 * 1000;

const FIXED_ANSWERS: Record<string, unknown> = {
  'chromeWebstore.completeInstall': 'success',
  'chromeWebstore.enableAppLauncher': true,
  'chromeWebstore.getBrowserLogin': '',
  'chromeWebstore.getFullChromeVersion': { version_number: process.versions.chrome, app_name: 'keela' },
  'chromeWebstore.getIsLauncherEnabled': true,
  'chromeWebstore.getMV2DeprecationStatus': 'soft_disable',
  'chromeWebstore.getReferrerChain': 'EgIIAA==',
  'chromeWebstore.getStoreLogin': '',
  'chromeWebstore.install': 'success',
  'chromeWebstore.isInIncognitoMode': false,
  'chromeWebstore.isPendingCustodianApproval': false,
  'chromeWebstore.setStoreLogin': true,
  'chrome.management.setEnabled': true,
};

interface Manifest {
  name?: unknown;
  short_name?: unknown;
  description?: unknown;
  version?: unknown;
  manifest_version?: unknown;
  default_locale?: unknown;
  homepage_url?: unknown;
  update_url?: unknown;
  options_page?: unknown;
  permissions?: unknown;
  host_permissions?: unknown;
  icons?: unknown;
}

export interface StoreHost {
  confirmInstall(name: string, manifest: unknown, frame: WebFrameMain): Promise<boolean>;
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

const json = (path: string): Promise<unknown> => readFile(path, 'utf8').then(parsed, () => undefined);

async function displayName(folder: string, manifest: Manifest): Promise<string> {
  const name = messageName(manifest.name);
  const locale = text(manifest.default_locale);
  if (name === undefined || !LOCALE.test(locale)) return text(manifest.name);
  return message(await json(join(folder, '_locales', locale, 'messages.json')), name) ?? text(manifest.name);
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
    mayDisable: true,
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

export async function serveWebStore(browsing: Session, host: StoreHost): Promise<void> {
  const folder = join(app.getPath('userData'), 'Extensions');
  const installing = new Set<string>();

  const answer = (channel: string, reply: Answer): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const frame = event.senderFrame;
      if (frame?.origin !== STORE_ORIGIN || event.sender.session !== browsing) return undefined;
      return reply(frame, ...args);
    });
  };

  const install = async (id: string, frame: WebFrameMain): Promise<string> => {
    const home = join(folder, id);
    let added = false;
    try {
      const unpacked = await downloadExtension(id, folder);
      if (dirname(unpacked) !== home) throw new Error('The extension unpacked outside its own folder.');
      const manifest = (await json(join(unpacked, 'manifest.json'))) as Manifest | undefined;
      if (typeof manifest?.manifest_version !== 'number' || manifest.manifest_version < OLDEST_MANIFEST) {
        return 'manifest_error';
      }
      const name = await displayName(unpacked, manifest);
      if (frame.isDestroyed() || !(await host.confirmInstall(name, manifest, frame))) return 'user_cancelled';
      const extension = await browsing.extensions.loadExtension(unpacked);
      added = true;
      if (!frame.isDestroyed()) frame.send('chrome.management.onInstalled', described(extension));
      return 'success';
    } finally {
      if (!added) await rm(home, { recursive: true, force: true });
    }
  };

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
    if (installing.has(id)) return { result: 'install_in_progress' };
    if (browsing.extensions.getExtension(id) !== null) return { result: 'already_installed' };
    installing.add(id);
    try {
      return { result: await install(id, frame) };
    } catch (error) {
      console.error('keela could not add an extension.', error);
      return { result: 'install_error', message: error instanceof Error ? error.message : String(error) };
    } finally {
      installing.delete(id);
    }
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
  await loadAllExtensions(browsing, folder);

  const update = (): void => {
    updateExtensions(browsing).catch((error: unknown) => {
      console.error('keela could not update its extensions.', error);
    });
  };
  setInterval(update, UPDATE_EVERY_MS).unref();
  update();
}
