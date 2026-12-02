import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication } from 'playwright-core';

interface Observation {
  cookies: string[];
  tabs: (string | null)[];
  windows: (string | null)[];
  undeclared: boolean;
  navigations: boolean;
  created: boolean;
  removed: boolean;
  badge: string;
}

const watchCookies = `
  globalThis.fixtureEvents = [];
  chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
    if (!removed && cookie.name === 'permission_event') globalThis.fixtureEvents.push(cookie.value);
  });
`;

const sample = `async () => {
  const records = await chrome.cookies.getAll({ name: 'browserclaw_extension_fixture' });
  const tabs = await chrome.tabs.query({});
  const windows = await chrome.windows.getAll({ populate: true });
  const context = typeof document === 'undefined' ? 'worker' : 'frame';
  await chrome.action.setBadgeText({tabId: tabs[0].id, text: context});
  const badge = await chrome.action.getBadgeText({tabId: tabs[0].id});
  await chrome.notifications.create(context, {type: 'basic', title: 'Reminder', message: 'Read the draft', iconUrl: 'icon.png'});
  const frames = await chrome.webNavigation.getAllFrames({tabId: tabs[0].id});
  const url = 'https://child.example.test/';
  await chrome.cookies.remove({url, name: 'parent_scope'});
  await chrome.cookies.set({url, domain: '.example.test', name: 'parent_scope', value: 'changed'});
  const created = await chrome.cookies.set({url, name: 'host_scope', value: 'temporary'});
  const removed = await chrome.cookies.remove({url, name: 'host_scope'});
  await chrome.cookies.set({url: 'http://127.0.0.1/', name: 'secure_scope', value: 'unexpected', secure: true});
  return {
    navigations: Array.isArray(frames) && frames.length > 0,
    created: created?.value === 'temporary',
    removed: removed?.name === 'host_scope',
    badge,
    cookies: (records || []).map(cookie => cookie.value).sort(),
    tabs: tabs.map(tab => tab.url || null),
    windows: windows.flatMap(win => win.tabs || []).map(tab => tab.url || null),
    undeclared: await chrome.permissions.request({ origins: ['https://outside.invalid/*'] })
  };
}`;

// Exercise both real IPC senders against a disposable profile and synthetic cookies.
export async function checkExtensionPermissions(app: ElectronApplication, temp: string, base: string): Promise<void> {
  await app.evaluate(async ({ session }, address) => {
    const browser = session.fromPartition('persist:browser');
    await browser.cookies.set({
      url: address,
      name: 'browserclaw_extension_fixture',
      value: 'permitted',
      httpOnly: true,
    });
    await browser.cookies.set({
      url: 'https://example.test/',
      domain: '.example.test',
      name: 'parent_scope',
      value: 'original',
      secure: true,
    });
    await browser.cookies.set({
      url: 'https://outside.invalid',
      name: 'browserclaw_extension_fixture',
      value: 'outside',
      httpOnly: true,
      secure: true,
    });
  }, base);
  for (const permitted of [false, true]) {
    const folder = join(temp, permitted ? 'site-reader' : 'no-access');
    mkdirSync(folder);
    writeFileSync(
      join(folder, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        version: '1.0',
        name: 'browserclaw permission fixture',
        permissions: permitted ? ['cookies', 'webNavigation', 'notifications'] : [],
        action: { default_title: 'Permission fixture' },
        host_permissions: permitted ? ['http://127.0.0.1/*', 'https://child.example.test/*'] : [],
        background: { service_worker: 'worker.js' },
        content_scripts: permitted
          ? [{ matches: ['http://127.0.0.1/*'], js: ['content.js'], run_at: 'document_end' }]
          : [],
      }),
    );
    writeFileSync(join(folder, 'content.js'), "document.documentElement.dataset.browserclawPermissions = 'ran';");
    writeFileSync(
      join(folder, 'icon.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcpkAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    writeFileSync(join(folder, 'page.html'), '<!doctype html><title>Permission fixture</title>');
    writeFileSync(
      join(folder, 'worker.js'),
      `
      ${watchCookies}
      const observe = ${sample};
      chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (message === 'events') respond(globalThis.fixtureEvents);
        if (message === 'observe') {
          observe().then(respond, err => respond({error: String(err)}));
          return true;
        }
      });`,
    );
    const results = await app.evaluate(
      async ({ BrowserWindow, Notification, session, webContents }, fixture) => {
        const browser = session.fromPartition('persist:browser');
        const extension = await browser.extensions.loadExtension(fixture.folder);
        const window = new BrowserWindow({
          show: false,
          webPreferences: { session: browser, contextIsolation: true, sandbox: true, nodeIntegration: false },
        });
        const originalShow = Object.getOwnPropertyDescriptor(Notification.prototype, 'show');
        const notices: { title: string; body: string }[] = [];
        Notification.prototype.show = function () {
          notices.push({ title: this.title, body: this.body });
        };
        try {
          await window.loadURL(extension.url + 'page.html');
          const frame = (await window.webContents.executeJavaScript('(' + fixture.sample + ')()')) as Observation;
          const worker = (await window.webContents.executeJavaScript(
            "chrome.runtime.sendMessage('observe')",
          )) as Observation;
          if (
            notices.length !== (fixture.permitted ? 2 : 0) ||
            notices.some(
              (notice) =>
                notice.title !== 'Extension ' + extension.id ||
                notice.body !== '"browserclaw permission fixture" — Reminder\nRead the draft',
            )
          )
            throw new Error('An extension notification was missing its authenticated sender or original contents.');
          if (fixture.permitted) {
            const toolbar = webContents
              .getAllWebContents()
              .find((contents) => contents.getURL() === 'browserclaw://app/renderer/browser/index.html');
            if (toolbar === undefined) throw new Error('The personal toolbar is missing.');
            const existingTabs: unknown = await toolbar.executeJavaScript(
              'browserclawWindow.getState().then(state => state.tabs.map(tab => tab.id))',
            );
            const tab = (await window.webContents.executeJavaScript(
              "chrome.tabs.create({url:'page.html',active:false})",
            )) as { id: number };
            const target = webContents.fromId(tab.id);
            if (target === undefined) throw new Error('Could not find the extension test tab.');
            try {
              await window.webContents.executeJavaScript(
                `chrome.action.setTitle({tabId:${String(tab.id)},title:'Temporary tab'})`,
              );
              // tabs.create returns the tab before its first document finishes loading.
              const initial = extension.url + 'page.html';
              const deadline = Date.now() + 5_000;
              while (target.getURL() !== initial || target.isLoadingMainFrame()) {
                if (Date.now() >= deadline)
                  throw new Error(`Expected the new tab at ${initial}, got ${target.getURL()}.`);
                await new Promise<void>((resolve) => setTimeout(resolve, 25));
              }
              const binding = (await toolbar.executeJavaScript(`(async () => {
                await browserAction.getState('persist:browser');
                const existing = ${JSON.stringify(existingTabs)};
                const opened = (await browserclawWindow.getState()).tabs.find(tab => !existing.includes(tab.id));
                if (!opened || !existing.length) throw new Error('The toolbar fixture needs two tabs.');
                const list = document.getElementById('extensions');
                const button = () => list.shadowRoot?.getElementById('${extension.id}');
                browserclawWindow.run({type: 'select-tab', id: existing[0]});
                const deadline = Date.now() + 5000;
                while ((await browserclawWindow.getState()).activeId !== existing[0] || !button() || list.tab === ${String(tab.id)} || button().tab !== list.tab) {
                  if (Date.now() >= deadline) throw new Error('The initial toolbar tab did not settle.');
                  await new Promise(resolve => setTimeout(resolve, 25));
                }
                const previous = button().tab;
                return new Promise(resolve => {
                  const finish = event => {
                    observer.disconnect();
                    clearTimeout(timeout);
                    resolve({previous, event, selected: list.tab, button: button()?.tab});
                  };
                  const observer = new MutationObserver(() => {
                    if (list.getAttribute('tab') === '${String(tab.id)}') finish('switch');
                  });
                  const timeout = setTimeout(() => finish('timeout'), 5000);
                  observer.observe(list, {attributes: true, attributeFilter: ['tab']});
                  browserclawWindow.run({type: 'select-tab', id: opened.id});
                });
              })()`)) as { event: string; button?: number };
              if (binding.event !== 'switch' || binding.button !== tab.id)
                throw new Error(
                  `Expected the toolbar button on tab ${String(tab.id)}, got ${JSON.stringify(binding)}.`,
                );

              const editor = fixture.base + '/editor';
              const update = 'chrome.tabs.update(' + String(tab.id) + ',{url:';
              const updated = (await window.webContents.executeJavaScript(update + JSON.stringify(editor) + '})')) as
                { id: number; url?: string } | undefined;
              if (updated?.id !== tab.id || updated.url !== editor || target.getURL() !== editor) {
                throw new Error(
                  `Expected tab ${String(tab.id)} at ${editor}, got ${JSON.stringify(updated)} at ${target.getURL()}.`,
                );
              }
              const marker: unknown = await target.executeJavaScript(
                'document.documentElement.dataset.browserclawPermissions',
              );
              if (marker !== 'ran') throw new Error('The allowed content script did not run.');
              const denied: unknown = await window.webContents.executeJavaScript(
                update + "'browserclaw://app/renderer/index.html'})",
              );
              if (denied !== undefined || target.getURL() !== editor)
                throw new Error(
                  `Expected the update to be denied, got ${JSON.stringify(denied)} at ${target.getURL()}.`,
                );
            } finally {
              await window.webContents.executeJavaScript('chrome.tabs.remove(' + String(tab.id) + ')');
            }
            await window.webContents.executeJavaScript(
              `chrome.action.setTitle({tabId:${String(tab.id)},title:'Closed tab'})`,
            );
            const state = (await toolbar.executeJavaScript("browserAction.getState('persist:browser')")) as {
              actions: { id: string; tabs: Record<string, unknown> }[];
            };
            const action = state.actions.find((entry) => entry.id === extension.id);
            if (action === undefined || Object.hasOwn(action.tabs, String(tab.id)))
              throw new Error('The toolbar retained extension state for a closed tab.');
            await window.webContents.executeJavaScript(fixture.watchCookies + 'chrome.permissions.getAll()');
            await browser.cookies.set({ url: 'https://outside.invalid/', name: 'permission_event', value: 'outside' });
            await browser.cookies.set({ url: fixture.base, name: 'permission_event', value: 'permitted' });
            const deadline = Date.now() + 5_000;
            for (;;) {
              const received = (await window.webContents.executeJavaScript(
                "Promise.all([globalThis.fixtureEvents, chrome.runtime.sendMessage('events')])",
              )) as string[][];
              if (received.some((events) => events.includes('outside')))
                throw new Error('A cookie event crossed its host grant.');
              if (received.every((events) => events.includes('permitted'))) break;
              if (Date.now() >= deadline)
                throw new Error('The allowed cookie event did not reach both extension contexts.');
              await new Promise<void>((resolve) => setTimeout(resolve, 25));
            }
          }
          return [frame, worker];
        } finally {
          if (originalShow === undefined) Reflect.deleteProperty(Notification.prototype, 'show');
          else Object.defineProperty(Notification.prototype, 'show', originalShow);
          window.destroy();
          browser.extensions.removeExtension(extension.id);
        }
      },
      { folder, sample, permitted, watchCookies, base },
    );
    for (const [index, observation] of results.entries()) {
      assert.equal(observation.badge, index === 0 ? 'frame' : 'worker');
      assert.deepEqual(observation.cookies, permitted ? ['permitted'] : []);
      assert.equal(observation.undeclared, false);
      assert.equal(observation.navigations, permitted);
      assert.equal(observation.created, permitted);
      assert.equal(observation.removed, permitted);
      assert.ok(observation.tabs.length > 0);
      assert.equal(observation.tabs.includes(base + '/editor'), permitted);
      for (const pages of [observation.tabs, observation.windows]) {
        assert.ok(pages.every((address) => address === null || (permitted && address.startsWith(base + '/'))));
      }
    }
  }
  await app.evaluate(async ({ session }) => {
    const jar = session.fromPartition('persist:browser').cookies;
    const [parent] = await jar.get({ domain: 'example.test', name: 'parent_scope' });
    const child = await jar.get({ domain: 'child.example.test', name: 'host_scope' });
    const secure = await jar.get({ domain: '127.0.0.1', name: 'secure_scope' });
    if (parent?.value !== 'original' || child.length !== 0 || secure.length !== 0)
      throw new Error('Cookie mutations escaped their approved scope.');
  });
}
