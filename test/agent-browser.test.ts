import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { AgentBrowser } from '../src/main/agent-browser';
import type { AgentChrome } from '../src/main/agent-browser';
import type { AgentBrowserState } from '../src/shared/api';
import { eventually } from './eventually';
import { fakeChrome, gatewayCertificates, handshake, openSocket, request } from './fake-chrome';

interface Fixture {
  browser: AgentBrowser;
  file: string;
  states: AgentBrowserState[];
  launches: { stopped: boolean; quit: () => void }[];
  handedOver: () => number;
  failNextLaunch: (error: Error) => void;
  connection: () => { endpoint: string; token: string; authorized: Record<string, string> };
}

const OPEN: AgentBrowserState = { running: true, control: 'agent', agentConnected: false };
const TAKEN: AgentBrowserState = { running: true, control: 'user', agentConnected: false };
const CLOSED: AgentBrowserState = { running: false };

async function fixture(t: TestContext, userData?: string, finishSignIn = () => Promise.resolve()): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-agent-'));
  const upstream = await fakeChrome();
  const states: AgentBrowserState[] = [];
  const launches: Fixture['launches'] = [];
  let handedOver = 0;
  let failure: Error | undefined;
  const launch = (): Promise<AgentChrome> => {
    if (failure !== undefined) {
      const error = failure;
      failure = undefined;
      return Promise.reject(error);
    }
    let quit = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      quit = resolve;
    });
    const launched = { stopped: false, quit };
    launches.push(launched);
    return Promise.resolve({
      transport: upstream.transport,
      beginPrivateSignIn: () => undefined,
      finishPrivateSignIn: () => {
        handedOver++;
        return finishSignIn();
      },
      exited,
      stop: () => {
        launched.stopped = true;
        quit();
        return exited;
      },
    });
  };
  const browser = new AgentBrowser(userData ?? dir, launch, (state) => states.push(state));
  const file = join(userData ?? dir, 'agent-browser.json');
  t.after(async () => {
    await browser.stop();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    browser,
    file,
    states,
    launches,
    handedOver: () => handedOver,
    failNextLaunch: (error) => {
      failure = error;
    },
    connection: () => {
      const { endpoint, token } = JSON.parse(readFileSync(file, 'utf8')) as { endpoint: string; token: string };
      gatewayCertificates.set(endpoint, readFileSync(join(dirname(file), 'agent-browser.pem'), 'utf8'));
      return { endpoint, token, authorized: { authorization: 'Bearer ' + token } };
    },
  };
}

void test('opening starts Chrome once and publishes a private connection file', async (t) => {
  const { browser, file, states, launches, connection } = await fixture(t);
  assert.deepEqual(browser.state(), CLOSED);
  assert.equal(browser.busy, false);
  const opening = browser.start();
  assert.equal(browser.busy, true);
  await Promise.all([opening, browser.start()]);
  assert.equal(launches.length, 1);
  assert.deepEqual(browser.state(), TAKEN);
  assert.equal(existsSync(file), false);
  await browser.handBack();
  assert.deepEqual(browser.state(), OPEN);
  assert.deepEqual(states, [TAKEN, OPEN]);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const { endpoint, token, authorized } = connection();
  assert.match(endpoint, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 200);
});

void test('reports whether an agent is connected', async (t) => {
  const { browser, states, connection } = await fixture(t);
  await browser.start();
  await browser.handBack();
  const { endpoint, token } = connection();
  const agent = await openSocket(endpoint, '/devtools/browser/browserclaw', handshake(token));
  assert.deepEqual(browser.state(), { ...OPEN, agentConnected: true });
  agent.socket.destroy();
  await eventually(() => states.length === 4, 'the agent is reported gone');
  assert.deepEqual(states, [TAKEN, OPEN, { ...OPEN, agentConnected: true }, OPEN]);
});

void test('taking control stops the agent until the browser is handed back', async (t) => {
  const { browser, states, connection } = await fixture(t);
  assert.throws(() => {
    browser.takeControl();
  }, /Open the agent browser first/);
  await assert.rejects(browser.handBack(), /Open the agent browser first/);
  await browser.start();
  await browser.handBack();
  const { endpoint, token, authorized } = connection();
  const agent = await openSocket(endpoint, '/devtools/browser/browserclaw', handshake(token));

  browser.takeControl();
  browser.takeControl();
  assert.deepEqual(browser.state(), TAKEN);
  await agent.closed;
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 423);

  await browser.handBack();
  const fresh = connection();
  await browser.handBack();
  assert.deepEqual(browser.state(), OPEN);
  assert.notEqual(fresh.token, token);
  assert.equal(connection().token, fresh.token);
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 403);
  assert.equal((await request(endpoint, '/json/version', fresh.authorized)).status, 200);
  assert.deepEqual(states, [TAKEN, OPEN, { ...OPEN, agentConnected: true }, TAKEN, OPEN]);
});

void test('keeps control and the signed-in page with the person if new credentials cannot be published', async (t) => {
  const { browser, file, connection, handedOver } = await fixture(t);
  await browser.start();
  await browser.handBack();
  const old = connection();
  browser.takeControl();
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(browser.handBack());
  assert.deepEqual(browser.state(), TAKEN);
  assert.equal(handedOver(), 1);
  assert.notEqual((await request(old.endpoint, '/json/version', old.authorized)).status, 200);
  rmSync(file, { recursive: true });
  await browser.handBack();
  assert.equal((await request(old.endpoint, '/json/version', connection().authorized)).status, 200);
});

void test('repeated handback clicks cannot approve a newly selected page', async (t) => {
  const selectionChanged = new AbortController();
  let page = 'first';
  const approved: string[] = [];
  const { browser, file } = await fixture(t, undefined, () => {
    approved.push(page);
    if (page !== 'first') return Promise.resolve();
    return new Promise<void>((_resolve, reject) => {
      selectionChanged.signal.addEventListener('abort', () => {
        reject(new Error('The selected page changed.'));
      });
    });
  });
  const opening = browser.start();
  await assert.rejects(browser.handBack(), /finish opening or closing/);
  await opening;
  const first = browser.handBack();
  const second = browser.handBack();
  page = 'second';
  selectionChanged.abort();
  await Promise.all([assert.rejects(first, /page changed/), assert.rejects(second, /page changed/)]);
  assert.equal(existsSync(file), false);
  assert.deepEqual(approved, ['first']);
  assert.deepEqual(browser.state(), TAKEN);
  await browser.handBack();
  assert.deepEqual(approved, ['first', 'second']);
  assert.deepEqual(browser.state(), OPEN);
});

void test('closing or exiting during a stalled handback withdraws access immediately', async (t) => {
  for (const nativeClose of [false, true]) {
    let finish!: () => void;
    const { browser, file, launches } = await fixture(
      t,
      undefined,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await browser.start();
    const refused = assert.rejects(browser.handBack(), /closed during handback/);
    if (nativeClose) launches[0]?.quit();
    else await browser.stop();
    await refused;
    await eventually(() => !browser.busy, 'the stalled window closes');
    assert.equal(existsSync(file), false);
    await browser.start();
    finish();
    await Promise.resolve();
    assert.deepEqual(browser.state(), TAKEN);
    assert.equal(existsSync(file), false);
  }
});

void test('waiting for control ends when the browser is handed back, closed, or the wait runs out', async (t) => {
  const { browser } = await fixture(t);
  const never = new AbortController().signal;
  assert.deepEqual(await browser.waitForControl(10_000, never), CLOSED);
  await browser.start();
  await browser.handBack();
  assert.deepEqual(await browser.waitForControl(10_000, never), OPEN);

  browser.takeControl();
  assert.deepEqual(await browser.waitForControl(30, never), TAKEN);
  assert.deepEqual(await browser.waitForControl(10_000, AbortSignal.abort()), TAKEN);
  const abandoned = new AbortController();
  const abandonedWait = browser.waitForControl(10_000, abandoned.signal);
  abandoned.abort();
  assert.deepEqual(await abandonedWait, TAKEN);

  const returned = Promise.all([browser.waitForControl(10_000, never), browser.waitForControl(10_000, never)]);
  await browser.handBack();
  assert.deepEqual(await returned, [OPEN, OPEN]);

  browser.takeControl();
  const closed = browser.waitForControl(10_000, never);
  await browser.stop();
  assert.deepEqual(await closed, CLOSED);
});

void test('serves its status and the wait to Codex', async (t) => {
  const { browser } = await fixture(t);
  const routes = browser.routes();
  const status = routes['/browser-status'];
  const wait = routes['/wait-for-control'];
  assert.ok(status !== undefined && wait !== undefined);
  assert.deepEqual(Object.keys(routes), ['/browser-status', '/wait-for-control']);
  const never = new AbortController().signal;
  assert.deepEqual(await status.handle(never), CLOSED);
  await browser.start();
  await browser.handBack();
  assert.deepEqual(await status.handle(never), OPEN);
  browser.takeControl();
  const waiting = wait.handle(never);
  await browser.handBack();
  assert.deepEqual(await waiting, OPEN);
  assert.ok(wait.timeoutMs > 25_000 && wait.timeoutMs < 60_000, 'The wait must end before Codex gives up on a tool.');
});

void test('closing stops Chrome, withdraws the connection file and refuses the agent', async (t) => {
  const { browser, file, states, launches, connection } = await fixture(t);
  await browser.start();
  await browser.handBack();
  const { endpoint, token, authorized } = connection();
  await Promise.all([browser.stop(), browser.stop()]);
  assert.deepEqual(browser.state(), CLOSED);
  assert.equal(browser.busy, false);
  assert.deepEqual(states, [TAKEN, OPEN, CLOSED]);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(dirname(file), 'agent-browser.pem')), false);
  assert.equal(launches[0]?.stopped, true);
  await assert.rejects(request(endpoint, '/json/version', authorized), { code: 'ECONNREFUSED' });

  await browser.start();
  await browser.handBack();
  assert.equal(launches.length, 2);
  assert.notEqual(connection().token, token);
});

void test('closes when Chrome quits', async (t) => {
  const { browser, file, states, launches } = await fixture(t);
  await browser.start();
  await browser.handBack();
  launches[0]?.quit();
  await eventually(() => !browser.state().running, 'the browser is reported closed');
  await eventually(() => !browser.busy, 'the browser has finished closing');
  assert.deepEqual(states, [TAKEN, OPEN, CLOSED]);
  assert.equal(existsSync(file), false);
});

void test('closing still disconnects the agent and stops Chrome if removing the connection file fails', async (t) => {
  const { browser, file, states, launches, connection } = await fixture(t);
  await browser.start();
  await browser.handBack();
  const { endpoint, token, authorized } = connection();
  const agent = await openSocket(endpoint, '/devtools/browser/browserclaw', handshake(token));
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(browser.stop());
  await agent.closed;
  assert.deepEqual(states.at(-1), CLOSED);
  assert.equal(launches[0]?.stopped, true);
  await assert.rejects(request(endpoint, '/json/version', authorized), { code: 'ECONNREFUSED' });
});

void test('stays closed when Chrome fails to start', async (t) => {
  const { browser, file, states, launches, failNextLaunch } = await fixture(t);
  failNextLaunch(new Error('Install Google Chrome to open the agent browser.'));
  await assert.rejects(browser.start(), /Install Google Chrome/);
  assert.deepEqual(browser.state(), CLOSED);
  assert.equal(browser.busy, false);
  assert.deepEqual(states, []);
  assert.equal(existsSync(file), false);
  await browser.start();
  await browser.handBack();
  assert.equal(launches.length, 1);
});

void test('stops Chrome when the connection file cannot be written', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const blocked = join(dir, 'not-a-directory');
  writeFileSync(blocked, '');
  const { browser, states, launches } = await fixture(t, join(blocked, 'data'));
  await assert.rejects(browser.start());
  assert.deepEqual(browser.state(), CLOSED);
  assert.deepEqual(states, []);
  assert.equal(launches[0]?.stopped, true);
});
