import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Session } from 'electron';
import { ExtensionPackages } from '../src/main/browser/extension-packages';
import { ExtensionUpdates } from '../src/main/browser/extension-updates';

void test('startup awaits the latest installed extension and its worker, and surfaces load failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keela-extension-startup-'));
  const packages = new ExtensionPackages(root);
  const key = Buffer.from('test installation identity');
  const id = createHash('sha256')
    .update(key)
    .digest('hex')
    .slice(0, 32)
    .replace(/[a-f0-9]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  const manifest = { key: key.toString('base64'), background: { service_worker: 'background.js' } };
  const location = join(packages.installed, id);
  const sources: string[] = [];
  let workerReady = false;
  const extensions = new EventEmitter();
  const session = {
    extensions: Object.assign(extensions, {
      loadExtension: (path: string) => {
        sources.push(path);
        queueMicrotask(() => {
          extensions.emit('extension-ready', {}, { id, manifest });
        });
        return Promise.resolve({ id, manifest });
      },
    }),
    serviceWorkers: {
      startWorkerForScope: async () => {
        await Promise.resolve();
        workerReady = true;
      },
    },
  } as unknown as Session;
  try {
    await packages.loadInstalled(session);
    for (const version of ['1.2', '1.10']) {
      const path = join(location, version + '_0');
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify({
          ...manifest,
          version,
          permissions: ['storage', 'nativeMessaging'],
          optional_permissions: ['nativeMessaging', 'tabs'],
        }),
      );
    }
    await packages.loadInstalled(session);
    assert.deepEqual(sources, [join(location, '1.10_0')]);
    assert.ok(workerReady);
    const effective = JSON.parse(await readFile(join(location, '1.10_0', 'manifest.json'), 'utf8')) as {
      permissions: string[];
      optional_permissions: string[];
    };
    assert.deepEqual(effective.permissions, ['storage']);
    assert.deepEqual(effective.optional_permissions, ['tabs']);
    await writeFile(join(location, '1.10_0', 'manifest.json'), '{}');
    await assert.rejects(packages.loadInstalled(session), /could not be read/);
    assert.equal(sources.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('an update that fails to load restores the previously installed version', async (t) => {
  const id = 'a'.repeat(32);
  const root = await mkdtemp(join(tmpdir(), 'keela-extension-rollback-'));
  const packages = new ExtensionPackages(root);
  const current = { id, path: join(packages.installed, id, '1_0'), version: '1', manifest: { version: '1' } };
  const staged = { id, path: join(root, 'staging', '2_0'), name: 'Reader', manifest: { version: '2' } };
  let loaded: typeof current | undefined = current;
  const events = new EventEmitter();
  const extensions = Object.assign(events, {
    getExtension: () => loaded ?? null,
    removeExtension: () => {
      loaded = undefined;
    },
    loadExtension: (path: string) => {
      if (path !== current.path) return Promise.reject(new Error('Fixture load error.'));
      loaded = current;
      queueMicrotask(() => {
        events.emit('extension-ready', {}, current);
      });
      return Promise.resolve(current);
    },
  });
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(`<app appid="${id}"><updatecheck status="ok" version="2"/></app>`)),
  );
  t.mock.method(packages, 'staged', async (_id: string, use: (value: typeof staged) => Promise<void>) => {
    await use(staged);
  });
  try {
    await mkdir(current.path, { recursive: true });
    await mkdir(staged.path, { recursive: true });
    await writeFile(join(current.path, 'manifest.json'), JSON.stringify(current.manifest));
    await writeFile(join(staged.path, 'manifest.json'), JSON.stringify(staged.manifest));
    const updates = new ExtensionUpdates({ extensions } as unknown as Session, packages, () => undefined);
    await assert.rejects(updates.update(id), /Fixture load error/);
    assert.equal(loaded, current);
    assert.deepEqual(await readdir(join(packages.installed, id)), ['1_0']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('removal retires every recognized copy before unloading and preserves unrelated packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keela-extension-removal-'));
  const packages = new ExtensionPackages(root);
  const key = Buffer.from('extension removal fixture');
  const id = createHash('sha256')
    .update(key)
    .digest('hex')
    .slice(0, 32)
    .replace(/[a-f0-9]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  const canonical = join(packages.installed, id);
  const legacy = join(packages.installed, 'legacy');
  const staging = join(root, 'ExtensionStaging');
  let loads = 0;
  const events = new EventEmitter();
  const session = {
    extensions: Object.assign(events, {
      loadExtension: () => {
        loads++;
        events.emit('extension-ready', {}, { id });
        return Promise.resolve({ id, manifest: {} });
      },
    }),
  } as unknown as Session;
  try {
    for (const path of [join(canonical, '2'), join(legacy, '1')]) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'manifest.json'), JSON.stringify({ key: key.toString('base64'), version: '1' }));
    }
    await mkdir(join(legacy, 'unrelated'));
    await packages.loadInstalled(session);
    assert.equal(loads, 1);
    let unloaded = false;
    await writeFile(staging, 'unavailable');
    await assert.rejects(
      packages.remove(id, () => {
        unloaded = true;
      }),
    );
    assert.equal(unloaded, false);
    assert.deepEqual(await readdir(canonical), ['2']);
    await rm(staging);
    await packages.remove(id, () => {
      unloaded = true;
    });
    assert.equal(unloaded, true);
    assert.deepEqual(await readdir(packages.installed), ['legacy']);
    assert.deepEqual(await readdir(legacy), ['unrelated']);
    await new ExtensionPackages(root).loadInstalled(session);
    assert.equal(loads, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
