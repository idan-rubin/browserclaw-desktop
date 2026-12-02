import { utilityProcess } from 'electron';
import type { Extension, Session } from 'electron';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isNewer } from '../extension-versions';
import { writePrivateFile } from '../private-file';
import { extensionLabel, extensionName, message, messageName } from '../extension-access';
import { idFor } from './store-package';

export const EXTENSION_ID = /^[a-p]{32}$/;
const LOCALE = /^[A-Za-z_]+$/;
const OLDEST_MANIFEST = 3;
const REMOVAL = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
const pendingName = (home: string): string => '.pending-' + basename(home);

export interface Manifest {
  name?: unknown;
  version?: unknown;
  manifest_version?: unknown;
  default_locale?: unknown;
  key?: unknown;
}

export interface Staged {
  id: string;
  path: string;
  name: string;
  manifest: Manifest;
}

interface Found {
  id: string;
  path: string;
  version: string;
  manifest: Manifest;
}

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

// Archive parsing, signature checks and ZIP expansion run outside the browser's main process.
function downloadStorePackage(id: string, home: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = utilityProcess.fork(require.resolve('./store-package'), [id, home, process.versions.chrome], {
      serviceName: 'Extension download',
    });
    const deadline = setTimeout(() => {
      worker.kill();
    }, 150_000).unref();
    worker.once('message', (reply: { path?: string; error?: string }) => {
      if (reply.path === undefined) reject(new Error(reply.error ?? 'Could not verify the extension.'));
      else resolve(reply.path);
      worker.kill();
    });
    worker.once('exit', () => {
      clearTimeout(deadline);
      reject(new Error('The extension download stopped.'));
    });
    worker.once('error', () => {
      clearTimeout(deadline);
      reject(new Error('The extension download process failed.'));
    });
  });
}

// Keep Chromium's own permission set in sync with the runtime IPC policy on
// fresh installs, restored installs, updates and rollback loads.
async function restrictManifest(path: string): Promise<void> {
  const file = join(path, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  let changed = false;
  for (const field of ['permissions', 'optional_permissions']) {
    const values = manifest[field];
    if (Array.isArray(values) && values.includes('nativeMessaging')) {
      manifest[field] = values.filter((permission: unknown) => permission !== 'nativeMessaging');
      changed = true;
    }
  }
  if (changed) writePrivateFile(file, JSON.stringify(manifest));
}

export const WORKER_STOPPED = 'Its background service did not start.';

interface LoadedExtension {
  extension: Extension;
  workerStarted: boolean;
}

async function startWorker(browsing: Session, extension: Extension): Promise<boolean> {
  const until = Date.now() + 10_000;
  const deadline = delay(10_000).then(() => {
    throw new Error('It did not start within ten seconds.');
  });
  for (;;) {
    try {
      await Promise.race([
        browsing.serviceWorkers.startWorkerForScope(`chrome-extension://${extension.id}/`),
        deadline,
      ]);
      return true;
    } catch (error) {
      if (Date.now() >= until) {
        console.warn(`keela could not start the background service of ${extension.name}.`, error);
        return false;
      }
      await delay(100);
    }
  }
}

export async function loadStoreExtension(browsing: Session, id: string, path: string): Promise<LoadedExtension> {
  let notify: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const onReady = (_event: unknown, ext: Extension): void => {
    if (ext.id === id) notify?.();
  };
  const extensions = browsing.extensions;
  extensions.on('extension-ready', onReady);
  let deadline: NodeJS.Timeout | undefined;
  try {
    await restrictManifest(path);
    const loaded = await extensions.loadExtension(path);
    if (loaded.id !== id) {
      extensions.removeExtension(loaded.id);
      throw new Error('The loaded extension has a different identity.');
    }
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          reject(new Error('The extension did not become ready.'));
        }, 15_000);
      }),
    ]);
    const worker = (loaded.manifest as { background?: { service_worker?: unknown } }).background?.service_worker;
    return { extension: loaded, workerStarted: worker === undefined || (await startWorker(browsing, loaded)) };
  } catch (error) {
    if (extensions.getExtension(id)?.path === path) extensions.removeExtension(id);
    throw error;
  } finally {
    extensions.off('extension-ready', onReady);
    clearTimeout(deadline);
  }
}

export class ExtensionPackages {
  readonly installed: string;
  private readonly staging: string;
  private readonly queue = new Map<string, Promise<void>>();
  private readonly legacyPaths = new Map<string, Set<string>>();

  constructor(userData: string) {
    this.installed = join(userData, 'Extensions');
    this.staging = join(userData, 'ExtensionStaging');
  }

  async loadInstalled(browsing: Session): Promise<string[]> {
    await mkdir(this.installed, { recursive: true, mode: 0o700 });
    const latest = new Map<string, Found>();
    const damaged = new Set<string>();
    const unstarted: string[] = [];
    const skip = (id: string, error: unknown, name?: string): void => {
      const label = extensionName(name ?? '');
      const identity = EXTENSION_ID.test(id)
        ? `Extension ID ${id}${label === '' ? '' : ' ' + JSON.stringify(label)}`
        : `Extension folder ${extensionLabel(id)} (ID unavailable)`;
      const reason = extensionName(error instanceof Error ? error.message : text(error));
      unstarted.push(`${identity}: ${reason || 'The extension could not start.'}`);
    };
    for (const entry of await readdir(this.installed, { withFileTypes: true })) {
      try {
        for (const found of await this.versions(entry)) {
          const prior = latest.get(found.id);
          if (prior === undefined || isNewer(found.version, prior.version)) latest.set(found.id, found);
        }
      } catch (error) {
        damaged.add(entry.name);
        skip(entry.name, error);
      }
    }
    for (const [id, { path, manifest }] of latest) {
      if (damaged.has(id)) continue;
      try {
        const { workerStarted } = await loadStoreExtension(browsing, id, path);
        if (!workerStarted) skip(id, WORKER_STOPPED, await displayName(path, manifest));
      } catch (error) {
        skip(id, error, await displayName(path, manifest));
      }
    }
    return unstarted;
  }

  private async versions(entry: Dirent): Promise<Found[]> {
    const expected = EXTENSION_ID.test(entry.name) ? entry.name : undefined;
    if (!entry.isDirectory()) {
      if (expected !== undefined) throw new Error('Its installed folder is missing.');
      return [];
    }
    const root = join(this.installed, entry.name);
    const children = await readdir(root, { withFileTypes: true });
    const files = new Set(children.filter((child) => child.isFile()).map((child) => child.name));
    const candidates = children.some((child) => child.name === 'manifest.json')
      ? [root]
      : children.filter((child) => child.isDirectory()).map((child) => join(root, child.name));
    if (expected !== undefined && candidates.length === 0 && children.some((child) => !child.name.startsWith('.')))
      throw new Error('Its installed folder has no manifest.');
    // A version directory created by adopt has a known rank even if its manifest
    // was damaged. Verify the newest committed directory before skipping older ones.
    const canonical = new Map<string, string>();
    let newest: string | undefined;
    let newestVersion = '';
    if (expected !== undefined) {
      for (const path of candidates) {
        const version = /^(\d{1,5}(?:\.\d{1,5}){0,3})_0$/.exec(basename(path))?.[1];
        if (path === root || version === undefined || files.has(pendingName(path))) continue;
        canonical.set(path, version);
        if (newest === undefined || isNewer(version, newestVersion)) {
          newest = path;
          newestVersion = version;
        }
      }
    }
    const ordered = newest === undefined ? candidates : [newest, ...candidates.filter((path) => path !== newest)];
    let verifiedVersion: string | undefined;
    const found: Found[] = [];
    for (const path of ordered) {
      if (expected !== undefined && path !== root && files.has(pendingName(path))) {
        await this.discard(path).catch((error: unknown) => {
          console.warn('keela could not finish clearing an incomplete extension installation.', error);
        });
        continue;
      }
      const version = canonical.get(path);
      if (version !== undefined && verifiedVersion !== undefined && isNewer(verifiedVersion, version)) continue;
      const unreadable = new Error('Its saved manifest could not be read.');
      const source = await readFile(join(path, 'manifest.json'), 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && expected === undefined)
          return undefined;
        throw unreadable;
      });
      if (source === undefined) continue;
      const manifest = parsed(source) as Manifest | null | undefined;
      if (typeof manifest?.key !== 'string' || typeof manifest.version !== 'string') {
        if (expected !== undefined) throw unreadable;
        continue; // Unkeyed unpacked extensions have never been loaded by the store adapter.
      }
      const id = idFor(createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16));
      if (expected !== undefined && expected !== id)
        throw new Error('Its saved manifest belongs to a different extension.');
      if (path === newest && manifest.version === version) verifiedVersion = version;
      if (expected === undefined) {
        const paths = this.legacyPaths.get(id) ?? new Set<string>();
        paths.add(path);
        this.legacyPaths.set(id, paths);
      }
      found.push({ id, path, version: manifest.version, manifest });
    }
    return found;
  }

  clearStaging(): Promise<void> {
    // Only Extensions participates in startup discovery. Locked retired files can
    // be retried next time without delaying installed extensions or restored tabs.
    return rm(this.staging, REMOVAL).catch((error: unknown) => {
      console.warn('keela could not finish clearing extension staging.', error);
    });
  }

  isBusy(id: string): boolean {
    return this.queue.has(id);
  }

  async exclusively<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queue.get(id) ?? Promise.resolve()).then(work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queue.set(id, settled);
    try {
      return await run;
    } finally {
      if (this.queue.get(id) === settled) this.queue.delete(id);
    }
  }

  isStoreInstall(extension: { id: string; path: string }): boolean {
    return EXTENSION_ID.test(extension.id) && dirname(extension.path) === join(this.installed, extension.id);
  }

  async staged<T>(id: string, use: (staged: Staged | undefined) => Promise<T>): Promise<T> {
    if (!EXTENSION_ID.test(id) || this.isBusy(id) || this.queue.size >= 2)
      throw new Error('This extension cannot be fetched right now.');
    return this.exclusively(id, async () => {
      const home = join(this.staging, id);
      try {
        await rm(home, REMOVAL);
        const path = await downloadStorePackage(id, home);
        if (dirname(path) !== home) throw new Error('The extension unpacked outside its own folder.');
        const manifest = (await json(join(path, 'manifest.json'))) as Manifest | undefined;
        if (typeof manifest?.manifest_version !== 'number' || manifest.manifest_version < OLDEST_MANIFEST) {
          return await use(undefined);
        }
        return await use({ id, path, manifest, name: await displayName(path, manifest) });
      } finally {
        await rm(home, REMOVAL);
      }
    });
  }

  async adopt(id: string, staged: Staged): Promise<string> {
    const home = join(this.installed, id, basename(staged.path));
    await mkdir(dirname(home), { recursive: true });
    // Keep the previous version eligible for startup if the process stops before
    // Chromium accepts the new version and starts its background worker.
    writePrivateFile(join(dirname(home), pendingName(home)), '');
    await rm(home, REMOVAL);
    await rename(staged.path, home);
    return home;
  }

  async activate(browsing: Session, id: string, home: string): Promise<Extension> {
    const { extension: loaded, workerStarted } = await loadStoreExtension(browsing, id, home);
    try {
      if (!workerStarted) throw new Error(WORKER_STOPPED);
      await unlink(join(dirname(home), pendingName(home)));
    } catch (error) {
      browsing.extensions.removeExtension(id);
      throw error;
    }
    return loaded;
  }

  async remove(id: string, unload: () => void): Promise<void> {
    if (!EXTENSION_ID.test(id)) throw new Error('That is not an extension.');
    const retired = await this.retirementFolder();
    const paths = [join(this.installed, id), ...(this.legacyPaths.get(id) ?? [])];
    const moved = new Map<string, string>();
    // Each rename removes a package from startup discovery in one filesystem operation.
    // Keep the extension visible until every installed copy is out of that directory.
    try {
      for (const [index, path] of paths.entries()) {
        const target = join(retired, String(index));
        try {
          await rename(path, target);
          moved.set(path, target);
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
      }
      unload();
    } catch (error) {
      for (const [path, target] of moved) await rename(target, path);
      throw error;
    }
    this.legacyPaths.delete(id);
    // Startup clears staging if the OS still has a retired file open.
    await rm(retired, REMOVAL).catch(() => undefined);
  }

  async discard(home: string): Promise<void> {
    if (dirname(dirname(home)) !== this.installed) throw new Error('That folder does not hold an extension.');
    // A locked file must not leave a partially deleted version in startup discovery.
    const retired = await this.retirementFolder();
    await rename(home, join(retired, 'version'));
    await rm(join(dirname(home), pendingName(home)), { force: true });
    await rm(retired, REMOVAL).catch(() => undefined);
    await rmdir(dirname(home)).catch(() => undefined);
  }

  private async retirementFolder(): Promise<string> {
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
    return mkdtemp(join(this.staging, 'removed-'));
  }
}
