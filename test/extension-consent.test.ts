import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Session, WebContents } from 'electron';
import { enforceExtensionAccess } from '../src/main/browser/extension-policy';
import { prepareMenuItem, type MenuRegistry } from '../src/main/browser/extension-menus';

const TOOLBAR = {} as unknown as Session;
const frame = (id: string) => ({ type: 'frame', senderFrame: { origin: 'chrome-extension://' + id } });

function protect(
  router: object,
  grants: Record<string, { permissions: string[]; origins: string[] }>,
  sdk: { store?: object; session?: object; contextMenus?: MenuRegistry } = {},
  selectedTab: (toolbar: WebContents) => number | undefined = () => undefined,
): void {
  enforceExtensionAccess(
    {
      ctx: {
        router,
        store: sdk.store ?? {},
        session: { serviceWorkers: new EventEmitter(), extensions: { getExtension: () => ({}) }, ...sdk.session },
      },
      api: {
        contextMenus: sdk.contextMenus,
        permissions: { permissionMap: new Map(Object.entries(grants)) },
        browserAction: { getPopupUrl: () => undefined },
      },
    },
    TOOLBAR,
    selectedTab,
  );
}

void test('the selected personal tab receives temporary access until a cross-origin navigation', async () => {
  const id = 'a'.repeat(32);
  const origin = 'https://example.test';
  const contents = Object.assign(new EventEmitter(), { id: 10, getURL: () => origin + '/' });
  const previous = Object.assign(new EventEmitter(), { id: 11, getURL: () => 'https://previous.test/' });
  const tabs = new Map([contents, previous].map((tab) => [tab.id, tab]));
  const page = { url: 'browserclaw://app/renderer/browser/index.html' };
  const toolbar = { session: TOOLBAR, mainFrame: page };
  const clickEvent = { type: 'frame', sender: toolbar, senderFrame: page };
  const router = {
    onExtensionMessage(_event: unknown, _id: string | undefined, method: string, ...args: unknown[]): Promise<unknown> {
      assert.equal(args.length, 1);
      return Promise.resolve(method === 'tabs.get' ? { id: contents.id, url: contents.getURL() } : undefined);
    },
    addListener: () => undefined,
  };
  let selected = -1;
  protect(
    router,
    { [id]: { permissions: ['activeTab'], origins: [] } },
    { store: { getTabById: (tab: number) => tabs.get(tab) } },
    (source) => (source === (toolbar as unknown) ? selected : undefined),
  );
  const click = (tabId = contents.id) =>
    router.onExtensionMessage(clickEvent, undefined, 'browserAction.activate', {
      eventType: 'click',
      extensionId: id,
      tabId,
    });
  const read = () => router.onExtensionMessage(frame(id), id, 'tabs.get', contents.id);
  await assert.rejects(click());
  assert.deepEqual(await read(), { id: contents.id });
  selected = contents.id;
  await assert.rejects(click(previous.id));
  assert.deepEqual(await read(), { id: contents.id });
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

void test('toolbar state belongs to a live personal tab and notification headings identify their installed sender', async () => {
  const id = 'c'.repeat(32);
  const router = {
    onExtensionMessage: (_event: unknown, _id: string, _method: string, ...args: unknown[]) => Promise.resolve(args),
    addListener: () => undefined,
  };
  const grants = { permissions: ['notifications'], origins: [] };
  const registered = new Set([19]);
  protect(
    router,
    { [id]: grants },
    {
      store: { getTabById: (tab: number) => (registered.has(tab) ? { id: tab } : undefined) },
      session: { extensions: { getExtension: () => ({ name: 'Journal', manifest: {} }) } },
    },
  );
  const worker = { type: 'service-worker', serviceWorker: { scope: 'chrome-extension://' + id + '/' } };
  const call = (method: string, ...args: unknown[]) => router.onExtensionMessage(worker, id, method, ...args);
  const detail = { tabId: 19, text: 'new' };
  assert.deepEqual(await call('browserAction.setBadgeText', detail), [detail]);
  assert.deepEqual(await call('browserAction.setBadgeText', { text: 'default' }), [{ text: 'default' }]);
  registered.delete(19);
  await assert.rejects(call('browserAction.setBadgeText', detail));
  await assert.rejects(call('browserAction.setTitle', { tabId: 'selected', title: 'Reader' }));
  const options = { type: 'basic', title: 'Reminder', message: 'Read the draft', iconUrl: 'icon.png' };
  const source = { ...options, title: 'Extension ' + id, message: '"Journal" — Reminder\nRead the draft' };
  assert.deepEqual(await call('notifications.create', options), [source]);
  assert.deepEqual(await call('notifications.create', 'note', options), ['note', source]);
  const items = [{ title: 'Draft 1', message: 'Ready' }];
  assert.deepEqual(await call('notifications.create', { ...options, type: 'list', items }), [
    { ...source, type: 'list', items: [{ title: '"Journal"', message: 'Reminder' }, ...items] },
  ]);
  assert.deepEqual(await call('notifications.update', 'note', { title: 'Updated', silent: true, priority: 1 }), [
    'note',
    { silent: true, priority: 1 },
  ]);
  await assert.rejects(call('notifications.create', { title: 'Incomplete' }));
  await assert.rejects(call('notifications.create', { ...options, title: '' }));
  grants.permissions = [];
  await assert.rejects(call('notifications.create', options));
});

void test('extension tab and navigation grants expose only web documents', async () => {
  const id = 'd'.repeat(32);
  const web = { id: 1, url: 'https://example.test/', title: 'Example' };
  const file = { id: 2, url: 'file:///sample.html', title: 'Sample' };
  const blank = { id: 3, url: 'about:blank', title: 'New tab' };
  const pending = { ...web, id: 4, pendingUrl: file.url };
  const own = { id: 5, url: 'chrome-extension://' + id + '/options.html', title: 'Options' };
  const other = 'b'.repeat(32);
  const foreign = { id: 6, url: 'chrome-extension://' + other + '/options.html', title: 'Preferences' };
  const switching = { ...own, id: 7, pendingUrl: foreign.url };
  const tabs = [web, file, blank, pending, own, foreign, switching];
  const tabEvent = 'tabs.onUpdated';
  const navEvent = 'webNavigation.onCommitted';
  const delivered: unknown[][] = [];
  const listener = {
    type: 'frame',
    extensionId: id,
    host: {
      isDestroyed: () => false,
      mainFrame: { origin: 'chrome-extension://' + id, send: (...args: unknown[]) => delivered.push(args) },
    },
  };
  const results = new Map<string, unknown>([
    ['tabs.query', tabs],
    ['windows.get', { tabs }],
    ['webNavigation.getAllFrames', [web, file, blank]],
    ['webNavigation.getFrame', file],
  ]);
  const router = {
    onExtensionMessage: (...args: unknown[]) => Promise.resolve(results.get(String(args[2]))),
    addListener: () => undefined,
    sendEvent: (...args: unknown[]) => assert.fail(String(args[1])),
    listeners: new Map([
      [tabEvent, [listener]],
      [navEvent, [listener]],
    ]),
    filterListeners: () => undefined,
  };
  const store = { getTabById: (tabId: number) => ({ getURL: () => tabs.find((tab) => tab.id === tabId)?.url }) };
  const grants = { permissions: ['tabs', 'webNavigation'], origins: [] };
  protect(router, { [id]: grants, [other]: grants }, { store });
  const call = (name: string, query: unknown = {}) => router.onExtensionMessage(frame(id), id, name, query);
  const visible = [web, { id: 2 }, { id: 3 }, { id: 4 }, own, { id: 6 }, { id: 7 }];
  assert.deepEqual(await call('tabs.query'), visible);
  assert.deepEqual(await call('tabs.query', { title: '*' }), [web, own]);
  assert.deepEqual(await call('tabs.query', { url: 'chrome-extension://*/*' }), [own]);
  await assert.rejects(call('tabs.query', { url: Array<string>(129).fill(web.url) }));
  await assert.rejects(call('tabs.query', { url: ['a'.repeat(8192)], title: 'b'.repeat(8193) }));
  await assert.rejects(call('permissions.contains', { origins: Array<string>(129).fill('https://example.test/*') }));
  await assert.rejects(call('windows.create', { url: Array<string>(129).fill(web.url) }));
  assert.deepEqual(
    await router.onExtensionMessage(frame(other), other, 'tabs.query', { url: 'chrome-extension://*/*' }),
    [foreign],
  );
  assert.deepEqual(await call('windows.get'), { tabs: visible });
  assert.deepEqual(await call('webNavigation.getAllFrames', { tabId: web.id }), [web]);
  assert.deepEqual(await call('webNavigation.getAllFrames', { tabId: file.id }), []);
  assert.equal(await call('webNavigation.getFrame', { tabId: web.id }), null);
  router.sendEvent(id, tabEvent, file.id, { title: file.title }, file);
  router.sendEvent(id, navEvent, { tabId: web.id, frameId: 0, url: file.url });
  router.sendEvent(id, navEvent, { tabId: file.id, frameId: 2, url: web.url });
  router.sendEvent(id, navEvent, { tabId: foreign.id, frameId: 0, url: foreign.url });
  assert.deepEqual(delivered, []);
  const navigation = { tabId: web.id, frameId: 2, url: web.url };
  router.sendEvent(id, navEvent, navigation);
  router.sendEvent(id, tabEvent, own.id, { title: own.title }, own);
  assert.deepEqual(delivered, [
    ['crx-' + navEvent, navigation],
    ['crx-' + tabEvent, own.id, { title: own.title }, own],
  ]);
});

void test('cookie events wake only authorized workers and recheck grants after startup', async () => {
  const id = 'c'.repeat(32);
  const name = 'cookies.onChanged';
  const started: string[] = [];
  const delivered: unknown[][] = [];
  const worker = { send: (...args: unknown[]) => delivered.push(args) };
  const workers = Object.assign(new EventEmitter(), {
    startWorkerForScope: (scope: string) => {
      started.push(scope);
      return Promise.resolve(worker);
    },
  });
  const router = {
    onExtensionMessage: () => Promise.resolve(),
    addListener: () => undefined,
    sendEvent: (...args: unknown[]) => assert.fail(String(args[1])),
    listeners: new Map([[name, [{ type: 'service-worker', extensionId: id }]]]),
    filterListeners: () => undefined,
  };
  const grants = { permissions: ['cookies'], origins: ['https://one.test/*'] };
  protect(router, { [id]: grants }, { session: { serviceWorkers: workers } });
  const change = (domain: string) => router.sendEvent(undefined, name, { cookie: { domain, secure: true } });
  change('two.test');
  assert.equal(started.length, 0);
  change('one.test');
  assert.equal(started.length, 1);
  grants.origins = [];
  await Promise.resolve();
  assert.deepEqual(delivered, []);
});

void test('cookie enumeration queries the intersection of requested and granted domains', async () => {
  const id = 'e'.repeat(32);
  const cookies = ['example.test', '.docs.example.test', 'other.test'].map((domain) => ({ domain, secure: true }));
  const queries: (string | undefined)[] = [];
  const router = {
    onExtensionMessage: (...args: unknown[]) => {
      const { domain } = args[3] as { domain?: string };
      queries.push(domain);
      return Promise.resolve(
        cookies.filter(
          (cookie) => domain === undefined || cookie.domain === domain || cookie.domain.endsWith('.' + domain),
        ),
      );
    },
    addListener: () => undefined,
  };
  const grants = { permissions: ['cookies'], origins: ['https://example.test/*', 'https://other.test:8000/*'] };
  protect(router, { [id]: grants });
  const read = (domain?: string) => router.onExtensionMessage(frame(id), id, 'cookies.getAll', { domain });
  assert.deepEqual(await read(), cookies.slice(0, 1));
  assert.deepEqual(queries.splice(0), ['example.test']);
  assert.deepEqual(await read('other.test'), []);
  assert.deepEqual(queries, []);
  grants.origins.push('https://*.example.test/*', 'https://docs.example.test/*');
  assert.deepEqual(await read(), cookies.slice(0, 2));
  assert.deepEqual(queries.splice(0), ['example.test']);
  assert.deepEqual(await read('docs.example.test'), cookies.slice(1, 2));
  assert.deepEqual(queries.splice(0), ['docs.example.test']);
  grants.origins = ['<all_urls>'];
  assert.deepEqual(await read(), cookies);
  assert.deepEqual(queries, [undefined]);
  grants.origins = Array.from({ length: 129 }, (_, index) => `https://site-${String(index)}.test/*`);
  await assert.rejects(read(), /Specify a URL or domain/);
  assert.deepEqual(queries, [undefined]);
});

void test('loopback cookie mutations require access to both schemes', async () => {
  const id = 'b'.repeat(32);
  const cookie = { name: 'consent', value: 'fixture', domain: 'localhost', secure: false };
  const router = {
    onExtensionMessage: (...args: unknown[]) => {
      assert.equal(args.length, 4);
      return Promise.resolve(cookie);
    },
    addListener: () => undefined,
  };
  const grants = { permissions: ['cookies'], origins: ['http://localhost/*'] };
  protect(
    router,
    { [id]: grants },
    { session: { cookies: { get: () => Promise.resolve([cookie]), set: () => Promise.resolve() } } },
  );
  const mutate = (method: string) =>
    router.onExtensionMessage(frame(id), id, method, { name: cookie.name, url: 'http://localhost/' });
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
  const contextMenus: MenuRegistry = { menus: new Map() };
  for (const owner of [one, two]) {
    const parent = prepareMenuItem(contextMenus, owner, { id: 1, title: 'Tools' });
    contextMenus.menus.set(owner, new Map([[parent.id, parent]]));
  }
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
  protect(
    router,
    { [one]: grants, [two]: grants },
    {
      session: { extensions: { getExtension: () => ({ manifest: { optional_permissions: ['nativeMessaging'] } }) } },
      contextMenus,
    },
  );
  const call = (id: string, method: string, value: unknown) => router.onExtensionMessage(frame(id), id, method, value);
  const first = (await call(one, 'contextMenus.create', { id: 'read', title: 'Read', parentId: 1 })) as {
    id: string;
    parentId: string;
  };
  const second = (await call(two, 'contextMenus.create', { id: 'read', title: 'Read', parentId: 1 })) as {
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
  router.sendEvent(one, name, { menuItemId: first.id, parentMenuItemId: undefined, selectionText: 'top' }, { id: 7 });
  assert.deepEqual(delivered[1], [one, 'crx-' + name, { menuItemId: 'read', selectionText: 'top' }, { id: 7 }]);

  for (const method of ['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative'])
    await assert.rejects(call(one, method, undefined));
  assert.equal(await call(one, 'permissions.request', { permissions: ['nativeMessaging'] }), false);
});

void test('the toolbar menu opens only the extension’s own options page and a web homepage', async () => {
  const id = 'e'.repeat(32);
  const other = 'f'.repeat(32);
  const page = { url: 'browserclaw://app/renderer/browser/index.html' };
  const toolbar = { session: TOOLBAR, mainFrame: page };
  const menuEvent = { type: 'frame', sender: toolbar, senderFrame: page };
  const opened: unknown[] = [];
  const router = {
    onExtensionMessage: (_event: unknown, _id: string | undefined, _method: string, ...args: unknown[]) => {
      opened.push(args[0]);
      return Promise.resolve();
    },
    addListener: () => undefined,
  };
  let manifest: Record<string, unknown> = {};
  protect(
    router,
    {},
    { session: { extensions: { getExtension: (extension: string) => (extension === id ? { id, manifest } : null) } } },
  );
  const menu = (extensionId: unknown = id) =>
    router.onExtensionMessage(menuEvent, undefined, 'browserAction.activate', {
      eventType: 'contextmenu',
      extensionId,
    });
  for (const allowed of [
    {},
    { options_page: 'options.html', homepage_url: 'https://extension.example/' },
    { options_ui: { page: '/settings/index.html' }, homepage_url: '' },
  ]) {
    manifest = allowed;
    await menu();
  }
  assert.equal(opened.length, 3);
  for (const refused of [
    { options_page: `chrome-extension://${other}/internal.html?action=reset` },
    { options_ui: { page: `chrome-extension://${other}/internal.html` } },
    { options_page: 'options.html', options_ui: { page: '//' + other + '/page.html' } },
    { homepage_url: `chrome-extension://${other}/internal.html` },
    { homepage_url: 'javascript:alert(1)' },
  ]) {
    manifest = refused;
    await assert.rejects(menu(), /does not have access/);
  }
  await assert.rejects(menu(other), /does not have access/);
  await assert.rejects(menu(7), /does not have access/);
  assert.equal(opened.length, 3);
});
