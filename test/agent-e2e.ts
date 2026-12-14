import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElectronApplication, Page } from 'playwright-core';
import type { AgentChrome } from '../src/main/agent-browser';
import { localFilesAreIsolated } from '../src/main/browser/local-files';
import { callBrowserclawTool } from './codex-model';
import { request } from './fake-chrome';
import { tabMenu } from './tab-menu-e2e';
import { eventually } from './eventually';
import {
  close,
  closeBrowserclaw,
  codexCli,
  keepClipboard,
  launchBrowserclaw,
  listen,
  openAgentsPage,
  readTestClipboard,
  registerWithCodex,
  root,
  pageAt,
  writeTestClipboard,
} from './harness';

const agentScript = join(root, 'dist', 'tools', 'test', 'agent-script.js');

const orderHtml = `<!doctype html><title>Order</title>
<label>Customer <input id="customer"></label>
<button id="submit">Submit order</button>
<p id="result"></p>
<script>
  document.querySelector('#submit').addEventListener('click', async () => {
    const customer = document.querySelector('#customer').value;
    await fetch('/submitted?customer=' + encodeURIComponent(customer));
    document.querySelector('#result').textContent = 'Order placed for ' + customer + '.';
  });
</script>`;
const signInHtml = `<!doctype html><title>Sign in</title>
<button id="check">Check order status</button>
<p id="notice"></p>
<script>
  document.querySelector('#check').addEventListener('click', async () => {
    const reply = await fetch('/order-status');
    document.querySelector('#notice').textContent = await reply.text();
  });
</script>
<form method="post" action="/session">
  <label>Password <input id="password" name="password" type="password"></label>
  <button>Sign in</button>
</form>`;
const ORDER_NUMBER = 'ORDER-1042';
const NOTHING_COPIED = 'Nothing copied yet.';
const accountHtml = `<!doctype html><title>Account</title>
<h1>Signed in</h1>
<button id="confirm">Confirm order</button>
<p id="result"></p>
<button id="copy">Copy order number</button>
<p id="copied"></p>
<button id="paste">Paste coupon</button>
<p id="pasted"></p>
<script>
  document.querySelector('#confirm').addEventListener('click', async () => {
    await fetch('/confirmed');
    document.querySelector('#result').textContent = 'Order confirmed.';
  });
  document.querySelector('#copy').addEventListener('click', async () => {
    const copied = document.querySelector('#copied');
    try {
      await navigator.clipboard.writeText('${ORDER_NUMBER}');
      copied.textContent = 'Copied.';
    } catch (error) {
      copied.textContent = String(error);
    }
  });
  document.querySelector('#paste').addEventListener('click', async () => {
    const pasted = document.querySelector('#pasted');
    try {
      pasted.textContent = 'Pasted ' + (await navigator.clipboard.readText());
    } catch (error) {
      pasted.textContent = String(error);
    }
  });
</script>`;

const receiptsHtml = `<!doctype html><title>Receipts</title>
<button id="receipt">Open receipt</button>
<button id="partner">Open partner offer</button>
<script>
  document.querySelector('#receipt').addEventListener('click', () => window.open('/receipt'));
  document.querySelector('#partner').addEventListener('click', () => {
    window.open('http://localhost:' + location.port + '/partner-offer');
  });
</script>`;
const RECORDED = new Set(['/submitted', '/confirmed', '/receipt', '/partner-offer']);

// A shop where placing an order is open to anyone and confirming it needs a signed-in person.
function shop() {
  const events = new EventEmitter();
  const publish = once(events, 'publish');
  const pendingNavigation = once(events, 'pending-navigation');
  const finishNavigation = once(events, 'finish-navigation');
  const password = `secret-${randomBytes(12).toString('hex')}`;
  const cookie = `shop_session=${randomBytes(20).toString('hex')}`;
  const seen: string[] = [];
  const page = (html: string) => ({ status: 200, headers: { 'content-type': 'text/html' }, body: html });
  const redirect = (location: string, headers: Record<string, string> = {}) => ({
    status: 303,
    headers: { location, ...headers },
    body: '',
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const signedIn = req.headers.cookie?.split('; ').includes(cookie) === true;
      const path = new URL(req.url ?? '/', 'http://shop.invalid').pathname;
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      if (path === '/order-status') {
        void publish.then(() => res.writeHead(200, { 'content-type': 'text/plain' }).end('Order status updated.'));
        return;
      }
      if (path === '/pending-navigation') {
        events.emit('pending-navigation');
        void finishNavigation.then(() => res.writeHead(303, { location: '/account' }).end());
        return;
      }
      let reply = { status: 404, headers: {}, body: '' };
      if (path === '/order') reply = page(orderHtml);
      else if (path === '/sign-in') reply = page(signInHtml);
      else if (path === '/session' && req.method === 'POST' && form.get('password') === password)
        reply = redirect('/account', { 'set-cookie': `${cookie}; Path=/; HttpOnly; SameSite=Strict` });
      else if (path === '/session') reply = redirect('/sign-in');
      else if (path === '/account') reply = signedIn ? page(accountHtml) : redirect('/sign-in');
      else if (path === '/submitted') reply = { status: 204, headers: {}, body: '' };
      else if (path === '/confirmed') reply = { status: signedIn ? 204 : 403, headers: {}, body: '' };
      else if (path === '/receipts') reply = page(receiptsHtml);
      else if (path === '/receipt') reply = page('<!doctype html><title>Receipt</title><h1>Receipt</h1>');
      else if (path === '/partner-offer') reply = page('<!doctype html><title>Offer</title><h1>Offer</h1>');
      if (RECORDED.has(path)) seen.push(`${String(reply.status)} ${req.url ?? ''}`);
      const send = (): void => {
        res.writeHead(reply.status, reply.headers).end(reply.body);
      };
      if (path !== '/account' || !signedIn || !events.emit('signed-in-account', send)) send();
    });
  });
  return {
    server,
    password,
    seen,
    pendingNavigation,
    holdNextAccount: async () => {
      const [send] = (await once(events, 'signed-in-account', { signal: AbortSignal.timeout(15_000) })) as [() => void];
      return send;
    },
    finishNavigation: () => events.emit('finish-navigation'),
    publishOrderStatus: () => events.emit('publish'),
  };
}

interface Agent {
  process: ChildProcessWithoutNullStreams;
  // Resolves with the next line the script reports.
  next(): Promise<Record<string, unknown>>;
  finished: Promise<void>;
}

// Starts the stand-in for the script Codex writes. On macOS it runs inside Codex's own sandbox, with the
// network access that the app's setup notes ask for, to prove that those notes are enough.
function runAgent(connectionFile: string, cwd: string, codexHome: string, ...step: [string, ...string[]]): Agent {
  const certificate = join(dirname(connectionFile), 'agent-browser.pem');
  const script = ['env', `NODE_EXTRA_CA_CERTS=${certificate}`, process.execPath, agentScript, connectionFile, ...step];
  const [command, ...args] =
    process.platform === 'darwin'
      ? [
          codexCli,
          'sandbox',
          '-c',
          'sandbox_mode="workspace-write"',
          '-c',
          'sandbox_workspace_write.network_access=true',
          '--',
          ...script,
        ]
      : script;
  assert.ok(command !== undefined);
  const child = spawn(command, args, { cwd, env: { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome } });
  let stdout = '';
  let stderr = '';
  const lines: Record<string, unknown>[] = [];
  const waiting: ((line: Record<string, unknown>) => void)[] = [];
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    for (;;) {
      const end = stdout.indexOf('\n');
      if (end < 0) break;
      const line = JSON.parse(stdout.slice(0, end)) as Record<string, unknown>;
      stdout = stdout.slice(end + 1);
      const waiter = waiting.shift();
      if (waiter !== undefined) waiter(line);
      else lines.push(line);
    }
  });
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const finished = once(child, 'close').then(([code]) => {
    assert.equal(code, 0, `Agent step ${step[0]} failed: ${stderr.trim()}`);
  });
  return {
    process: child,
    finished,
    next: () => {
      const ready = lines.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return Promise.race([
        new Promise<Record<string, unknown>>((resolve) => waiting.push(resolve)),
        finished.then(() => {
          throw new Error('The agent script ended without reporting.');
        }),
      ]);
    },
  };
}

// Only the Electron main process in a test launch exposes the agent window's sessions to the simulated person.
type MainWithTestChrome = typeof globalThis & { __browserclawTestAgentChrome?: AgentChrome };

function agentWindowIsOpen(application: ElectronApplication): Promise<boolean> {
  return application.evaluate(() => (globalThis as MainWithTestChrome).__browserclawTestAgentChrome !== undefined);
}

async function agentToolbar(application: ElectronApplication): Promise<Page> {
  let bar: Page | undefined;
  await eventually(async () => {
    for (const page of application.windows()) {
      if (
        page.url().split('?')[0]?.endsWith('/renderer/browser/index.html') === true &&
        (await page.locator('#window-hand-back').isVisible())
      ) {
        bar = page;
        return true;
      }
    }
    return false;
  }, 'the agent toolbar offers to hand the browser back');
  assert.ok(bar);
  return bar;
}

async function closeDuringHandback(application: ElectronApplication, controls: Page, data: string): Promise<void> {
  type Fixture = typeof globalThis & { writing?: number; acknowledge?: () => void };
  const marker = join(data, 'agent-sign-in-recovery.json');
  writeFileSync(marker, JSON.stringify(['0'.repeat(64)]), { mode: 0o600 });
  await application.evaluate(({ session, webContents }) => {
    const agent = session.fromPartition('persist:agent-browser');
    const cookies = agent.cookies;
    const flush = cookies.flushStore.bind(cookies);
    cookies.flushStore = () => {
      cookies.flushStore = flush;
      const staging = webContents.getAllWebContents().find((tab) => tab.session === agent && tab.debugger.isAttached());
      if (staging === undefined) throw new Error('Missing staging debugger.');
      const fixture = globalThis as Fixture;
      fixture.writing = staging.id;
      return new Promise<void>((resolve) => {
        fixture.acknowledge = resolve;
      });
    };
  });
  await controls.locator('#hand-back').click();
  await eventually(async () => {
    if (await controls.locator('#agent-error').isVisible())
      throw new Error(await controls.locator('#agent-error').innerText());
    return application.evaluate(() => (globalThis as Fixture).writing !== undefined);
  }, 'the cookie write starts');
  assert.ok(await controls.locator('#close-agent-browser').isEnabled());
  await application.evaluate(({ BaseWindow }) => {
    const window = BaseWindow.getAllWindows().find((candidate) => !candidate.isEnabled());
    if (window === undefined) throw new Error('Missing agent window during handback.');
    window.close();
  });
  await status(controls, 'The agent browser is closed.');
  await eventually(
    () =>
      application.evaluate(({ webContents }) => {
        const id = (globalThis as Fixture).writing;
        return id !== undefined && webContents.fromId(id) === undefined;
      }),
    'the staging debugger is disposed',
  );
  assert.equal(existsSync(join(data, 'agent-browser.json')), false);
  assert.ok(existsSync(marker));
  await application.evaluate(() => (globalThis as Fixture).acknowledge?.());
}

async function recordErrorBoxes(application: ElectronApplication): Promise<() => Promise<string[][]>> {
  await application.evaluate(({ dialog }) => {
    const shown: string[][] = [];
    (globalThis as unknown as { __browserclawTestErrors: string[][] }).__browserclawTestErrors = shown;
    dialog.showErrorBox = (title, content) => {
      shown.push([title, content]);
    };
  });
  return () =>
    application.evaluate(
      () => (globalThis as unknown as { __browserclawTestErrors: string[][] }).__browserclawTestErrors,
    );
}

async function signIn(application: ElectronApplication, base: string, password: string): Promise<Page> {
  const signInTab = await application.evaluate(async ({ session, webContents }, address) => {
    const privateSession = session.fromPartition('agent-private-sign-in');
    const tab = webContents.getAllWebContents().find((contents) => contents.session === privateSession);
    if (tab?.getURL() !== 'about:blank') throw new Error('Private sign-in must start with a new blank page.');
    await tab.loadURL(address);
    return tab.getURL();
  }, base + '/sign-in');
  const tab = await pageAt(application, signInTab);
  await tab.getByLabel('Password').fill(password);
  await tab.getByLabel('Password').press('Enter');
  await tab.waitForURL(base + '/account');
  await tab.evaluate(() => {
    document.cookie = 'private_chips=fixture; Path=/; Secure; SameSite=None; Partitioned';
  });
  const cdp = await tab.context().newCDPSession(tab);
  try {
    const stored = await cdp.send('Network.getCookies', { urls: [tab.url()] });
    assert.ok(
      stored.cookies.some((cookie) => cookie.name === 'private_chips' && cookie.partitionKey !== undefined),
      'The fixture must have a real partitioned cookie.',
    );
  } finally {
    await cdp.detach();
  }
  return tab;
}

async function useSiteClipboardButtons(application: ElectronApplication, tab: Page, when: string): Promise<void> {
  const cdp = await tab.context().newCDPSession(tab);
  try {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await writeTestClipboard(application, NOTHING_COPIED);
    await tab.locator('#copy').click();
    await tab.locator('#copied').filter({ hasText: /./ }).waitFor();
    assert.equal(await tab.locator('#copied').innerText(), 'Copied.', `A site's copy button must work ${when}.`);
    assert.equal(await readTestClipboard(application), ORDER_NUMBER);
    await tab.locator('#paste').click();
    await tab.locator('#pasted').filter({ hasText: /./ }).waitFor();
    assert.match(
      await tab.locator('#pasted').innerText(),
      /Read permission denied/,
      `A site must not read the clipboard ${when}.`,
    );
  } finally {
    await cdp.detach();
  }
}

async function status(window: Page, text: string): Promise<void> {
  const note = window.locator('#agent-status');
  try {
    await note.filter({ hasText: text }).waitFor();
  } catch (error) {
    throw new Error(
      `Expected ${text} Saw ${await note.innerText()} ${await window.locator('#agent-error').innerText()}`,
      { cause: error },
    );
  }
}

async function checkLocalDocuments(app: ElectronApplication, dir: string): Promise<void> {
  const documentPath = join(dir, 'local document.html');
  writeFileSync(
    documentPath,
    '<!doctype html><title>Local document fixture</title><iframe src="preview.html"></iframe>',
  );
  writeFileSync(join(dir, 'preview.html'), '<!doctype html><title>Preview fixture</title><p>Preview text</p>');
  const isolated = await localFilesAreIsolated(await app.evaluate(() => process.execPath));
  for (const partition of ['persist:browser', 'persist:agent-browser']) {
    const shouldOpen = isolated && partition === 'persist:browser';
    const result = await app.evaluate(
      async ({ WebContentsView }, options) => {
        const view = new WebContentsView({
          webPreferences: {
            partition: options.partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        const contents = view.webContents;
        try {
          // Chromium can show an error document or reject the navigation when file access is denied.
          await contents.loadURL(options.url).catch(() => undefined);
          const title = contents.getTitle();
          const previewReadable =
            options.shouldOpen &&
            title === 'Local document fixture' &&
            (await contents.executeJavaScript(
              'document.querySelector("iframe")?.contentDocument?.title === "Preview fixture"',
            )) === true;
          return { title, childFrames: contents.mainFrame.frames.length, previewReadable };
        } finally {
          contents.close();
        }
      },
      { partition, shouldOpen, url: pathToFileURL(documentPath).href },
    );
    assert.equal(
      result.title === 'Local document fixture',
      shouldOpen,
      `Unexpected local document access in ${partition}.`,
    );
    if (shouldOpen) {
      assert.equal(result.childFrames, 1, 'The local document should contain the preview frame.');
      assert.equal(result.previewReadable, false, 'The local document could inspect a separate file’s document.');
    }
  }
}

async function main(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-agent-'));
  const browserclawData = join(temp, 'browserclaw data');
  const codexHome = join(temp, 'codex');
  const cwd = join(temp, 'project');
  for (const dir of [browserclawData, codexHome, cwd]) mkdirSync(dir);
  writeFileSync(
    join(browserclawData, 'library.json'),
    JSON.stringify({
      bookmarks: [{ title: 'Personal fixture bookmark', url: 'https://example.invalid/private-bookmark' }],
    }),
  );
  const connectionFile = join(browserclawData, 'agent-browser.json');
  const site = shop();
  const base = await listen(site.server);
  const codex = (tool: string, prompt: string, onToolCall?: () => Promise<void>) =>
    callBrowserclawTool({ codexHome, cwd, tool, prompt, ...(onToolCall !== undefined ? { onToolCall } : {}) });
  const told: string[] = [];
  let app: ElectronApplication | undefined;
  let working: Agent | undefined;
  try {
    app = await launchBrowserclaw(browserclawData);
    await keepClipboard(app);
    const window = await openAgentsPage(app);
    await status(window, 'The agent browser is closed.');
    await registerWithCodex(app, window, codexHome, cwd, browserclawData);

    const closed = await codex('browser_status', 'Check the agent browser with browserclaw.');
    assert.match(closed.output, /The agent browser is closed\. Ask the person to open browserclaw/);
    told.push(...closed.modelInput);

    assert.equal(await window.locator('#agent-heading').innerText(), 'Let your agent use a browser');
    await window.locator('#open-agent-browser').click();
    await status(window, 'You have control.');
    const signInBar = await agentToolbar(app);
    await tabMenu(app, signInBar, 0, 'New Tab to the Right');
    await signInBar.getByRole('tab').nth(1).waitFor();
    await tabMenu(app, signInBar, 0, 'Close Other Tabs');
    await signInBar.getByRole('tab').nth(1).waitFor({ state: 'detached' });
    assert.equal(await window.locator('#hand-back').innerText(), 'Hand back to agent');
    await window.locator('#hand-back').click();
    await status(window, 'Agent access is enabled. Your agent can find open tabs and connect.');
    if (process.platform !== 'win32') assert.equal(statSync(connectionFile).mode & 0o777, 0o600);
    const { token } = JSON.parse(readFileSync(connectionFile, 'utf8')) as { token: string };
    assert.equal(await agentWindowIsOpen(app), true);
    await checkLocalDocuments(app, temp);
    const agentProfile = await app.evaluate(async ({ session, webContents }, site) => {
      const personal = session.fromPartition('persist:browser');
      const agent = session.fromPartition('persist:agent-browser');
      await personal.cookies.set({ url: site, name: 'profile-check', value: 'personal', httpOnly: true });
      return {
        pages: webContents
          .getAllWebContents()
          .filter((page) => page.session === agent)
          .map((page) => page.getURL()),
        cookies: await agent.cookies.get({ name: 'profile-check' }),
        extensions: agent.extensions.getAllExtensions().map((extension) => extension.id),
      };
    }, base);
    assert.deepEqual(agentProfile, { pages: ['about:blank'], cookies: [], extensions: [] });

    const open = await codex('browser_status', 'Check the agent browser with browserclaw.');
    assert.match(open.output, /The agent browser is open and yours to use\./);
    assert.ok(open.output.includes(connectionFile), 'Codex must be told where the connection file is.');
    told.push(...open.modelInput);

    const ordering = runAgent(connectionFile, cwd, codexHome, 'order', base + '/order', 'Ada');
    const ordered = await ordering.next();
    await ordering.finished;
    assert.equal(ordered.url, base + '/order');
    assert.match(String(ordered.snapshot), /Order placed for Ada\./);
    assert.deepEqual(site.seen, ['204 /submitted?customer=Ada'], 'The agent must have typed and clicked in the page.');

    working = runAgent(connectionFile, cwd, codexHome, 'work-until-stopped', base + '/account');
    const blocked = await working.next();
    assert.equal(blocked.url, base + '/sign-in', 'Confirming the order must need a signed-in person.');
    await status(window, 'An agent is connected and can act in this browser.');

    await window.locator('#take-control').click();
    await status(window, 'You have control. Your agent can reconnect after you hand the browser back.');
    site.publishOrderStatus();
    const stopped = await working.next();
    for (const outcome of [stopped.interrupted, stopped.retried, stopped.reconnected]) {
      assert.equal(typeof outcome, 'string');
      assert.notEqual(outcome, 'succeeded', 'Taking control must stop the agent and keep it out.');
    }

    const taken = await codex('browser_status', 'Check the agent browser with browserclaw.');
    assert.match(taken.output, /The person has taken control of the agent browser\. Do not act in it\./);
    told.push(...taken.modelInput);

    const browserclaw = app;
    let handedBack: Promise<void> | undefined;
    let journalPresent: boolean | undefined;
    let discoveryStatus: number | undefined;
    const waited = await codex('wait_for_control', 'Wait until the agent browser is yours again.', async () => {
      const tab = await signIn(browserclaw, base, site.password);
      await useSiteClipboardButtons(browserclaw, tab, 'while the person has control');
      const stopped = createServer();
      const unreachable = await listen(stopped);
      await close(stopped);
      await tab.goto(unreachable).catch(() => undefined);
      await eventually(
        () =>
          browserclaw.evaluate(({ session, webContents }) => {
            const signing = session.fromPartition('agent-private-sign-in');
            return webContents.getAllWebContents().some((page) => page.session === signing && !page.isLoading());
          }),
        'the failed load has finished',
      );
      await window.locator('#hand-back').click();
      await window.locator('#agent-error').filter({ hasText: 'The selected page did not load.' }).waitFor();
      await tab.goto(base + '/account');
      const navigating = tab.goto(base + '/pending-navigation');
      try {
        await site.pendingNavigation;
        await window.locator('#hand-back').click();
        await window.locator('#agent-error').filter({ hasText: 'finish navigating' }).waitFor();
        const errorBoxes = await recordErrorBoxes(browserclaw);
        await (await agentToolbar(browserclaw)).locator('#window-hand-back').click();
        await eventually(async () => (await errorBoxes()).length > 0, 'browserclaw says why it kept control');
        assert.deepEqual(await errorBoxes(), [
          [
            'Could not hand back the browser',
            'Wait for the selected sign-in page to finish navigating, then hand it back again.\n\n' +
              'The agent is still disconnected.',
          ],
        ]);
        assert.equal(
          await browserclaw.evaluate(
            async ({ session }) =>
              (await session.fromPartition('persist:agent-browser').cookies.get({ name: 'shop_session' })).length,
          ),
          0,
        );
      } finally {
        site.finishNavigation();
        await navigating;
      }
      await browserclaw.evaluate(async ({ session, WebContentsView }, url) => {
        const profile = session.fromPartition('persist:agent-browser');
        const view = new WebContentsView({ webPreferences: { session: profile } });
        try {
          view.webContents.debugger.attach('1.3');
          const cookies = ['http://127.0.0.1', 'https://other.example'].map((topLevelSite) => ({
            url,
            name: 'old_partition',
            value: topLevelSite,
            path: '/',
            secure: true,
            sameSite: 'None',
            partitionKey: { topLevelSite, hasCrossSiteAncestor: false },
          }));
          await view.webContents.debugger.sendCommand('Network.setCookies', { cookies });
        } finally {
          view.webContents.close();
        }
        if ((await profile.cookies.get({ name: 'old_partition' })).length !== 2)
          throw new Error('Expected both fixture partitions.');
      }, base);
      // Late enough that Codex is normally already waiting; either order must end the wait.
      handedBack = delay(1_500).then(async () => {
        const account = site.holdNextAccount();
        await window.locator('#hand-back').click();
        const send = await account;
        try {
          journalPresent = existsSync(join(browserclawData, 'agent-sign-in-recovery.json'));
          const { endpoint, token } = JSON.parse(readFileSync(connectionFile, 'utf8')) as {
            endpoint: string;
            token: string;
          };
          const certificate = readFileSync(join(browserclawData, 'agent-browser.pem'), 'utf8');
          discoveryStatus = (
            await request(endpoint, '/json/list', { Authorization: 'Bearer ' + token }, 'GET', certificate)
          ).status;
        } finally {
          send();
        }
      });
    });
    await handedBack;
    assert.equal(journalPresent, false, 'The cookie handback must commit before the destination receives a request.');
    assert.ok(
      discoveryStatus === 403 || discoveryStatus === 423,
      'Discovery must stay locked until the destination commits.',
    );
    assert.match(waited.output, /The browser is yours again\./);
    told.push(...waited.modelInput);
    await status(window, 'Agent access is enabled. Your agent can find open tabs and connect.');

    assert.equal(
      await browserclaw.evaluate(
        async ({ session }) =>
          (await session.fromPartition('persist:agent-browser').cookies.get({ name: 'private_chips' })).length,
      ),
      0,
      'A partitioned sign-in cookie must stay private.',
    );
    assert.deepEqual(
      await browserclaw.evaluate(async ({ session }) =>
        (await session.fromPartition('persist:agent-browser').cookies.get({ name: 'old_partition' })).map(
          ({ value }) => value,
        ),
      ),
      ['https://other.example'],
      'Only the selected top-level site should lose its previous partitioned credential.',
    );
    const { token: renewed } = JSON.parse(readFileSync(connectionFile, 'utf8')) as { token: string };
    assert.ok(renewed !== token, 'Handback must issue a fresh credential.');
    working.process.stdin.end('handed back');
    const stale = await working.next();
    await working.finished;
    assert.equal(typeof stale.stale, 'string');
    assert.notEqual(stale.stale, 'succeeded', 'Handback must require a new connection with the new credential.');

    const confirming = runAgent(connectionFile, cwd, codexHome, 'confirm');
    const confirmed = await confirming.next();
    await confirming.finished;
    assert.deepEqual(
      (confirmed.before as { url?: unknown }).url,
      base + '/account',
      'The agent must resume on the page the person left open.',
    );
    assert.match(String(confirmed.snapshot), /Order confirmed\./);
    assert.deepEqual(site.seen, ['204 /submitted?customer=Ada', '204 /confirmed']);
    await useSiteClipboardButtons(browserclaw, await pageAt(browserclaw, '/account'), 'in an agent tab');
    for (const text of [...told, JSON.stringify([ordered, blocked, stopped, stale, confirmed])]) {
      assert.ok(!text.includes(site.password), 'The password the person typed must not reach Codex.');
      assert.ok(!text.includes(token) && !text.includes(renewed), 'The connection token must not reach the model.');
    }

    const opening = runAgent(connectionFile, cwd, codexHome, 'open-tabs', base + '/receipts');
    const tabs = await opening.next();
    await opening.finished;
    assert.match(
      String(tabs.partner),
      /blocked/,
      'A tab a page opens at an address the agent may not visit is refused.',
    );
    assert.equal(tabs.receipt, 'succeeded', 'A page may open a tab at an address the agent may visit.');
    await eventually(() => site.seen.includes('200 /receipt'), 'the receipt tab loads');
    assert.deepEqual(site.seen.slice(2), ['200 /receipt'], 'The refused address must never be requested.');

    await window.locator('#close-agent-browser').click();
    await status(window, 'The agent browser is closed.');
    assert.equal(existsSync(connectionFile), false);
    await eventually(async () => !(await agentWindowIsOpen(browserclaw)), 'the agent window has closed', 15_000);

    await window.locator('#open-agent-browser').click();
    await status(window, 'You have control.');
    await closeDuringHandback(browserclaw, window, browserclawData);
    await window.locator('#open-agent-browser').click();
    await status(window, 'You have control.');
    await window.locator('#hand-back').click();
    await status(window, 'Agent access is enabled. Your agent can find open tabs and connect.');
    assert.equal(await agentWindowIsOpen(app), true);
    await closeBrowserclaw(app);
    app = undefined;
    assert.equal(existsSync(connectionFile), false);
    assert.equal(existsSync(join(browserclawData, 'codex-bridge.json')), false);
    console.log('PASS: an agent acted in the agent browser, stopped while the person signed in, and resumed.');
  } finally {
    if (working?.process.stdin.writable === true) working.process.stdin.end('finished');
    if (app !== undefined) await closeBrowserclaw(app);
    await working?.finished.catch(() => undefined);
    await close(site.server);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Agent browser acceptance failed.');
  process.exitCode = 1;
});
