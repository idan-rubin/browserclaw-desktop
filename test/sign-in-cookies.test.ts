import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  copyPreviewCookies,
  finishCookieHandback,
  signInCookies,
  waitForHandback,
} from '../src/main/browser/sign-in-cookies';
import { eventually } from './eventually';

type Approved = Awaited<ReturnType<typeof signInCookies>>;
type Cookie = Approved['cookies'][number];
type Write = Record<string, unknown>;

const address = 'https://account.example.test/app/inbox';
const host = 'account.example.test';
const top = { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false };
const other = { topLevelSite: 'https://other.test', hasCrossSiteAncestor: false };
const approved = (...cookies: Cookie[]): Approved => ({ cookies, topLevelSite: top.topLevelSite });
const installed = {
  name: 'session',
  value: 'selected',
  domain: host,
  path: '/app',
  secure: true,
  httpOnly: true,
  sameSite: 'Strict',
  priority: 'Medium',
  sourceScheme: 'Secure',
  sourcePort: 443,
} as const;
const signedIn: Cookie = { ...installed, session: true, expires: -1 };
const expired = { ...installed, value: '', expires: 1 };

function journal(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'browserclaw-sign-in-'));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  return join(folder, 'recovery.json');
}

// A Network.getCookies URL filter preserves the staging document’s top-level partition key.
function inspector(
  before: Cookie[],
  after = before,
  blank = false,
  frame = { url: address, domainAndRegistry: 'example.test' },
) {
  const writes: Write[] = [];
  let cookies = before;
  return {
    writes,
    sendCommand(method: string, options?: { urls?: string[]; cookies?: Write[] }): Promise<unknown> {
      if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame } });
      if (method === 'Network.getCookies') {
        assert.deepEqual(options?.urls, [frame.url]);
        return Promise.resolve({
          cookies: blank
            ? cookies.filter((c) => c.partitionKey === undefined && c.partitionKeyOpaque !== true)
            : cookies,
        });
      }
      if (method === 'Network.getAllCookies') return Promise.resolve({ cookies });
      assert.equal(method, 'Network.setCookies');
      assert.ok(options?.cookies);
      if (writes.length === 0) cookies = after;
      else
        for (const deletion of options.cookies) {
          assert.equal(deletion.expires, 1);
          cookies = cookies.filter(
            (cookie) =>
              cookie.domain !== deletion.domain ||
              cookie.name !== deletion.name ||
              cookie.path !== deletion.path ||
              cookie.partitionKey !== deletion.partitionKey,
          );
        }
      writes.push(...options.cookies);
      return Promise.resolve({});
    },
  };
}

const replace = (t: TestContext, agent: ReturnType<typeof inspector>, address: string, approved: Approved) =>
  finishCookieHandback(
    { inspector: agent, flush: () => Promise.resolve() },
    journal(t),
    { address, approved },
    () => undefined,
  );

void test('expires the stale parent-domain and matching partition cookies and installs the selected cookie host-only', async (t) => {
  const parent = { ...signedIn, domain: '.example.test', value: 'previous' };
  const topPartition = { ...signedIn, partitionKey: top, value: 'old-partition' };
  const retained = [
    { ...signedIn, partitionKey: other, value: 'unrelated-site' },
    { ...signedIn, partitionKey: { ...top, hasCrossSiteAncestor: true }, value: 'third-party' },
    { ...signedIn, partitionKeyOpaque: true, value: 'opaque' },
    { ...signedIn, partitionKey: { ...top, topLevelSite: 'http://example.test' }, value: 'other-scheme' },
    { ...signedIn, partitionKey: top, domain: 'sibling.example.test', value: 'other-host' },
    { ...signedIn, partitionKey: top, path: '/app/inbox-old', value: 'other-path' },
  ];
  const agent = inspector([parent, topPartition, ...retained], [signedIn, ...retained], true);
  await replace(t, agent, address, approved({ ...signedIn, domain: '.example.test' }));
  assert.deepEqual(agent.writes, [
    { ...expired, domain: '.example.test' },
    { ...expired, partitionKey: top },
    installed,
  ]);
});

void test('handing back a signed-out page clears its previous session and preserves unrelated partitions', async (t) => {
  const retained = { ...signedIn, partitionKey: other };
  const agent = inspector([signedIn, retained], [retained], true);
  await replace(t, agent, address, approved());
  assert.deepEqual(agent.writes, [expired]);
});

void test('rejects source cookies that would collapse into the same host-only identity', async () => {
  const parent = { ...signedIn, domain: '.example.test', value: 'different-account' };
  const source = inspector([signedIn, parent]);
  await assert.rejects(signInCookies(source, address), /overlapping/i);
  assert.deepEqual(source.writes, []);
  const partitioned = { ...parent, partitionKey: top };
  const opaque = { ...parent, partitionKeyOpaque: true };
  const differentPath = { ...signedIn, path: '/' };
  assert.deepEqual(
    await signInCookies(inspector([signedIn, partitioned, opaque, differentPath]), address),
    approved(signedIn, differentPath),
  );
});

void test('uses the exact site reported by Chromium for a tenant on a private public suffix', async (t) => {
  const frame = { url: 'https://work.tenant.github.io/app/inbox', domainAndRegistry: 'tenant.github.io' };
  const tenant = { topLevelSite: 'https://tenant.github.io', hasCrossSiteAncestor: false };
  const suffix = { topLevelSite: 'https://github.io', hasCrossSiteAncestor: false };
  const tenantCookie = { ...signedIn, domain: 'work.tenant.github.io', partitionKey: tenant };
  const distinct = { ...tenantCookie, partitionKey: suffix };
  const selection = await signInCookies(inspector([], [], false, frame), frame.url);
  assert.deepEqual(selection, { cookies: [], topLevelSite: tenant.topLevelSite });
  const agent = inspector([tenantCookie, distinct], [distinct], true, frame);
  await replace(t, agent, frame.url, selection);
  assert.deepEqual(
    agent.writes.map((cookie) => cookie.partitionKey),
    [tenant],
  );
});

void test('uses the hostname without its port when Chromium reports an empty registrable domain', async () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const frame = { url: `http://${host}:8123/app/inbox`, domainAndRegistry: '' };
    const selection = await signInCookies(inspector([], [], false, frame), frame.url);
    assert.deepEqual(selection, { cookies: [], topLevelSite: `http://${host}` });
  }
});

void test('rejects handback and expires the affected host-only copies when the final cookies differ', async (t) => {
  const persistent = { ...signedIn, session: false, expires: 1_880_000_000 };
  const second = { ...signedIn, name: 'language', value: 'en' };
  for (const [selected, actual] of [
    [[signedIn], []],
    [[signedIn], [{ ...signedIn, value: 'previous' }]],
    [[signedIn], [{ ...signedIn, domain: '.example.test' }]],
    [[signedIn], [{ ...signedIn, httpOnly: false }]],
    [[signedIn], [signedIn, { ...signedIn, partitionKey: top }]],
    [[persistent], [{ ...persistent, expires: persistent.expires + 86_400 }]],
    [
      [signedIn, second],
      [signedIn, signedIn],
    ],
  ] satisfies [Cookie[], Cookie[]][]) {
    const agent = inspector([], actual, true);
    await assert.rejects(replace(t, agent, address, approved(...selected)), /could not match/i);
    assert.deepEqual(
      agent.writes.slice(selected.length).map(({ name, value, expires }) => ({ name, value, expires })),
      actual
        .filter(
          (cookie) =>
            cookie.domain === host &&
            cookie.partitionKey === undefined &&
            selected.some(
              (source) => source.name === cookie.name && source.path === cookie.path && source.value === cookie.value,
            ),
        )
        .map(({ name }) => ({ name, value: '', expires: 1 })),
    );
  }
});

void test('recovers an interrupted write before a blank handback after restart', async (t) => {
  const file = journal(t);
  const retained = [
    { ...signedIn, domain: '.example.test' },
    { ...signedIn, domain: 'other.example.test' },
    { ...signedIn, path: '/unrelated' },
    { ...signedIn, name: 'other-account' },
    { ...signedIn, partitionKey: top },
  ];
  let jar = [...retained];
  let unavailable = false;
  let keepCookie = true;
  let flushFails = true;
  let opened = 0;
  const open = (): void => {
    opened++;
  };
  const store = () => ({
    inspector: {
      sendCommand(method: string, options?: { cookies?: Write[] }): Promise<unknown> {
        if (unavailable) return Promise.reject(new Error('Debugger unavailable.'));
        if (method === 'Network.getCookies') return Promise.resolve({ cookies: [] });
        if (method === 'Network.getAllCookies') return Promise.resolve({ cookies: jar });
        assert.equal(method, 'Network.setCookies');
        assert.ok(options?.cookies);
        if (options.cookies.some((cookie) => cookie.value === signedIn.value)) {
          assert.ok(existsSync(file));
          jar.push(signedIn);
          unavailable = true;
          return Promise.resolve({});
        }
        assert.deepEqual(options.cookies, [expired]);
        if (!keepCookie) jar = [...retained];
        return Promise.resolve({});
      },
    },
    flush: () => (flushFails ? Promise.reject(new Error('Cookie store unavailable.')) : Promise.resolve()),
  });
  await assert.rejects(
    finishCookieHandback(store(), file, { address, approved: approved(signedIn) }, open),
    /Debugger unavailable/,
  );
  const saved = readFileSync(file, 'utf8');
  assert.match(saved, /^\["[0-9a-f]{64}"\]$/u);
  assert.equal(opened, 0);
  unavailable = false;
  await assert.rejects(finishCookieHandback(store(), file, undefined, open), /Cookie store unavailable/);
  assert.ok(existsSync(file));
  flushFails = false;
  await assert.rejects(finishCookieHandback(store(), file, undefined, open), /could not be removed/);
  assert.ok(existsSync(file));
  assert.equal(opened, 0);
  keepCookie = false;
  await finishCookieHandback(store(), file, undefined, open);
  assert.deepEqual(jar, retained);
  assert.equal(existsSync(file), false);
  assert.equal(opened, 1);
});

void test('interrupting a write preserves recovery until the native acknowledgement', async (t) => {
  for (const confirmed of [true, false]) {
    const file = journal(t);
    const stop = new AbortController();
    const agent = inspector([], [signedIn], true);
    const store = { inspector: agent, flush: () => Promise.resolve() };
    const send = agent.sendCommand.bind(agent);
    let finish!: () => void;
    agent.sendCommand = async (method, params) => {
      const result = await send(method, params);
      if (method === 'Network.setCookies')
        await new Promise<void>((resolve, reject) => {
          finish = confirmed
            ? resolve
            : () => {
                reject(new Error('Debugger closed.'));
              };
        });
      return result;
    };
    const transfer = finishCookieHandback(
      { ...store, signal: stop.signal },
      file,
      { address, approved: approved(signedIn) },
      () => assert.fail('The old handback cannot open a tab.'),
    );
    const stopped = assert.rejects(waitForHandback(transfer, stop.signal), /closed/);
    await eventually(() => typeof finish === 'function', 'the cookie write is pending');
    stop.abort(new Error('Window closed.'));
    await stopped;
    assert.ok(existsSync(file));
    const retry = () => finishCookieHandback(store, file, undefined, () => true);
    await assert.rejects(retry(), /unconfirmed/);
    agent.sendCommand = send;
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (confirmed) {
      assert.equal(await retry(), true);
      assert.deepEqual(agent.writes, [installed, expired]);
      assert.equal(existsSync(file), false);
    } else {
      await assert.rejects(retry(), /unconfirmed/);
      assert.ok(existsSync(file));
    }
  }
});

void test('keeps the marker through agent window creation and cleans up if the window closes', async (t) => {
  const file = journal(t);
  const agent = inspector([], [signedIn], true);
  await assert.rejects(
    finishCookieHandback(
      { inspector: agent, flush: () => Promise.resolve() },
      file,
      { address, approved: approved(signedIn) },
      () => {
        assert.ok(existsSync(file));
        throw new Error('Window closed.');
      },
    ),
    /Window closed/,
  );
  assert.deepEqual(agent.writes, [installed, expired]);
  assert.equal(existsSync(file), false);
});

void test('preserves the prior agent login after an interruption before the first cookie write', async (t) => {
  for (const previous of [{ ...signedIn, value: 'previous-account' }, signedIn]) {
    const file = journal(t);
    const store = inspector([previous], [previous], true);
    const read = store.sendCommand.bind(store);
    let interrupted = false;
    store.sendCommand = (method, options) => {
      if (method === 'Network.setCookies') {
        assert.ok(existsSync(file));
        interrupted = true;
      }
      return interrupted ? Promise.reject(new Error('Interrupted before write.')) : read(method, options);
    };
    await assert.rejects(
      finishCookieHandback(
        { inspector: store, flush: () => Promise.resolve() },
        file,
        { address, approved: approved(signedIn) },
        () => assert.fail('The agent must stay disconnected.'),
      ),
      /Interrupted before write/,
    );
    assert.equal(store.writes.length, 0);
    assert.ok(existsSync(file));
    const restarted = inspector([previous], [previous], true);
    await finishCookieHandback(
      { inspector: restarted, flush: () => Promise.resolve() },
      file,
      undefined,
      () => undefined,
    );
    assert.deepEqual(restarted.writes, []);
    assert.equal(existsSync(file), false);
  }
});

void test('keeps the cleanup debugger live and the prepared tab inert if committing the handback fails', async (t) => {
  const file = journal(t);
  const agent = inspector([], [signedIn], true);
  const unlink = fs.unlinkSync;
  let prepared = false;
  let navigated = false;
  let refuse = true;
  t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (path === file && prepared && refuse) {
      refuse = false;
      throw new Error('Marker still present.');
    }
    unlink(path);
  });
  const commit = finishCookieHandback(
    { inspector: agent, flush: () => Promise.resolve() },
    file,
    { address, approved: approved(signedIn) },
    () => {
      prepared = true;
      return () => {
        navigated = true;
      };
    },
  );
  await assert.rejects(
    commit.then((navigate) => {
      navigate();
    }),
    /Marker still present/,
  );
  assert.equal(prepared, true);
  assert.equal(navigated, false);
  assert.deepEqual(agent.writes, [installed, expired]);
  assert.equal(existsSync(file), false);
});

void test('leaves the previous account alone when the initial cookie read fails', async (t) => {
  const file = journal(t);
  const store = {
    inspector: {
      sendCommand(method: string): Promise<unknown> {
        assert.equal(method, 'Network.getCookies');
        return Promise.reject(new Error('Read unavailable.'));
      },
    },
    flush: () => Promise.resolve(),
  };
  await assert.rejects(
    finishCookieHandback(store, file, { address, approved: approved(signedIn) }, () =>
      assert.fail('No handback was possible.'),
    ),
    /Read unavailable/,
  );
  assert.equal(existsSync(file), false);
});

void test('keeps agent access locked when the recovery marker cannot be read', async (t) => {
  const file = journal(t);
  writeFileSync(file, '[]');
  await assert.rejects(
    finishCookieHandback({ inspector: inspector([]), flush: () => Promise.resolve() }, file, undefined, () =>
      assert.fail('An unverified profile must stay locked.'),
    ),
    /could not be recovered/,
  );
  assert.ok(existsSync(file));
});

void test('a preview copies applicable unpartitioned cookies and keeps host-only cookies host-only', async () => {
  const domainCookie = { ...signedIn, domain: '.example.test', name: 'domain' };
  const source = inspector([
    signedIn,
    domainCookie,
    { ...signedIn, partitionKey: top },
    { ...signedIn, partitionKeyOpaque: true },
  ]);
  const destination = inspector([]);
  await copyPreviewCookies(source, destination, address);
  assert.deepEqual(destination.writes, [installed, { ...installed, name: 'domain', domain: '.example.test' }]);
  assert.deepEqual(source.writes, []);
});
