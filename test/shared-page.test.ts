import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { previewText, shareable, SharedPageReader } from '../src/main/shared-page';
import type { PageHost } from '../src/main/shared-page';

void test('revoking during background tab creation closes only the new tab and skips navigation', async () => {
  const events = new EventEmitter();
  const commands: string[] = [];
  const cdp = {
    send(method: string, params: unknown): Promise<unknown> {
      commands.push(method);
      if (method === 'Target.createTarget') {
        assert.deepEqual(params, { url: 'about:blank', background: true });
        return new Promise((resolve) =>
          events.once('created', () => {
            resolve({ targetId: 'owned' });
          }),
        );
      }
      assert.equal(method, 'Target.closeTarget');
      assert.deepEqual(params, { targetId: 'owned' });
      return Promise.resolve({ success: true });
    },
  };
  let disconnects = 0;
  const browser = Object.assign(events, {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve(cdp),
    close: () => {
      disconnects++;
      return Promise.resolve();
    },
  }) as unknown as PageHost;
  const reader = new SharedPageReader((address) => {
    assert.equal(address, 'https://example.com/inbox#today');
    return Promise.resolve(browser);
  });
  await reader.enable('https://EXAMPLE.com:443/inbox#today');
  const read = reader.read();
  const stopped = reader.disable();
  assert.equal(reader.enabled, false);
  assert.equal(disconnects, 1, 'Revocation must close the hidden host before an in-flight creation finishes.');
  events.emit('created');
  await assert.rejects(read);
  await stopped;
  assert.deepEqual(commands, ['Target.createTarget', 'Target.closeTarget']);
  assert.equal(disconnects, 1);
  await assert.rejects(reader.read(), /Share a page/);
});

void test('rejects an unapproved URL before opening anything', async () => {
  const reader = new SharedPageReader(() => {
    throw new Error('Unexpected connection');
  });
  for (const url of [
    'http://example.org',
    'http://localhost.example.org',
    'file:///tmp/page',
    'https://user:password@example.org',
  ]) {
    await assert.rejects(reader.enable(url), /Share an HTTPS page/);
    assert.equal(shareable(url), false);
  }
  assert.equal(shareable(''), false);
  assert.equal(shareable('https://example.org/report'), true);
  assert.equal(shareable('http://127.0.0.1:8080/report'), true);
});

void test('a page reader that arrives late cannot revive a revoked share', async () => {
  const events = new EventEmitter();
  let disconnects = 0;
  const browser = {
    close: () => {
      disconnects++;
      return Promise.resolve();
    },
  } as unknown as PageHost;
  const requested = new Promise<void>((resolve) => events.once('requested', resolve));
  const reader = new SharedPageReader(() => {
    events.emit('requested');
    return new Promise((resolve) =>
      events.once('approved', () => {
        resolve(browser);
      }),
    );
  });
  const enabling = reader.enable('https://example.com');
  await requested;
  await reader.disable();
  events.emit('approved');
  await assert.rejects(enabling, /canceled/);
  assert.equal(reader.enabled, false);
  assert.equal(disconnects, 1);
});

void test('stopping ends even when the page reader has stopped answering', { timeout: 15_000 }, async () => {
  const never = new Promise<never>(() => undefined);
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve({ send: () => never }),
    close: () => never,
  }) as unknown as PageHost;
  const reader = new SharedPageReader(() => Promise.resolve(browser));
  await reader.enable('https://example.com/inbox');
  void reader.read().catch(() => undefined);
  await reader.disable();
  assert.equal(reader.enabled, false);
});

void test('the preview bounds both fields and makes nonprinting controls readable before sharing', () => {
  assert.deepEqual(previewText({ title: 't'.repeat(600), text: 'x'.repeat(40_000) }), {
    title: 't'.repeat(512),
    text: 'x'.repeat(16_000),
  });
  assert.equal(previewText({ title: '', text: 'a\u202eb\nc' }).text, 'a\\u202eb\nc');
  assert.equal(previewText({ title: 'A\ufe0f', text: 'B\u{e0100}' }).title, 'A\\ufe0f');
  assert.equal(previewText({ title: '', text: 'B\u{e0100}' }).text, 'B\\udb40\\udd00');
});

interface Script {
  navigation?: Record<string, unknown>;
  // What the page reports on each look: a value, or an error to answer with.
  looks: unknown[];
  failing?: string;
  unanswered?: string;
}

// Stands in for browserclaw desktop's page reader while one background page is read, with time under the test's control.
async function readThrough(t: TestContext, script: Script) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events = new EventEmitter();
  const commands: string[] = [];
  const emit = (sessionId: string, message: unknown): void => {
    events.emit('Target.receivedMessageFromTarget', { sessionId, message: JSON.stringify(message) });
  };
  let looks = 0;
  const answer = (method: string): Record<string, unknown> => {
    if (method === script.failing) return { error: { message: `${method} failed` } };
    if (method === 'Page.navigate') return { result: script.navigation ?? { frameId: 'frame' } };
    if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 7 } };
    if (method !== 'Runtime.evaluate') return {};
    const look = script.looks[Math.min(looks++, script.looks.length - 1)];
    if (look instanceof Error) return { error: { message: look.message } };
    return { result: look === 'exception' ? { exceptionDetails: {} } : { result: { value: look } } };
  };
  const cdp = {
    on: (name: string, listener: (event: unknown) => void) => events.on(name, listener),
    off: (name: string, listener: (event: unknown) => void) => events.off(name, listener),
    send(method: string, params: { message?: string }): Promise<unknown> {
      if (method !== 'Target.sendMessageToTarget') {
        commands.push(method);
        return Promise.resolve({ targetId: 'tab', sessionId: 'session' });
      }
      const { id, method: sent } = JSON.parse(params.message ?? '') as { id: number; method: string };
      commands.push(sent);
      if (sent === script.unanswered) return Promise.resolve({});
      queueMicrotask(() => {
        emit('another-session', { id, result: { frameId: 'wrong' } });
        emit('session', { id: id + 1000, result: {} });
        emit('session', { id, ...answer(sent) });
      });
      return Promise.resolve({});
    },
  };
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve(cdp),
    close: () => Promise.resolve(),
  }) as unknown as PageHost;
  const reader = new SharedPageReader(() => Promise.resolve(browser));
  await reader.enable('https://example.com/report');
  let settled = false;
  const reading = Promise.all([reader.read(), reader.read()]).finally(() => {
    settled = true;
  });
  reading.catch(() => undefined);
  const lifecycle = (name: string, frameId = 'frame'): void => {
    emit('session', { method: 'Page.lifecycleEvent', params: { frameId, name } });
  };
  const navigated = (url: string): void => {
    emit('session', { method: 'Page.frameNavigated', params: { frame: { id: 'frame', url } } });
  };
  // Lets the read run for up to `ms` of its own time, and returns how long it took to finish.
  const pass = async (ms: number): Promise<number> => {
    let elapsed = 0;
    while (!settled && elapsed < ms) {
      t.mock.timers.tick(50);
      elapsed += 50;
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
    return elapsed;
  };
  return { reader, reading, commands, lifecycle, navigated, pass, isSettled: () => settled };
}

void test('reads the text once it has stopped changing on an idle page', async (t) => {
  const page = { title: 'Report', text: 'Total 42' };
  const { reading, commands, lifecycle, pass } = await readThrough(t, {
    looks: ['pending', { title: 'Report', text: 'Loading' }, page],
  });
  await pass(100);
  lifecycle('networkIdle', 'another-frame');
  lifecycle('init');
  lifecycle('networkIdle');
  const took = await pass(10_000);
  assert.ok(took >= 1_000 && took < 2_000, `An idle page settles after a second, not ${String(took)} ms.`);
  assert.deepEqual(await reading, [page, page]);
  assert.deepEqual(commands.slice(0, 8), [
    'Target.createTarget',
    'Target.attachToTarget',
    'Network.enable',
    'Network.setCacheDisabled',
    'Page.enable',
    'Page.setLifecycleEventsEnabled',
    'Emulation.setFocusEmulationEnabled',
    'Page.navigate',
  ]);
  assert.equal(commands.filter((command) => command === 'Target.createTarget').length, 1);
  assert.equal(commands.at(-1), 'Target.closeTarget');
});

void test('waits longer for a page that is still loading, and stops waiting for one that never settles', async (t) => {
  const loading = await readThrough(t, { looks: [{ title: 'Report', text: 'Total 42' }] });
  const took = await loading.pass(10_000);
  assert.ok(took >= 3_000 && took < 4_000, `A loading page settles after three seconds, not ${String(took)} ms.`);
  assert.deepEqual((await loading.reading)[0], { title: 'Report', text: 'Total 42' });
  t.mock.timers.reset();

  const ticking = Array.from({ length: 400 }, (_, second) => ({ title: 'Clock', text: `Tick ${String(second)}` }));
  const restless = await readThrough(t, { looks: ticking });
  const limit = await restless.pass(20_000);
  assert.ok(limit >= 8_000 && limit < 9_000, `A restless page is read after eight seconds, not ${String(limit)} ms.`);
  assert.equal((await restless.reading)[0].title, 'Clock');
});

void test('keeps looking while the page replaces its context', async (t) => {
  const page = { title: 'Report', text: 'Total 42' };
  const { reading, pass } = await readThrough(t, {
    looks: [new Error('Cannot find context with specified id'), new Error('Execution context was destroyed.'), page],
  });
  await pass(10_000);
  assert.deepEqual((await reading)[0], page);
});

void test('remembers a different committed document even if its address later matches the grant', async (t) => {
  const { reading, navigated, pass } = await readThrough(t, { looks: [{ title: 'Report', text: 'Heading' }] });
  await pass(100);
  navigated('https://example.com/another-report');
  navigated('https://example.com/report');
  await pass(1_000);
  await assert.rejects(reading, /shared page changed address/);
});

void test('explains why a page could not be read, and always closes its tab', async (t) => {
  const failures: [Script, RegExp][] = [
    [{ looks: ['redirected'] }, /shared page changed address/],
    [{ looks: ['exception'] }, /browserclaw desktop could not read the shared page/],
    [{ looks: [new Error('Target crashed')] }, /Target crashed/],
    [
      { looks: [], navigation: { frameId: 'frame', errorText: 'net::ERR_FAILED' } },
      /browserclaw desktop could not open/,
    ],
    [{ looks: [], navigation: { frameId: 'frame', isDownload: true } }, /browserclaw desktop could not open/],
    [{ looks: [], navigation: {} }, /browserclaw desktop could not open/],
    [{ looks: [], failing: 'Network.setCacheDisabled' }, /Network\.setCacheDisabled failed/],
    [{ looks: [], failing: 'Page.enable' }, /Page\.enable failed/],
  ];
  for (const [script, message] of failures) {
    const { reading, commands, pass } = await readThrough(t, script);
    await pass(1_000);
    await assert.rejects(reading, message);
    assert.equal(commands.at(-1), 'Target.closeTarget');
    if (script.failing === 'Network.setCacheDisabled') assert.ok(!commands.includes('Page.navigate'));
    t.mock.timers.reset();
  }
});

void test('revoking the share interrupts a read, whatever it was waiting for', async (t) => {
  for (const script of [{ looks: ['pending'] }, { looks: [], unanswered: 'Page.navigate' }]) {
    const { reader, reading, commands, pass } = await readThrough(t, script);
    await pass(300);
    const stopping = reader.disable();
    await pass(300);
    await stopping;
    await assert.rejects(reading, /interrupted|aborted/i);
    assert.equal(reader.enabled, false);
    assert.equal(commands.at(-1), 'Target.closeTarget');
    t.mock.timers.reset();
  }
});

void test('sharing fails cleanly when the page reader goes away or cannot open a session', async () => {
  let closes = 0;
  const broken = {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.reject(new Error('No session')),
    close: () => {
      closes++;
      return Promise.resolve();
    },
  } as unknown as PageHost;
  const failing = new SharedPageReader(() => Promise.resolve(broken));
  await assert.rejects(failing.enable('https://example.com'), /No session/);
  assert.equal(closes, 1);
  assert.equal(failing.enabled, false);

  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve({}),
    close: () => Promise.resolve(),
  });
  const reader = new SharedPageReader(() => Promise.resolve(browser as unknown as PageHost));
  await reader.enable('http://localhost:3000/report');
  assert.equal(reader.enabled, true);
  browser.emit('disconnected');
  assert.equal(reader.enabled, false);
  await assert.rejects(reader.read(), /Share a page/);
});
