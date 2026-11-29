// A real Codex CLI reads a private, local report through keela, while another tab keeps the keyboard.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron as electron, chromium } from 'playwright-core';
import type { Browser, CDPSession, ElectronApplication, Page } from 'playwright-core';
import { runCodexRead } from './codex-model';

const root = resolve(__dirname, '..');
const exec = promisify(execFile);
const editorHtml = `<!doctype html><title>My editor</title><label>Draft <textarea id="draft"></textarea></label>
<script>
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) document.body.dataset.interrupted = 'hidden';
  });
</script>`;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return `http://127.0.0.1:${String(address.port)}`;
}

function fixture() {
  const cookie = `fixture_session=${randomBytes(20).toString('hex')}`;
  const reportText = `Approved report ${randomBytes(12).toString('hex')}`;
  const events = new EventEmitter();
  const visit = once(events, 'visit');
  const release = once(events, 'release');
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(303, { 'set-cookie': `${cookie}; Path=/; HttpOnly; SameSite=Strict`, location: '/editor' }).end();
    } else if (req.url === '/editor') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(editorHtml);
    } else if (req.url === '/report' && req.headers.cookie?.split('; ').includes(cookie) === true) {
      // Hold the authenticated request open until the test types into the unrelated tab.
      events.emit('visit');
      void release.then(() => {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        // Drawn by a script from a frame callback, like most signed-in apps.
        res.end(`<!doctype html><title>Quarterly report</title><main>Loading…</main><script>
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
    reportText,
    visit,
    release: () => {
      events.emit('release');
    },
  };
}

function chromeBinary(): string {
  const candidates = [
    process.env.BROWSERCLAW_TEST_CHROME_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  const binary = candidates.find((candidate) => candidate !== undefined && existsSync(candidate));
  if (binary === undefined || binary.length === 0)
    throw new Error('Install headed Google Chrome or set BROWSERCLAW_TEST_CHROME_EXECUTABLE.');
  return binary;
}

async function chromeEndpoint(dir: string, exited: () => boolean): Promise<string> {
  const activePort = join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 200; i++) {
    if (exited()) throw new Error('Headed Chrome exited during startup.');
    if (existsSync(activePort)) {
      const [port, path] = readFileSync(activePort, 'utf8').trim().split('\n');
      if (port !== undefined && path !== undefined && /^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(path))
        return `ws://127.0.0.1:${port}${path}`;
    }
    await delay(100);
  }
  throw new Error('Headed Chrome did not publish its test endpoint.');
}

async function registerFromKeela(
  app: ElectronApplication,
  page: Page,
  codexHome: string,
  cwd: string,
  data: string,
): Promise<void> {
  await page.locator('.codex-setup > summary').click();
  await page.locator('#copy-codex-command').click();
  await page
    .locator('#codex-copy-status')
    .filter({ hasText: /Copied/ })
    .waitFor();
  const { command, exe, resources, packaged } = await app.evaluate(async ({ app, clipboard }) => ({
    command: await clipboard.readText(),
    exe: process.execPath,
    resources: process.resourcesPath,
    packaged: app.isPackaged,
  }));
  const helper = packaged ? join(resources, 'codex-mcp.cjs') : join(root, 'dist', 'tools', 'scripts', 'codex-mcp.cjs');
  const args = [
    'mcp',
    'add',
    'browserclaw_keela',
    '--env',
    'ELECTRON_RUN_AS_NODE=1',
    '--',
    exe,
    helper,
    '--user-data',
    data,
  ];
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
  assert.ok(
    command ===
      `codex mcp add browserclaw_keela --env ELECTRON_RUN_AS_NODE=1 -- ${quote(exe)} ${quote(helper)} --user-data ${quote(data)}`,
    'The copied command must register this keela executable and its bundled helper.',
  );
  await exec(process.env.CODEX_CLI ?? 'codex', args, {
    cwd,
    env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
    timeout: 30_000,
  });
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
  assert.ok(state.focused && state.interruption === undefined, 'Reading the report interrupted the foreground editor.');
  assert.equal(state.value, expected);
  assert.equal(state.start, expected.indexOf('|'));
  assert.equal(state.end, state.start);
}

async function pageTargets(observer: CDPSession): Promise<Set<string>> {
  const { targetInfos } = await observer.send('Target.getTargets', {}, { timeout: 2_000 });
  return new Set(targetInfos.filter((target) => target.type === 'page').map((target) => target.targetId));
}

async function verifyClosedReport(observer: CDPSession, report: string, original: Set<string>): Promise<void> {
  // Chrome acknowledges Target.closeTarget before all clients have observed its disappearance.
  const deadline = Date.now() + 5_000;
  let remaining = await pageTargets(observer);
  while (remaining.has(report) && Date.now() < deadline) {
    await delay(100);
    remaining = await pageTargets(observer);
  }
  assert.ok(!remaining.has(report), 'The authenticated report target still exists five seconds after the read.');
  const lost = [...original].filter((id) => !remaining.has(id));
  assert.equal(lost.length, 0, 'Reading the report must preserve every pre-existing page target.');
}

function processGroupExists(leader: number): boolean {
  try {
    process.kill(-leader, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

async function main(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-codex-'));
  const profile = join(temp, 'chrome');
  const keelaData = join(temp, 'keela data');
  const codexHome = join(temp, 'codex');
  const cwd = join(temp, 'project');
  for (const dir of [profile, keelaData, codexHome, cwd]) mkdirSync(dir);
  const site = fixture();
  const base = await listen(site.server);
  assert.equal((await fetch(base + '/report', { redirect: 'manual' })).status, 303);
  const chrome = spawn(
    chromeBinary(),
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--use-mock-keychain',
      '--password-store=basic',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    // Its own process group, so cleanup can wait for Chrome's helper processes too.
    { stdio: 'ignore', detached: true },
  );
  process.once('SIGINT', () => {
    chrome.kill('SIGKILL');
    process.exit(130);
  });
  const exited = new Promise<void>((done) => {
    chrome.once('exit', () => {
      done();
    });
    chrome.once('error', () => {
      done();
    });
  });
  let browser: Browser | undefined;
  let app: ElectronApplication | undefined;
  try {
    const endpoint = await chromeEndpoint(profile, () => chrome.exitCode !== null || chrome.signalCode !== null);
    browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    const [context] = browser.contexts();
    assert.ok(context, 'Chrome must expose its default context.');
    const [editor] = context.pages();
    assert.ok(editor, 'Chrome must start with one page.');
    await editor.goto(base + '/login');
    assert.equal(editor.url(), base + '/editor');
    const packaged = process.env.BROWSERCLAW_KEELA_EXECUTABLE ?? '';
    app = await electron.launch({
      ...(packaged !== '' ? { executablePath: packaged } : {}),
      cwd: root,
      args: [
        ...(packaged !== '' ? [] : [root]),
        ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : []),
      ],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
        ),
        BROWSERCLAW_KEELA_TEST: '1',
        BROWSERCLAW_KEELA_USER_DATA: keelaData,
        BROWSERCLAW_KEELA_TEST_CHROME_WS: endpoint,
      },
    });
    const window = await app.firstWindow();
    await window.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    await registerFromKeela(app, window, codexHome, cwd, keelaData);
    await window.locator('#shared-url').fill(base + '/report');
    await window.locator('#share-page').click();
    await window.locator('#stop-sharing').waitFor();
    // The user deliberately returns to Chrome after approving the share in keela.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.hide();
    });
    await editor.bringToFront();
    await editor.locator('#draft').click();
    await editor.keyboard.insertText('draft | suffix');
    await editor.locator('textarea').evaluate((field: HTMLTextAreaElement) => {
      field.setSelectionRange(6, 6);
      delete document.body.dataset.interrupted;
    });
    await checkFocus(editor, 'draft | suffix');
    const observer = await browser.newBrowserCDPSession();
    const original = await pageTargets(observer);
    let report: string;
    const read = runCodexRead({ codexHome, cwd, expectedText: site.reportText });
    try {
      // Race failure as well as success: a broken MCP registration should surface immediately.
      await Promise.race([
        site.visit,
        read.then(() => {
          throw new Error('Codex finished without visiting the protected report.');
        }),
      ]);
      // The fixture holds navigation open, so identify Chrome's new target by ID even before URL commit.
      const added = [...(await pageTargets(observer))].filter((id) => !original.has(id));
      assert.equal(added.length, 1, 'The protected request must open exactly one new page target.');
      const [opened] = added;
      assert.ok(opened !== undefined);
      report = opened;
      await checkFocus(editor, 'draft | suffix');
      await editor.keyboard.insertText('kept typing');
      await checkFocus(editor, 'draft kept typing| suffix');
    } finally {
      site.release();
      await read;
    }
    await checkFocus(editor, 'draft kept typing| suffix');
    assert.ok(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((keelaWindow) => !keelaWindow.isVisible()),
      ),
      'keela came forward while Codex was reading.',
    );
    await verifyClosedReport(observer, report, original);
    await observer.detach();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.show();
    });
    await window.locator('#stop-sharing').click();
    await window.locator('#sharing-status').filter({ hasText: 'Page sharing is off.' }).waitFor();
    assert.ok(!editor.isClosed(), 'Revoking the share must preserve the working tab.');
    console.log(
      'PASS: Codex read the authenticated report while the foreground editor kept focus, text and selection.',
    );
  } finally {
    site.release();
    await app?.close();
    await browser?.close();
    chrome.kill('SIGTERM');
    await Promise.race([exited, delay(3000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
    await exited;
    const helpersDeadline = Date.now() + 5000;
    while (chrome.pid !== undefined && processGroupExists(chrome.pid) && Date.now() < helpersDeadline) {
      await delay(10);
    }
    site.server.closeAllConnections();
    await new Promise<void>((done) =>
      site.server.close(() => {
        done();
      }),
    );
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Codex acceptance failed.');
  process.exitCode = 1;
});
