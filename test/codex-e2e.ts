import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import type { ElectronApplication, Page } from 'playwright-core';
import type { KeelaApi } from '../src/shared/api';
import { callKeelaTool } from './codex-model';
import { checkExtensionPermissions } from './extension-policy-e2e';
import { checkDamagedExtensionStartup } from './extension-startup-e2e';
import {
  close,
  codexCli,
  exec,
  launchKeela,
  listen,
  openAgentsPage,
  pageAt,
  registerWithCodex,
  toolbar,
} from './harness';

declare global {
  interface Window {
    browserclaw: KeelaApi;
  }
}

const editorHtml = `<!doctype html><title>My editor</title><label>Draft <textarea id="draft"></textarea></label>
<script>
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) document.body.dataset.interrupted = 'hidden';
  });
</script>`;

// A one-pixel PNG, so the toolbar can draw the icon it stored.
function pixel(red: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    chunk('IDAT', deflateSync(Buffer.from([0, red, 0, 0, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Push notifications are checked in a service worker, where Chromium names no page.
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
  const icons = [pixel(200), pixel(40)] as const;
  const server = createServer((req, res) => {
    if (req.url === '/notification-check/worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(WORKER);
    } else if (req.url === '/icons') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Icons</title><link rel="icon" href="/icon-one.png">');
    } else if (req.url === '/icon-one.png' || req.url === '/icon-two.png') {
      res.writeHead(200, { 'content-type': 'image/png' }).end(icons[req.url === '/icon-one.png' ? 0 : 1]);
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
    icons,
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
  assert.ok(!remaining.has(report), 'The page keela opened for the report is still open five seconds after the read.');
  const lost = [...original].filter((id) => !remaining.has(id));
  assert.equal(lost.length, 0, 'Reading the report must leave every open page alone.');
}

async function main(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-codex-'));
  const keelaData = join(temp, 'keela data');
  const codexHome = join(temp, 'codex');
  const cwd = join(temp, 'project');
  for (const dir of [keelaData, codexHome, cwd]) mkdirSync(dir);
  let redirectDestinationVisits = 0;
  const destination = createServer((_req, res) => {
    redirectDestinationVisits++;
    res.writeHead(200).end('Report at its new address');
  });
  const site = fixture((await listen(destination)) + '/final-report');
  const base = await listen(site.server);
  assert.equal((await fetch(base + '/report', { redirect: 'manual' })).status, 303);
  await checkDamagedExtensionStartup();
  // The person allowed this site to notify them in an earlier session.
  writeFileSync(join(keelaData, 'permissions.json'), JSON.stringify({ [base]: { notifications: true } }));
  let app: ElectronApplication | undefined;
  try {
    app = await launchKeela(keelaData);
    const bar = await toolbar(app);
    await bar.locator('#address').fill(base + '/login');
    await bar.locator('#address').press('Enter');
    const editor = await pageAt(app, '/editor');
    assert.equal(
      await notificationAccess(editor),
      'granted',
      'A site’s service worker keeps the notification access saved for it.',
    );
    assert.equal(editor.url(), base + '/editor');
    const address = bar.locator('#address');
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
    // Model an upgrade from an installation whose Electron executable is gone.
    const legacy = [join(temp, 'old-keela'), 'codex-mcp.cjs', '--user-data', keelaData];
    await exec(codexCli, ['mcp', 'add', 'browserclaw_keela', '--env', 'ELECTRON_RUN_AS_NODE=1', '--', ...legacy], {
      cwd,
      env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
      timeout: 30_000,
    });
    await registerWithCodex(app, agents, codexHome, cwd, keelaData);
    assert.doesNotMatch(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /ELECTRON_RUN_AS_NODE/);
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
      'denied',
      'A check that names no page is refused for a site while keela reads it in the background.',
    );
    site.release();
    await verifyClosedReport(app, report, original);
    assert.equal(await notificationAccess(editor), 'granted', 'The saved access returns once the read has ended.');
    await editor.keyboard.insertText('kept typing');
    await checkFocus(editor, 'draft kept typing| suffix');
    await bar.locator('#open-agents').click();
    await agents.locator('#preview-text').filter({ hasText: site.reportText }).waitFor();
    assert.ok(site.supplementVisits() > 0, 'An approved page can load a child document.');
    assert.equal(await agents.locator('#preview-title').textContent(), 'Quarterly report');
    const unapproved = await callKeelaTool({
      codexHome,
      cwd,
      tool: 'read_shared_page',
      prompt: 'Read my shared report.',
    });
    assert.ok(!unapproved.modelInput.some((input) => input.includes(site.reportText)));
    await agents.locator('#approve-page').click();
    await agents.locator('#stop-sharing').waitFor();
    await bar.locator('.tab').filter({ hasText: 'My editor' }).click();
    await editor.locator('#draft').evaluate((field: HTMLTextAreaElement) => {
      field.focus();
      delete document.body.dataset.interrupted;
    });
    const read = callKeelaTool({
      codexHome,
      cwd,
      tool: 'read_shared_page',
      prompt: 'Read the shared report with browserclaw keela and return its verification marker.',
    }).then(({ output, modelInput }) => {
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
    });
    await read;
    assert.equal(site.visits(), 1, 'The tool returns the approved copy without refreshing the site.');
    await checkFocus(editor, 'draft kept typing| suffix');
    assert.equal(await bar.locator('.tab').count(), tabs, 'Reading the report must not add a tab.');
    assert.equal(
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length),
      windows,
      'Reading the report must not open a window.',
    );
    await bar.locator('#open-agents').click();
    await agents.locator('#stop-sharing').click();
    await agents.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    assert.ok(!editor.isClosed(), 'Stopping sharing must leave the editor tab open.');
    const prior = await agents.evaluate((url) => window.browserclaw.previewCodexPage(url), base + '/report');
    assert.equal(site.visits(), 2, 'A new preview must refresh a previously cacheable report.');
    await agents.reload();
    await agents.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    await assert.rejects(
      agents.evaluate((id) => window.browserclaw.shareCodexPage(id), prior.id),
      /Preview the page again/,
    );
    await agents.locator('#shared-url').fill(base + '/moved-report');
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
    await checkExtensionPermissions(app, temp, base);
    await bar.locator('#new-tab').click();
    await address.fill(base + '/icons');
    await address.press('Enter');
    const icons = await pageAt(app, '/icons');
    const tabShows = (icon: Buffer, why: string): Promise<unknown> =>
      bar
        .waitForFunction(
          (stored) =>
            document.querySelector<HTMLImageElement>('.tab[aria-selected="true"] img.favicon')?.src === stored,
          'data:image/png;base64,' + icon.toString('base64'),
        )
        .catch(() => assert.fail(why));
    await tabShows(site.icons[0], 'A tab must show its page icon.');
    await icons.evaluate(() => {
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (link !== null) link.href = '/icon-two.png';
    });
    await tabShows(site.icons[1], 'A tab must show the icon its page changed to.');
    await bar.locator('.tab[aria-selected="true"] .close').click();
    await bar.locator('#new-tab').click();
    const failedAddress = base.replace('http:', 'https:') + '/requires-tls';
    await address.fill(failedAddress);
    await address.press('Enter');
    await pageAt(app, '/renderer/error/index.html');
    await bar.waitForFunction(
      (url) => document.querySelector<HTMLInputElement>('#address')?.value === url,
      failedAddress,
    );
    assert.equal(await bar.locator('body.secure').count(), 0, 'A failed HTTPS page cannot show a secure indicator.');
    await bar.locator('.tab[aria-selected="true"] .close').click();
    const cleared = await app.evaluate(({ Menu, webContents }) => {
      const menu = Menu.getApplicationMenu();
      const clear = menu?.getMenuItemById('clear-history')?.click as (() => void) | undefined;
      const reopen = menu?.getMenuItemById('reopen-closed-tab')?.click as (() => void) | undefined;
      if (clear === undefined || reopen === undefined) throw new Error('Missing history menu actions.');
      clear();
      const before = webContents.getAllWebContents().length;
      reopen();
      return before === webContents.getAllWebContents().length;
    });
    assert.ok(cleared, 'Clearing history must forget previously closed tabs.');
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
    assert.ok(!errorPage.url().includes('fixture-password'));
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
      // The server holds this response open. Revoking the document must end it before the reader's own deadline.
      await Promise.all([
        once(site.events, 'preview-closed', { signal: AbortSignal.timeout(5_000) }),
        changingOwner === 'reload' ? agents.reload() : bar.locator('.tab[aria-selected="true"] .close').click(),
      ]);
    }
    const reopened = await openAgentsPage(app);
    await reopened.locator('#shared-url').fill(base + '/report');
    await reopened.locator('#share-page').click();
    await reopened.locator('#preview-title').filter({ hasText: 'Quarterly report' }).waitFor();
    console.log('PASS: Codex read the signed-in report in keela while the editor tab kept focus, text and selection.');
  } finally {
    site.finishNavigation();
    site.release();
    await app?.close();
    await Promise.all([close(site.server), close(destination)]);
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Codex acceptance failed.');
  process.exitCode = 1;
});
