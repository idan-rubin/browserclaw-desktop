import { utilityProcess } from 'electron';
import type { Extension, Session } from 'electron';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isNewer } from '../extension-versions';
import { writePrivateFile } from '../private-file';
import { message, messageName } from '../extension-access';

export const EXTENSION_ID = /^[a-p]{32}$/;
const LOCALE = /^[A-Za-z_]+$/;
const OLDEST_MANIFEST = 3;
const REMOVAL = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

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
    worker.once('message', (reply: { path?: string; error?: string }) => {
      if (reply.path === undefined) reject(new Error(reply.error ?? 'Could not verify the extension.'));
      else resolve(reply.path);
      worker.kill();
    });
    worker.once('exit', () => {
      reject(new Error('The extension download stopped.'));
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

export async function loadStoreExtension(browsing: Session, id: string, path: string): Promise<Extension> {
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
    if ((loaded.manifest as { background?: { service_worker?: unknown } }).background?.service_worker !== undefined) {
      // Registering a new worker in Chromium can finish after extension-ready.
      const until = Date.now() + 10_000;
      for (;;) {
        try {
          await browsing.serviceWorkers.startWorkerForScope(`chrome-extension://${id}/`);
          break;
        } catch (error) {
          if (Date.now() >= until) throw error;
          await delay(100);
        }
      }
    }
    return loaded;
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

  async loadInstalled(browsing: Session): Promise<void> {
    await mkdir(this.installed, { recursive: true, mode: 0o700 });
    const latest = new Map<string, { path: string; version: string }>();
    for (const entry of await readdir(this.installed, { withFileTypes: true })) {
      const expected = EXTENSION_ID.test(entry.name) ? entry.name : undefined;
      if (!entry.isDirectory()) {
        if (expected !== undefined) throw new Error(`Expected a folder for extension ${expected}.`);
        continue;
      }
      const root = join(this.installed, entry.name);
      const children = await readdir(root, { withFileTypes: true });
      // Older installations can place a keyed manifest directly in the folder, or one level below.
      const candidates = children.some((child) => child.name === 'manifest.json')
        ? [root]
        : children.filter((child) => child.isDirectory()).map((child) => join(root, child.name));
      if (expected !== undefined && candidates.length === 0 && children.some((child) => !child.name.startsWith('.')))
        throw new Error(`The installed folder for extension ${expected} has no manifest.`);
      for (const path of candidates) {
        const source = await readFile(join(path, 'manifest.json'), 'utf8').catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && expected === undefined)
            return undefined;
          throw error;
        });
        if (source === undefined) continue;
        const manifest = JSON.parse(source) as Manifest | null;
        if (typeof manifest?.key !== 'string' || typeof manifest.version !== 'string') {
          if (expected !== undefined)
            throw new Error(`The saved manifest for extension ${expected} could not be read.`);
          continue; // Unkeyed unpacked extensions have never been loaded by the store adapter.
        }
        const id = createHash('sha256')
          .update(Buffer.from(manifest.key, 'base64'))
          .digest('hex')
          .slice(0, 32)
          .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
        if (expected !== undefined && expected !== id)
          throw new Error(`The saved manifest for ${expected} belongs to a different extension.`);
        if (expected === undefined) {
          const paths = this.legacyPaths.get(id) ?? new Set<string>();
          paths.add(path);
          this.legacyPaths.set(id, paths);
        }
        const prior = latest.get(id);
        if (prior === undefined || isNewer(manifest.version, prior.version))
          latest.set(id, { path, version: manifest.version });
      }
    }
    for (const [id, { path }] of latest) {
      try {
        await loadStoreExtension(browsing, id, path);
      } catch (error) {
        throw new Error(`Extension ${id} could not start. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  clearStaging(): Promise<void> {
    return rm(this.staging, REMOVAL);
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
    await rm(home, REMOVAL);
    await rename(staged.path, home);
    return home;
  }

  async remove(id: string, unload: () => void): Promise<void> {
    if (!EXTENSION_ID.test(id)) throw new Error('That is not an extension.');
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
    const retired = await mkdtemp(join(this.staging, 'removed-'));
    const paths = [join(this.installed, id), ...(this.legacyPaths.get(id) ?? [])];
    // Each rename removes a package from startup discovery in one filesystem operation.
    // Keep the extension visible until every installed copy is out of that directory.
    for (const [index, path] of paths.entries()) {
      try {
        await rename(path, join(retired, String(index)));
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    this.legacyPaths.delete(id);
    unload();
    // Startup clears staging if the OS still has a retired file open.
    await rm(retired, REMOVAL).catch(() => undefined);
  }

  async discard(home: string): Promise<void> {
    if (dirname(dirname(home)) !== this.installed) throw new Error('That folder does not hold an extension.');
    await rm(home, REMOVAL);
    await rmdir(dirname(home)).catch(() => undefined);
  }
}
