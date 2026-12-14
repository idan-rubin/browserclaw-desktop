import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Session } from 'electron';
import { ExtensionPackages, WORKER_STOPPED } from '../src/main/browser/extension-packages';
import { ExtensionUpdates } from '../src/main/browser/extension-updates';

void test('startup awaits the latest installed extension and its worker, and reports a damaged installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-startup-'));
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
    await mkdir(join(location, 'interrupted'));
    await packages.loadInstalled(session);
    assert.deepEqual(sources, [join(location, '1.10_0')]);
    assert.ok(workerReady);
    const effective = JSON.parse(await readFile(join(location, '1.10_0', 'manifest.json'), 'utf8')) as {
      permissions: string[];
      optional_permissions: string[];
    };
    assert.deepEqual(effective.permissions, ['storage']);
    assert.deepEqual(effective.optional_permissions, ['tabs']);
    const staged = { id, name: 'Reader', path: join(root, 'download', '2_0'), manifest: { ...manifest, version: '2' } };
    const stageUpdate = async (): Promise<string> => {
      await mkdir(staged.path, { recursive: true });
      await writeFile(join(staged.path, 'manifest.json'), JSON.stringify(staged.manifest));
      return packages.adopt(id, staged);
    };
    const updated = await stageUpdate();
    await new ExtensionPackages(root).loadInstalled(session);
    assert.deepEqual(sources, [join(location, '1.10_0'), join(location, '1.10_0')]);
    assert.deepEqual((await readdir(location)).sort(), ['1.10_0', '1.2_0', 'interrupted']);
    for (const damage of ['{}', '{']) {
      await writeFile(join(location, '1.10_0', 'manifest.json'), damage);
      assert.deepEqual(await packages.loadInstalled(session), [
        `Extension ID ${id}: Its saved manifest could not be read.`,
      ]);
    }
    assert.equal(sources.length, 2);
    await packages.activate(session, id, await stageUpdate());
    assert.deepEqual(await new ExtensionPackages(root).loadInstalled(session), []);
    assert.deepEqual(sources.slice(2), [updated, updated]);
    const legacy = join(location, '3');
    await mkdir(legacy);
    await writeFile(join(legacy, 'manifest.json'), JSON.stringify({ ...manifest, version: '3' }));
    assert.deepEqual(await packages.loadInstalled(session), []);
    assert.equal(sources.at(-1), legacy);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('an extension whose background service does not start stays loaded at startup but fails activation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = new ExtensionPackages(root);
  const key = Buffer.from('background service fixture');
  const id = createHash('sha256')
    .update(key)
    .digest('hex')
    .slice(0, 32)
    .replace(/[a-f0-9]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  const manifest = {
    key: key.toString('base64'),
    name: 'Reader',
    version: '1',
    background: { service_worker: 'a.js' },
  };
  const path = join(packages.installed, id, '1_0');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest));
  const reader = { id, name: 'Reader', path, manifest };
  const removed: string[] = [];
  const extensions = new EventEmitter();
  const session = {
    extensions: Object.assign(extensions, {
      getExtension: () => reader,
      removeExtension: (removedId: string) => removed.push(removedId),
      loadExtension: () => {
        queueMicrotask(() => {
          extensions.emit('extension-ready', {}, reader);
        });
        return Promise.resolve(reader);
      },
    }),
    serviceWorkers: {
      startWorkerForScope: () =>
        attempts++ % 2 === 0 ? Promise.reject(new Error('Fixture worker error.')) : new Promise(() => undefined),
    },
  } as unknown as Session;
  let attempts = 0;
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const nextTurn = (): Promise<boolean> =>
    new Promise((resolve) => {
      setImmediate(() => {
        resolve(false);
      });
    });
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => true,
      () => true,
    );
    while (!(await Promise.race([settled, nextTurn()]))) t.mock.timers.tick(100);
    return work;
  };
  assert.deepEqual(await settle(packages.loadInstalled(session)), [`Extension ID ${id} "Reader": ${WORKER_STOPPED}`]);
  assert.deepEqual(removed, []);
  await assert.rejects(settle(packages.activate(session, id, path)), { message: WORKER_STOPPED });
  assert.deepEqual(removed, [id]);
  assert.equal(warn.mock.callCount(), 2);
});

void test('an extension that cannot start is named and does not keep the others from starting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-skip-'));
  const packages = new ExtensionPackages(root);
  const identity = (seed: string): { id: string; key: string } => {
    const key = Buffer.from(seed);
    const id = createHash('sha256')
      .update(key)
      .digest('hex')
      .slice(0, 32)
      .replace(/[a-f0-9]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
    return { id, key: key.toString('base64') };
  };
  const [broken, twin, working, legacy] = [
    identity('broken'),
    identity('twin'),
    identity('working'),
    identity('legacy'),
  ];
  const name = 'Ad\nShield\u200e' + 'x'.repeat(80);
  const label = '"Ad Shield ' + 'x'.repeat(62) + '…"';
  const started: string[] = [];
  const extensions = new EventEmitter();
  const session = {
    extensions: Object.assign(extensions, {
      getExtension: () => null,
      loadExtension: (path: string) => {
        if (path.includes(broken.id)) return Promise.reject(new Error('Fixture\nload error. ' + 'x'.repeat(80)));
        if (path.includes(twin.id)) return Promise.reject(new Error('Fixture load error.'));
        const id = path.includes(working.id) ? working.id : legacy.id;
        started.push(id);
        queueMicrotask(() => {
          extensions.emit('extension-ready', {}, { id });
        });
        return Promise.resolve({ id, manifest: {} });
      },
    }),
  } as unknown as Session;
  const install = async (folder: string, manifest: object): Promise<void> => {
    await mkdir(join(packages.installed, folder), { recursive: true });
    await writeFile(join(packages.installed, folder, 'manifest.json'), JSON.stringify(manifest));
  };
  try {
    for (const { id, key } of [broken, twin]) await install(join(id, '1_0'), { key, version: '1', name });
    await install(join(working.id, '1_0'), { key: working.key, version: '1', name: 'Reader' });
    await install(join(legacy.id, '2_0'), { key: working.key, version: '2' });
    await install(join('older', '1'), { key: legacy.key, version: '1' });
    await writeFile(join(packages.installed, 'a'.repeat(32)), 'not a folder');
    await mkdir(join(packages.installed, 'b'.repeat(32)));
    await writeFile(join(packages.installed, 'b'.repeat(32), 'notes.txt'), '');
    await mkdir(join(packages.installed, 'c'.repeat(32), '1_0'), { recursive: true });
    await mkdir(join(packages.installed, 'Legacy\nFolder', 'manifest.json'), { recursive: true });

    assert.deepEqual(
      (await packages.loadInstalled(session)).sort(),
      [
        `Extension ID ${broken.id} ${label}: Fixture load error. ${'x'.repeat(52)}…`,
        `Extension ID ${twin.id} ${label}: Fixture load error.`,
        `Extension ID ${'a'.repeat(32)}: Its installed folder is missing.`,
        `Extension ID ${'b'.repeat(32)}: Its installed folder has no manifest.`,
        `Extension ID ${'c'.repeat(32)}: Its saved manifest could not be read.`,
        `Extension ID ${legacy.id}: Its saved manifest belongs to a different extension.`,
        'Extension folder "Legacy Folder" (ID unavailable): Its saved manifest could not be read.',
      ].sort(),
    );
    assert.deepEqual(started, [working.id]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('an update that fails to load restores the previously installed version', async (t) => {
  const id = 'a'.repeat(32);
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-rollback-'));
  const packages = new ExtensionPackages(root);
  const current = { id, path: join(packages.installed, id, '1_0'), version: '1', manifest: { version: '1' } };
  let reloads = true;
  const staged = { id, path: join(root, 'staging', '2_0'), name: 'Reader', manifest: { version: '2' } };
  let loaded: typeof current | undefined = current;
  const events = new EventEmitter();
  const extensions = Object.assign(events, {
    getExtension: () => loaded ?? null,
    removeExtension: () => {
      loaded = undefined;
    },
    loadExtension: (path: string) => {
      if (path !== current.path || !reloads) return Promise.reject(new Error('Fixture load error.'));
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
    await mkdir(staged.path, { recursive: true });
    await writeFile(join(staged.path, 'manifest.json'), JSON.stringify(staged.manifest));
    const warn = t.mock.method(console, 'warn', () => undefined);
    t.mock.method(packages, 'discard', () => Promise.reject(new Error('Fixture filesystem error.')));
    await assert.rejects(updates.update(id), { message: 'Fixture load error.' });
    assert.equal(loaded, current);
    assert.equal(warn.mock.callCount(), 1);
    reloads = false;
    await mkdir(staged.path, { recursive: true });
    await writeFile(join(staged.path, 'manifest.json'), JSON.stringify(staged.manifest));
    await assert.rejects(updates.update(id), {
      message:
        'Fixture load error. The installed version could not be loaded again. Restart browserclaw desktop to load it.',
    });
    assert.equal(loaded, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('a store reply arriving after removal cannot stage an update or request approval', async (t) => {
  const id = 'a'.repeat(32);
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-overlap-'));
  const packages = new ExtensionPackages(root);
  const current = { id, version: '1', path: join(packages.installed, id, '1_0'), manifest: {} };
  let loaded: typeof current | null = current;
  const session = { extensions: { getExtension: () => loaded } } as unknown as Session;
  const updates = new ExtensionUpdates(session, packages, () => undefined);
  let reply: (value: Response) => void = () => assert.fail('The store update was never requested.');
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>((resolve) => (reply = resolve)));
  const stage = t.mock.method(packages, 'staged', () => assert.fail('Unexpected download after removal.'));
  try {
    await mkdir(current.path, { recursive: true });
    const checking = updates.update(id);
    await packages.exclusively(id, () =>
      packages.remove(id, () => {
        loaded = null;
      }),
    );
    reply(new Response(`<app appid="${id}"><updatecheck status="ok" version="2"/></app>`));
    await checking;
    assert.equal(stage.mock.callCount(), 0);
    assert.equal(updates.needsApproval(id), false);
    assert.deepEqual(await readdir(packages.installed), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('removal retires every recognized copy before unloading and preserves unrelated packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browserclaw-extension-removal-'));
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
    await assert.rejects(
      packages.remove(id, () => {
        throw new Error('Fixture unload failed.');
      }),
      /Fixture unload failed/,
    );
    assert.deepEqual(await readdir(canonical), ['2']);
    assert.deepEqual((await readdir(legacy)).sort(), ['1', 'unrelated']);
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
