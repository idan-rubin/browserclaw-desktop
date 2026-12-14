import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElectronApplication, Page } from 'playwright-core';
import type { BrowserclawApi } from '../src/shared/api';
import { callBrowserclawTool } from './codex-model';
import { checkTabMenu } from './tab-menu-e2e';
import { eventually } from './eventually';
import { checkExtensionPermissions } from './extension-policy-e2e';
import { checkDamagedExtensionStartup } from './extension-startup-e2e';
import {
  close,
  closeBrowserclaw,
  codexCli,
  exec,
  keepClipboard,
  launchBrowserclaw,
  listen,
  openAgentsPage,
  pageAt,
  registerWithCodex,
  toolbar,
} from './harness';

declare global {
  interface Window {
    browserclaw: BrowserclawApi;
  }
}

const editorHtml = `<!doctype html><title>My editor</title><label>Draft <textarea id="draft"></textarea></label>
<button onclick="document.documentElement.requestFullscreen()">Full screen</button>
<script>
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) document.body.dataset.interrupted = 'hidden';
  });
</script>`;

const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('message', (event) => event.ports[0].postMessage(Notification.permission));`;

const notificationAccess = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/notification-check/worker.js', {
      scope: '/notification-check/',
    });
    const worker = registration.active ?? registration.waiting ?? registration.installing;
    if (worker === null) throw new Error('The notification worker did not start.');
    if (worker.state !== 'activated') {
      await new Promise<void>((resolve) => {
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated') resolve();
        });
      });
    }
    const channel = new MessageChannel();
    const answer = new Promise<string>((resolve) => {
      channel.port1.onmessage = (event) => {
        resolve(String(event.data));
      };
    });
    worker.postMessage('check', [channel.port2]);
    return answer;
  });

function fixture(redirectDestination: string) {
  const cookie = `fixture_session=${randomBytes(20).toString('hex')}`;
  const reportText = `Approved report ${randomBytes(12).toString('hex')}`;
  const maskedText = `Masked fixture ${randomBytes(12).toString('hex')}`;
  const blurredText = `Blurred fixture ${randomBytes(12).toString('hex')}`;
  const events = new EventEmitter();
  let visits = 0;
  let movedVisits = 0;
  let otherReportVisits = 0;
  let supplementVisits = 0;
  const visit = once(events, 'visit');
  const release = once(events, 'release');
  const navigationStarted = once(events, 'navigation-started');
  const finishNavigation = once(events, 'finish-navigation');
  const server = createServer((req, res) => {
    if (req.url === '/notification-check/worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(WORKER);
    } else if (req.url === '/icons') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Icons</title><link rel="icon" href="/icon.png">');
    } else if (req.url === '/history-pending') {
      events.emit('history-loading');
      void once(events, 'finish-history').then(() =>
        res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Pending visit</title>'),
      );
    } else if (req.url === '/icon.png') {
      res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from(ICON, 'base64'));
    } else if (req.url === '/login') {
      res.writeHead(303, { 'set-cookie': `${cookie}; Path=/; HttpOnly; SameSite=Strict`, location: '/editor' }).end();
    } else if (req.url === '/waiting') {
      events.emit('navigation-started');
      void finishNavigation.then(() => res.writeHead(204).end());
    } else if (req.url === '/pending-preview') {
      res.once('close', () => events.emit('preview-closed'));
      events.emit('preview-requested');
    } else if (req.url === '/editor') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(editorHtml);
    } else if (req.url === '/moved-report') {
      movedVisits++;
      res.writeHead(302, { location: redirectDestination }).end();
    } else if (req.url === '/report-view?part=1') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<script>location.replace("?part=2")</script>');
    } else if (req.url === '/report-view?part=2') {
      otherReportVisits++;
      res.writeHead(200).end('Another report');
    } else if (req.url === '/report-supplement') {
      supplementVisits++;
      res.writeHead(200, { 'content-type': 'text/html' }).end('<p>Supplement</p>');
    } else if (req.url === '/held-frame') {
      events.emit('frame-requested');
      void once(events, 'release-frame').then(() => res.writeHead(200).end('Supplement'));
    } else if (req.url === '/report' && req.headers.cookie?.split('; ').includes(cookie) === true) {
      visits++;
      events.emit('visit');
      void release.then(() => {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'private, max-age=3600' });
        res.end(`<!doctype html><title>Quarterly report</title><main>Loading…</main>
<iframe src="/report-supplement" title="Report supplement"></iframe>
<span style="-webkit-text-security:disc">${maskedText}</span>
<section style="filter:blur(8px)"><span>${blurredText}</span></section><script>
alert('This report wants your attention.');
requestAnimationFrame(() => setTimeout(() => { document.querySelector('main').textContent = ${JSON.stringify(reportText)}; }, 300));
</script>`);
      });
    } else if (req.url === '/report') {
      res.writeHead(303, { location: '/sign-in-required' }).end();
    } else {
      res.writeHead(404).end();
    }
  });
  return {
    server,
    events,
    reportText,
    maskedText,
    blurredText,
    visit,
    visits: () => visits,
    movedVisits: () => movedVisits,
    otherReportVisits: () => otherReportVisits,
    supplementVisits: () => supplementVisits,
    navigationStarted,
    finishNavigation: () => {
      events.emit('finish-navigation');
    },
    release: () => {
      events.emit('release');
    },
  };
}

async function checkCertificateChooser(application: ElectronApplication, pageUrl: string): Promise<void> {
  const result = await application.evaluate(async ({ app, dialog, webContents }, address) => {
    const tab = webContents.getAllWebContents().find((contents) => contents.getURL() === address);
    if (tab === undefined) throw new Error('The certificate test needs an open personal tab.');
    const certificates = Array.from({ length: 5 }, (_, index) => ({
      subject: { commonName: `Identity ${String(index + 1)}` },
      issuer: { commonName: 'Test issuer' },
      validExpiry: Math.floor(Date.now() / 1000) + 30 * 86400,
      fingerprint: `sha256/${String(index + 1)}`,
    }));
    const messages: string[] = [];
    const answers = ['More Certificates…', 'Identity 5 — issued by Test issuer', 'Don’t Send'];
    // Restore the original method on its receiver after exercising the real event listener.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = dialog.showMessageBox;
    dialog.showMessageBox = (
      ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
    ) => {
      const options = args.length === 1 ? args[0] : args[1];
      messages.push(options.message);
      const wanted = answers.shift() ?? '';
      const response =
        options.buttons?.findIndex((button) => button === wanted || button.startsWith(`${wanted}, expires `)) ?? -1;
      if (response < 0) throw new Error('The expected certificate choice was missing.');
      return Promise.resolve({ response, checkboxChecked: false });
    };
    try {
      const selections = [];
      for (const [contents, authority] of [
        [tab, 'intranet.example:443'],
        [tab, '[::1]:8443'],
        [null, 'intranet.example:443'],
      ] as const) {
        const event = new Event('select-client-certificate', { cancelable: true });
        selections.push(
          await new Promise<number>((resolve) => {
            // Electron 45 supplies the TLS host:port, including brackets for IPv6.
            app.emit(
              'select-client-certificate',
              event,
              contents,
              authority,
              certificates,
              (selected?: (typeof certificates)[number]) => {
                resolve(selected === undefined ? -1 : certificates.indexOf(selected));
              },
            );
          }),
        );
        if (!event.defaultPrevented) throw new Error('Electron would automatically send a certificate.');
      }
      return { messages, selections };
    } finally {
      dialog.showMessageBox = original;
    }
  }, pageUrl);
  assert.deepEqual(result, {
    messages: [
      'Send a certificate to https://intranet.example?',
      'Send a certificate to https://intranet.example?',
      'Send a certificate to https://[::1]:8443?',
    ],
    selections: [4, -1, -1],
  });
}

async function checkToolbar(app: ElectronApplication, bar: Page, editor: Page): Promise<void> {
  const invoke = (label: string) =>
    app.evaluate(({ Menu }, name) => {
      const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
      const click = items?.find((item) => item.label === name)?.click as (() => void) | undefined;
      if (click === undefined) throw new Error(`Missing menu action ${name}.`);
      click();
    }, label);

  const address = bar.locator('#address');
  await address.fill('unfinished draft');
  await invoke('Bookmark This Tab');
  await bar.locator('#bookmark[aria-pressed="true"]').waitFor();
  assert.equal(await address.inputValue(), 'unfinished draft', 'A toolbar update must leave the current edit intact.');
  await address.press('Escape');

  await invoke('Find…');
  await bar.locator('#find:focus').waitFor();
  const find = bar.locator('#find');
  await find.fill('Draft');
  await bar.locator('#find-count').filter({ hasText: '1 of 1' }).waitFor();
  await find.fill('missing phrase');
  await bar.locator('#find-count').filter({ hasText: 'No matches' }).waitFor();
  await find.press('Escape');
  await find.waitFor({ state: 'hidden' });

  await bar.locator('#new-tab').click();
  const page = await pageAt(app, '/renderer/newtab/index.html');
  assert.equal(await page.getByRole('link', { name: /My editor/ }).getAttribute('href'), editor.url());
  const tabs = bar.getByRole('tab');
  const original = tabs.filter({ hasText: 'My editor' });
  const added = tabs.filter({ hasText: 'New Tab' });
  await added.dragTo(original, { targetPosition: { x: 8, y: 16 } });
  await original.click();
  await bar.getByRole('tab', { selected: true }).filter({ hasText: 'My editor' }).waitFor();
  assert.equal(
    await tabs.first().getAttribute('title'),
    'New Tab',
    'The tab order must survive the next state update.',
  );
  await added.locator('.close').click();
  await added.waitFor({ state: 'detached' });
  await bar.locator('#bookmark').click();
  await bar.locator('#bookmark[aria-pressed="false"]').waitFor();
}

async function checkFocus(editor: Page, expected: string): Promise<void> {
  const state = await editor.evaluate(() => {
    const field = document.querySelector<HTMLTextAreaElement>('#draft');
    if (!field) throw new Error('The editor disappeared.');
    return {
      focused: !document.hidden && document.activeElement === field,
      interruption: document.body.dataset.interrupted,
      value: field.value,
      start: field.selectionStart,
      end: field.selectionEnd,
    };
  });
  assert.ok(state.focused && state.interruption === undefined, 'Reading the report interrupted the editor tab.');
  assert.equal(state.value, expected);
  assert.equal(state.start, expected.indexOf('|'));
  assert.equal(state.end, state.start);
}

async function openPages(app: ElectronApplication): Promise<Set<number>> {
  return new Set(
    await app.evaluate(({ webContents }) => webContents.getAllWebContents().map((contents) => contents.id)),
  );
}

async function verifyClosedReport(app: ElectronApplication, report: number, original: Set<number>): Promise<void> {
  const deadline = Date.now() + 5_000;
  let remaining = await openPages(app);
  while (remaining.has(report) && Date.now() < deadline) {
    await delay(100);
    remaining = await openPages(app);
  }
  assert.ok(
    !remaining.has(report),
    'The page browserclaw opened for the report is still open five seconds after the read.',
  );
  const lost = [...original].filter((id) => !remaining.has(id));
  assert.equal(lost.length, 0, 'Reading the report must leave every open page alone.');
}

async function main(): Promise<void> {
  await checkDamagedExtensionStartup();
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-codex-'));
  const browserclawData = join(temp, 'browserclaw data');
  const codexHome = join(temp, 'codex');
  const cwd = join(temp, 'project');
  for (const dir of [browserclawData, codexHome, cwd]) mkdirSync(dir);
  let redirectDestinationVisits = 0;
  const destination = createServer((req, res) => {
    if (req.url === '/embedded-report') {
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<p>Report</p><iframe src="${base}/held-frame"></iframe>`);
      return;
    }
    redirectDestinationVisits++;
    res.writeHead(200).end('Report at its new address');
  });
  const destinationOrigin = await listen(destination);
  const site = fixture(destinationOrigin + '/final-report');
  const base = await listen(site.server);
  assert.equal((await fetch(base + '/report', { redirect: 'manual' })).status, 303);
  writeFileSync(join(browserclawData, 'permissions.json'), JSON.stringify({ [base]: { notifications: true } }));
  let app: ElectronApplication | undefined;
  try {
    app = await launchBrowserclaw(browserclawData);
    await keepClipboard(app);
    const bar = await toolbar(app);
    await bar.locator('#address').fill(base + '/login');
    await bar.locator('#address').press('Enter');
    const editor = await pageAt(app, '/editor');
    await checkCertificateChooser(app, editor.url());
    assert.equal(
      await notificationAccess(editor),
      'granted',
      'A site’s service worker keeps the notification access saved for it.',
    );
    assert.equal(editor.url(), base + '/editor');
    await checkToolbar(app, bar, editor);
    await checkTabMenu(app, bar, editor);
    const address = bar.locator('#address');
    await editor.getByRole('button', { name: 'Full screen' }).click();
    await editor.waitForFunction(() => document.fullscreenElement !== null, undefined, { timeout: 5000 });
    if (process.platform === 'darwin')
      await bar.locator('body.fullscreen').waitFor({ state: 'attached', timeout: 5000 });
    const addressBounds = await address.boundingBox();
    assert.ok(addressBounds);
    const pageTop = await app.evaluate(
      ({ BaseWindow, WebContentsView }, urls) => {
        const views = BaseWindow.getAllWindows()
          .flatMap((window) => window.contentView.children)
          .filter((view): view is Electron.WebContentsView => view instanceof WebContentsView);
        const toolbar = views.find((view) => view.webContents.getURL() === urls.toolbar);
        if (toolbar?.getVisible() !== true) return undefined;
        return views.find((view) => view.webContents.getURL() === urls.page)?.getBounds().y;
      },
      { toolbar: bar.url(), page: editor.url() },
    );
    assert.ok(pageTop !== undefined && pageTop >= addressBounds.y + addressBounds.height);
    assert.equal(await address.inputValue(), editor.url());
    await editor.evaluate(() => {
      void document.exitFullscreen();
    });
    await editor.waitForFunction(() => document.fullscreenElement === null, undefined, { timeout: 5000 });
    await address.fill('unsubmitted address');
    await address.blur();
    assert.equal(await address.inputValue(), editor.url(), 'An abandoned edit must restore the committed address.');
    await address.focus();
    assert.equal(await address.inputValue(), 'unsubmitted address', 'Unfinished typing must return with the focus.');
    await address.press('Escape');
    await address.focus();
    assert.equal(await address.inputValue(), editor.url(), 'Escape must discard unfinished typing.');
    await address.fill(base + '/waiting');
    await address.press('Enter');
    await site.navigationStarted;
    assert.equal(await address.inputValue(), editor.url(), 'A pending destination cannot identify the old document.');
    site.finishNavigation();
    const agents = await openAgentsPage(app);
    await agents.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    assert.equal(await agents.locator('#setup-heading').innerText(), 'Connect your agent');
    assert.equal(await agents.locator('#setup-format').inputValue(), 'json');
    await agents.locator('#setup-format').selectOption('codex');
    assert.equal(await agents.locator('#sharing-heading').innerText(), 'Share a page with your agent');
    // Model an upgrade from an installation whose Electron executable is gone.
    const legacy = [join(temp, 'previous-app'), 'codex-mcp.cjs', '--user-data', browserclawData];
    const cli = {
      cwd,
      env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
      timeout: 30_000,
    };
    await exec(codexCli, ['mcp', 'add', 'previous_desktop', '--env', 'ELECTRON_RUN_AS_NODE=1', '--', ...legacy], cli);
    const list = await agents.getByText('codex mcp list', { exact: true }).innerText();
    assert.match((await exec(codexCli, list.split(' ').slice(1), cli)).stdout, /previous_desktop/);
    const remove = await agents.getByText('codex mcp remove OLD_NAME', { exact: true }).innerText();
    await exec(codexCli, remove.replace('OLD_NAME', 'previous_desktop').split(' ').slice(1), cli);
    await registerWithCodex(app, agents, codexHome, cwd, browserclawData);
    assert.doesNotMatch(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /previous_desktop|ELECTRON_RUN_AS_NODE/);
    await agents.locator('#shared-url').fill(base + '/report#figures');
    const original = await openPages(app);
    const tabs = await bar.locator('.tab').count();
    const windows = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    await agents.locator('#share-page').click();
    await site.visit;
    const added = [...(await openPages(app))].filter((id) => !original.has(id));
    assert.equal(added.length, 1, 'Previewing the report opens one temporary page.');
    const [report] = added;
    assert.ok(report !== undefined);
    const isolated = await app.evaluate(({ session, webContents }, id) => {
      const preview = webContents.fromId(id)?.session;
      return preview !== undefined && !preview.isPersistent() && preview !== session.fromPartition('persist:browser');
    }, report);
    assert.ok(isolated, 'A preview must have its own TLS connections and client certificate cache.');
    await bar.locator('.tab').filter({ hasText: 'My editor' }).click();
    await editor.locator('#draft').click();
    await editor.keyboard.insertText('draft | suffix');
    await editor.locator('textarea').evaluate((field: HTMLTextAreaElement) => {
      field.setSelectionRange(6, 6);
      delete document.body.dataset.interrupted;
    });
    await checkFocus(editor, 'draft | suffix');
    assert.equal(
      await notificationAccess(editor),
      'granted',
      'Reading a page in isolation preserves the personal worker’s permission.',
    );
    site.release();
    await verifyClosedReport(app, report, original);
    assert.equal(await notificationAccess(editor), 'granted', 'The saved access returns once the read has ended.');
    await editor.keyboard.insertText('kept typing');
    await checkFocus(editor, 'draft kept typing| suffix');
    await bar.locator('#open-agents').click();
    await agents.locator('#preview-text').filter({ hasText: site.reportText }).waitFor();
    assert.equal(await agents.locator('#preview-heading').innerText(), 'Text your agent can read');
    assert.ok(site.supplementVisits() > 0, 'An approved page can load a child document.');
    assert.equal(await agents.locator('#preview-title').textContent(), 'Quarterly report');
    const unapproved = await callBrowserclawTool({
      codexHome,
      cwd,
      tool: 'read_shared_page',
      prompt: 'Read my shared report.',
    });
    assert.ok(!unapproved.modelInput.some((input) => input.includes(site.reportText)));
    await agents.locator('#approve-page').click();
    await agents.locator('#stop-sharing').waitFor();
    assert.match(await agents.locator('#sharing-status').innerText(), /Ask your agent to read it/);
    const { output, modelInput } = await callBrowserclawTool({
      codexHome,
      cwd,
      tool: 'read_shared_page',
      prompt: 'Read the shared report with browserclaw and return its verification marker.',
    });
    assert.ok(modelInput[0]?.includes(site.reportText) !== true, 'The prompt already contained the marker.');
    assert.ok(
      output.includes(site.reportText),
      `Codex received a result without the signed-in report marker: ${output.slice(0, 800)}`,
    );
    for (const masked of [site.maskedText, site.blurredText]) {
      assert.ok(
        !modelInput.some((input) => input.includes(masked)) && !output.includes(masked),
        'The shared text included a visually masked fixture value.',
      );
    }
    assert.equal(site.visits(), 1, 'The tool returns the approved copy without refreshing the site.');
    assert.equal(await bar.locator('.tab').count(), tabs, 'Reading the report must not add a tab.');
    assert.equal(
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length),
      windows,
      'Reading the report must not open a window.',
    );
    await agents.locator('#stop-sharing').click();
    await agents.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    assert.ok(!editor.isClosed(), 'Stopping sharing must leave the editor tab open.');
    await agents.locator('#shared-url').fill(base + '/report');
    await agents.locator('#share-page').click();
    await agents.locator('#preview-text').filter({ hasText: site.reportText }).waitFor();
    assert.equal(site.visits(), 2, 'A new preview must refresh a previously cacheable report.');
    await agents.locator('#shared-url').fill(base + '/moved-report');
    await agents.locator('#page-preview').waitFor({ state: 'hidden' });
    assert.equal(await agents.locator('#preview-text').textContent(), '', 'Editing the URL must discard the preview.');
    await agents.locator('#share-page').click();
    await agents.locator('#sharing-error').filter({ hasText: 'changed address' }).waitFor();
    assert.equal(await agents.locator('#approve-page').isVisible(), false);
    assert.equal(site.movedVisits(), 1, 'The selected redirecting page received the request.');
    assert.equal(redirectDestinationVisits, 0, 'Previewing a redirect must never contact its destination.');
    await assert.rejects(
      agents.evaluate((url) => window.browserclaw.previewCodexPage(url), base + '/report-view?part=1'),
      /changed address/,
    );
    assert.equal(site.otherReportVisits(), 0, 'A page-initiated top-level navigation cannot request another query.');
    await Promise.all([
      once(site.events, 'frame-requested', { signal: AbortSignal.timeout(5_000) })
        .then(async () => {
          assert.equal(await notificationAccess(editor), 'granted', 'Embedded previews also use an isolated session.');
        })
        .finally(() => {
          site.events.emit('release-frame');
        }),
      agents.evaluate((url) => window.browserclaw.previewCodexPage(url), destinationOrigin + '/embedded-report'),
    ]);
    assert.equal(await notificationAccess(editor), 'granted');
    await checkExtensionPermissions(app, temp, base);
    await bar.locator('#new-tab').click();
    await address.fill(base + '/icons');
    await address.press('Enter');
    await bar.waitForFunction(
      (stored) => document.querySelector<HTMLImageElement>('.tab[aria-selected="true"] img.favicon')?.src === stored,
      'data:image/png;base64,' + ICON,
    );
    await bar.locator('.tab[aria-selected="true"] .close').click();
    const pendingVisit = base + '/history-pending';
    await bar.locator('#new-tab').click();
    await address.fill(pendingVisit);
    await Promise.all([
      once(site.events, 'history-loading', { signal: AbortSignal.timeout(5000) }),
      address.press('Enter'),
    ]);
    const cleared = await app.evaluate(({ Menu, webContents }) => {
      const menu = Menu.getApplicationMenu();
      const history = menu?.items.find((item) => item.label === 'History')?.submenu;
      const recent = history?.items.find((item) => item.label === 'Recently Visited')?.submenu;
      if (
        recent?.items.some((item) => item.label === 'Icons') !== true ||
        history?.items.some((item) => item.label === 'Icons') === true
      )
        throw new Error('Visited pages must be grouped separately from history commands.');
      const clear = menu?.getMenuItemById('clear-history')?.click as (() => void) | undefined;
      const reopen = menu?.getMenuItemById('reopen-closed-tab')?.click as (() => void) | undefined;
      if (clear === undefined || reopen === undefined) throw new Error('Missing history menu actions.');
      clear();
      const before = webContents.getAllWebContents().length;
      reopen();
      return before === webContents.getAllWebContents().length;
    });
    assert.ok(cleared, 'Clearing history must forget previously closed tabs.');
    site.events.emit('finish-history');
    const completedVisit = await pageAt(app, '/history-pending');
    await completedVisit.waitForLoadState();
    await bar.waitForFunction(
      (url) =>
        document.querySelector<HTMLInputElement>('#address')?.value === url &&
        !document.body.classList.contains('loading'),
      pendingVisit,
    );
    const savedHistory = () =>
      (JSON.parse(readFileSync(join(browserclawData, 'library.json'), 'utf8')) as { history: { url: string }[] })
        .history;
    assert.deepEqual(savedHistory(), []);
    await completedVisit.goto(base + '/icons');
    await eventually(
      () => savedHistory().some((visit) => visit.url === base + '/icons'),
      'a new visit enters history after clearing',
    );
    const failedAddress = base.replace('http:', 'https:') + '/requires-tls';
    const privateAddress = new URL(failedAddress);
    privateAddress.username = 'fixture-user';
    privateAddress.password = 'fixture-password';
    await bar.locator('#new-tab').click();
    await address.fill(privateAddress.href);
    await address.press('Enter');
    const errorPage = await pageAt(app, '/renderer/error/index.html');
    await bar.waitForFunction(
      (url) => document.querySelector<HTMLInputElement>('#address')?.value === url,
      failedAddress,
    );
    assert.equal(await bar.locator('body.secure').count(), 0, 'A failed HTTPS page cannot show a secure indicator.');
    assert.ok(!errorPage.url().includes('fixture-password'));
    assert.equal(await errorPage.locator('#address').textContent(), failedAddress);
    assert.equal(await bar.locator('#bookmark').isVisible(), false);
    await bar.locator('.tab[aria-selected="true"] .close').click();
    const reopenedPrivate = await app.evaluate(({ Menu, webContents }) => {
      const reopen = Menu.getApplicationMenu()?.getMenuItemById('reopen-closed-tab')?.click as (() => void) | undefined;
      if (reopen === undefined) throw new Error('Missing reopen action.');
      const before = webContents.getAllWebContents().length;
      reopen();
      return before !== webContents.getAllWebContents().length;
    });
    assert.equal(reopenedPrivate, false, 'A recently closed URL with embedded credentials must stay forgotten.');
    const secondPage = base + '/editor#second';
    await bar.locator('#new-tab').click();
    await address.fill(secondPage);
    await address.press('Enter');
    await bar.locator('.tab[aria-selected="true"]').filter({ hasText: 'My editor' }).waitFor();
    await bar.locator('#open-agents').click();
    await agents.waitForFunction(
      (url) => document.querySelector<HTMLInputElement>('#shared-url')?.value === url,
      secondPage,
    );
    await agents.locator('#shared-url').fill(base + '/manual');
    await bar.locator('#new-tab').click();
    await bar.locator('#open-agents').click();
    await agents.waitForFunction(() => document.querySelector<HTMLInputElement>('#shared-url')?.value === '');
    for (const changingOwner of ['reload', 'close']) {
      await agents.locator('#shared-url').fill(base + '/pending-preview');
      await Promise.all([
        once(site.events, 'preview-requested', { signal: AbortSignal.timeout(5_000) }),
        agents.locator('#share-page').click(),
      ]);
      await Promise.all([
        once(site.events, 'preview-closed', { signal: AbortSignal.timeout(5_000) }),
        changingOwner === 'reload' ? agents.reload() : bar.locator('.tab[aria-selected="true"] .close').click(),
      ]);
    }
    const reopened = await openAgentsPage(app);
    await reopened.locator('#shared-url').fill(base + '/report');
    await reopened.locator('#share-page').click();
    await reopened.locator('#preview-title').filter({ hasText: 'Quarterly report' }).waitFor();
    console.log(
      'PASS: Codex read the signed-in report in browserclaw desktop while the editor tab kept focus, text and selection.',
    );
  } finally {
    site.finishNavigation();
    site.release();
    if (app !== undefined) await closeBrowserclaw(app);
    await Promise.all([close(site.server), close(destination)]);
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Codex acceptance failed.');
  process.exitCode = 1;
});
