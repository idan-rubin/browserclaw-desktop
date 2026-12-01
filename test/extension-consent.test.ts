import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Session, WebContents } from 'electron';
import { enforceExtensionAccess } from '../src/main/browser/extension-policy';

void test('the selected personal tab receives temporary access until a cross-origin navigation', async () => {
  const id = 'a'.repeat(32);
  const origin = 'https://example.test';
  const contents = Object.assign(new EventEmitter(), { id: 10, getURL: () => origin + '/' });
  const toolbarSession = {} as unknown as Session;
  const frame = { url: 'keela://app/renderer/browser/index.html' };
  const toolbar = { session: toolbarSession, mainFrame: frame };
  const clickEvent = { type: 'frame', sender: toolbar, senderFrame: frame };
  const extension = { type: 'frame', senderFrame: { origin: 'chrome-extension://' + id } };
  const router = {
    onExtensionMessage(_event: unknown, _id: string | undefined, method: string, ...args: unknown[]): Promise<unknown> {
      assert.equal(args.length, 1);
      return Promise.resolve(method === 'tabs.get' ? { id: contents.id, url: contents.getURL() } : undefined);
    },
    addListener: () => undefined,
  };
  const store = { getTabById: (tab: number) => (tab === contents.id ? contents : undefined) };
  let selected = -1;
  enforceExtensionAccess(
    {
      ctx: { router, store, session: { serviceWorkers: new EventEmitter(), extensions: { getExtension: () => ({}) } } },
      api: {
        permissions: { permissionMap: new Map([[id, { permissions: ['activeTab'], origins: [] }]]) },
        browserAction: { getPopupUrl: () => undefined },
      },
    },
    toolbarSession,
    (source: WebContents) => (source === (toolbar as unknown) ? selected : undefined),
  );
  const click = () =>
    router.onExtensionMessage(clickEvent, undefined, 'browserAction.activate', {
      eventType: 'click',
      extensionId: id,
      tabId: contents.id,
    });
  const read = () => router.onExtensionMessage(extension, id, 'tabs.get', contents.id);
  await assert.rejects(
    router.onExtensionMessage(extension, id, 'browserAction.setTitle', { tabId: 'selected', title: 'Reader' }),
  );
  assert.equal(
    await router.onExtensionMessage(extension, id, 'browserAction.setTitle', { tabId: contents.id, title: 'Reader' }),
    undefined,
  );
  await assert.rejects(click());
  assert.deepEqual(await read(), { id: contents.id });
  selected = contents.id;
  await click();
  contents.emit('did-start-navigation', { isMainFrame: true, url: origin + '/account' });
  contents.emit('did-navigate', {}, origin + '/account');
  assert.deepEqual(await read(), { id: contents.id, url: origin + '/' });
  contents.emit('did-redirect-navigation', { isMainFrame: true, url: 'https://another.example/' });
  assert.deepEqual(await read(), { id: contents.id });
  await click();
  contents.emit('did-navigate', {}, 'https://another.example/');
  assert.deepEqual(await read(), { id: contents.id });
});

void test('loopback cookie mutations require access to both schemes', async () => {
  const id = 'b'.repeat(32);
  const extension = { type: 'frame', senderFrame: { origin: 'chrome-extension://' + id } };
  const cookie = { name: 'consent', value: 'fixture', domain: 'localhost', secure: false };
  const router = {
    onExtensionMessage: (...args: unknown[]) => {
      assert.equal(args.length, 4);
      return Promise.resolve(cookie);
    },
    addListener: () => undefined,
  };
  const grants = { permissions: ['cookies'], origins: ['http://localhost/*'] };
  enforceExtensionAccess(
    {
      ctx: {
        router,
        store: {},
        session: {
          serviceWorkers: new EventEmitter(),
          extensions: { getExtension: () => ({}) },
          cookies: { get: () => Promise.resolve([cookie]), set: () => Promise.resolve() },
        },
      },
      api: { permissions: { permissionMap: new Map([[id, grants]]) }, browserAction: { getPopupUrl: () => undefined } },
    },
    {} as unknown as Session,
    () => undefined,
  );
  const mutate = (method: string) =>
    router.onExtensionMessage(extension, id, method, { name: cookie.name, url: 'http://localhost/' });
  await assert.rejects(mutate('cookies.set'));
  assert.equal(await mutate('cookies.remove'), null);
  grants.origins.push('https://localhost/*');
  assert.equal(await mutate('cookies.set'), cookie);
  assert.deepEqual(await mutate('cookies.remove'), { name: 'consent', url: 'http://localhost/' });
});

void test('menu actions retain their owner, original ID and selection when two extensions use the same item IDs', async () => {
  const one = 'a'.repeat(32);
  const two = 'b'.repeat(32);
  const name = 'contextMenus.onClicked';
  const delivered: unknown[][] = [];
  const recipients = [one, two].map((id) => ({
    type: 'frame',
    extensionId: id,
    host: {
      isDestroyed: () => false,
      mainFrame: {
        origin: 'chrome-extension://' + id,
        send: (...args: unknown[]) => {
          delivered.push([id, ...args]);
        },
      },
    },
  }));
  const grants = { permissions: ['contextMenus', 'nativeMessaging'], origins: [] };
  const router = {
    onExtensionMessage: (...args: unknown[]) => Promise.resolve(args[3]),
    addListener: () => undefined,
    sendEvent: (...args: unknown[]): void => {
      assert.fail(String(args[1]));
    },
    listeners: new Map([[name, recipients]]),
    filterListeners: () => undefined,
  };
  const session = {
    serviceWorkers: new EventEmitter(),
    extensions: { getExtension: () => ({ manifest: { optional_permissions: ['nativeMessaging'] } }) },
  };
  enforceExtensionAccess(
    {
      ctx: { router, store: {}, session },
      api: {
        permissions: {
          permissionMap: new Map([
            [one, grants],
            [two, grants],
          ]),
        },
        browserAction: { getPopupUrl: () => undefined },
      },
    },
    {} as unknown as Session,
    () => undefined,
  );
  const call = (id: string, method: string, value: unknown) =>
    router.onExtensionMessage(
      { type: 'frame', senderFrame: { origin: 'chrome-extension://' + id } },
      id,
      method,
      value,
    );
  const first = (await call(one, 'contextMenus.create', { id: 'read', parentId: 1 })) as {
    id: string;
    parentId: string;
  };
  const second = (await call(two, 'contextMenus.create', { id: 'read', parentId: 1 })) as {
    id: string;
    parentId: string;
  };
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.parentId, second.parentId);
  assert.equal(await call(one, 'contextMenus.remove', 'read'), first.id);
  const payload = { menuItemId: first.id, parentMenuItemId: first.parentId, selectionText: 'fixture' };
  router.sendEvent(one, name, payload, { id: 7 });
  assert.deepEqual(delivered, [
    [one, 'crx-' + name, { menuItemId: 'read', parentMenuItemId: 1, selectionText: 'fixture' }, { id: 7 }],
  ]);
  router.sendEvent(two, name, payload, { id: 7 });
  assert.equal(delivered.length, 1);

  for (const method of ['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative']) {
    await assert.rejects(call(one, method, undefined));
    await assert.rejects(
      router.onExtensionMessage(
        { type: 'service-worker', serviceWorker: { scope: 'chrome-extension://' + one + '/' } },
        one,
        method,
      ),
    );
  }
  assert.equal(await call(one, 'permissions.request', { permissions: ['nativeMessaging'] }), false);
});
