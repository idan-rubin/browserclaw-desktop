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
}

const watchCookies = `
  globalThis.fixtureEvents = [];
  chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
    if (!removed && cookie.name === 'permission_event') globalThis.fixtureEvents.push(cookie.value);
  });
`;

const sample = `async () => {
  const records = await chrome.cookies.getAll({ name: 'keela_extension_fixture' });
  const tabs = await chrome.tabs.query({});
  const windows = await chrome.windows.getAll({ populate: true });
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
    await browser.cookies.set({ url: address, name: 'keela_extension_fixture', value: 'permitted', httpOnly: true });
    await browser.cookies.set({
      url: 'https://example.test/',
      domain: '.example.test',
      name: 'parent_scope',
      value: 'original',
      secure: true,
    });
    await browser.cookies.set({
      url: 'https://outside.invalid',
      name: 'keela_extension_fixture',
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
        name: 'Keela permission fixture',
        permissions: permitted ? ['cookies', 'webNavigation'] : [],
        host_permissions: permitted ? ['http://127.0.0.1/*', 'https://child.example.test/*'] : [],
        background: { service_worker: 'worker.js' },
        content_scripts: permitted
          ? [{ matches: ['http://127.0.0.1/*'], js: ['content.js'], run_at: 'document_end' }]
          : [],
      }),
    );
    writeFileSync(join(folder, 'content.js'), "document.documentElement.dataset.keelaPermissions = 'ran';");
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
      async ({ BrowserWindow, session, webContents }, fixture) => {
        const browser = session.fromPartition('persist:browser');
        const extension = await browser.extensions.loadExtension(fixture.folder);
        const window = new BrowserWindow({
          show: false,
          webPreferences: { session: browser, contextIsolation: true, sandbox: true, nodeIntegration: false },
        });
        try {
          await window.loadURL(extension.url + 'page.html');
          const frame = (await window.webContents.executeJavaScript('(' + fixture.sample + ')()')) as Observation;
          const worker = (await window.webContents.executeJavaScript(
            "chrome.runtime.sendMessage('observe')",
          )) as Observation;
          if (fixture.permitted) {
            const tab = (await window.webContents.executeJavaScript(
              "chrome.tabs.create({url:'page.html',active:false})",
            )) as { id: number };
            const target = webContents.fromId(tab.id);
            if (target === undefined) throw new Error('Could not find the extension test tab.');
            try {
              const update = 'chrome.tabs.update(' + String(tab.id) + ',{url:';
              await window.webContents.executeJavaScript(update + JSON.stringify(fixture.base + '/editor') + '})');
              if (target.getURL() !== fixture.base + '/editor') throw new Error('A regular tab update failed.');
              const marker: unknown = await target.executeJavaScript(
                'document.documentElement.dataset.keelaPermissions',
              );
              if (marker !== 'ran') throw new Error('The allowed content script did not run.');
              await window.webContents.executeJavaScript(update + "'keela://app/renderer/index.html'})");
              if (target.getURL() !== fixture.base + '/editor')
                throw new Error('An extension navigated a tab to a privileged page.');
            } finally {
              await window.webContents.executeJavaScript('chrome.tabs.remove(' + String(tab.id) + ')');
            }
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
          window.destroy();
          browser.extensions.removeExtension(extension.id);
        }
      },
      { folder, sample, permitted, watchCookies, base },
    );
    for (const observation of results) {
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
