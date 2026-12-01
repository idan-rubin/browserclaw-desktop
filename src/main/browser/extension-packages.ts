import { utilityProcess } from 'electron';
import { mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
}

export interface Staged {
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

export class ExtensionPackages {
  readonly installed: string;
  private readonly staging: string;
  private readonly queue = new Map<string, Promise<void>>();

  constructor(userData: string) {
    this.installed = join(userData, 'Extensions');
    this.staging = join(userData, 'ExtensionStaging');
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
    if (!EXTENSION_ID.test(id) || this.isBusy(id)) throw new Error('This extension cannot be fetched right now.');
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
        return await use({ path, manifest, name: await displayName(path, manifest) });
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

  remove(id: string): Promise<void> {
    if (!EXTENSION_ID.test(id)) throw new Error('That is not an extension.');
    return rm(join(this.installed, id), REMOVAL);
  }

  async discard(home: string): Promise<void> {
    if (dirname(dirname(home)) !== this.installed) throw new Error('That folder does not hold an extension.');
    await rm(home, REMOVAL);
    await rmdir(dirname(home)).catch(() => undefined);
  }
}
