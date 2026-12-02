import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replaceSignInCookies, signInCookies } from '../src/main/browser/sign-in-cookies';

type Approved = Awaited<ReturnType<typeof signInCookies>>;
type Cookie = Approved['cookies'][number];
type Write = Record<string, unknown>;

const address = 'https://account.example.test/app/inbox';
const host = 'account.example.test';
const top = { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false };
const other = { topLevelSite: 'https://other.test', hasCrossSiteAncestor: false };
const approved = (...cookies: Cookie[]): Approved => ({ cookies, topLevelSite: top.topLevelSite });
const signedIn: Cookie = {
  name: 'session',
  value: 'selected',
  domain: host,
  path: '/app',
  secure: true,
  httpOnly: true,
  sameSite: 'Strict',
  session: true,
  expires: -1,
  priority: 'Medium',
  sourceScheme: 'Secure',
  sourcePort: 443,
};

// The staging debugger is attached to a blank document. Supplying a URL to Network.getCookies
// selects its unpartitioned cookies but does not change the debugger's top-level partition key.
function inspector(
  before: Cookie[],
  after = before,
  blank = false,
  frame = { url: address, domainAndRegistry: 'example.test' },
) {
  const writes: Write[] = [];
  return {
    writes,
    sendCommand(method: string, options?: { urls?: string[]; cookies?: Write[] }): Promise<unknown> {
      const cookies = writes.length === 0 ? before : after;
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
      writes.push(...options.cookies);
      return Promise.resolve({});
    },
  };
}

void test('expires the stale parent-domain and matching partition cookies and installs the selected cookie host-only', async () => {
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
  await replaceSignInCookies(agent, address, approved({ ...signedIn, domain: '.example.test' }));
  const removed = agent.writes.filter((entry) => entry.value === '');
  assert.equal(removed.length, 2);
  assert.ok(
    removed.every((entry) => entry.name === signedIn.name && entry.path === signedIn.path && entry.expires === 1),
  );
  assert.ok(removed.some((entry) => entry.domain === '.example.test' && entry.partitionKey === undefined));
  assert.deepEqual(removed.find((entry) => entry.domain === host)?.partitionKey, top);
  const installed = agent.writes.filter((entry) => entry.value !== '');
  assert.equal(installed.length, 1);
  const [copy] = installed;
  assert.ok(copy);
  assert.equal(copy.name, signedIn.name);
  assert.equal(copy.value, signedIn.value);
  assert.equal(copy.path, signedIn.path);
  assert.equal(copy.domain, host);
  assert.equal(copy.url, undefined);
  assert.equal(copy.partitionKey, undefined);
});

void test('copies a non-Secure cookie from HTTPS without upgrading it or changing its source port', async () => {
  const preference = { ...signedIn, name: 'theme', value: 'green', secure: false, httpOnly: false, sourcePort: 8443 };
  const agent = inspector([], [preference], true);
  await replaceSignInCookies(agent, address, approved(preference));
  const [copy] = agent.writes;
  assert.ok(copy);
  assert.equal(copy.domain, host);
  assert.equal(copy.url, undefined);
  assert.equal(copy.secure, false);
  assert.equal(copy.sourcePort, 8443);
});

void test('handing back a signed-out page clears its previous session and preserves unrelated partitions', async () => {
  const retained = { ...signedIn, partitionKey: other };
  const agent = inspector([signedIn, retained], [retained], true);
  await replaceSignInCookies(agent, address, approved());
  assert.equal(agent.writes.length, 1);
  const [removal] = agent.writes;
  assert.ok(removal);
  assert.equal(removal.name, signedIn.name);
  assert.equal(removal.domain, host);
  assert.equal(removal.path, signedIn.path);
  assert.equal(removal.value, '');
  assert.equal(removal.expires, 1);
  assert.equal(removal.partitionKey, undefined);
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

void test('uses the exact site reported by Chromium for a tenant on a private public suffix', async () => {
  const frame = { url: 'https://work.tenant.github.io/app/inbox', domainAndRegistry: 'tenant.github.io' };
  const tenant = { topLevelSite: 'https://tenant.github.io', hasCrossSiteAncestor: false };
  const suffix = { topLevelSite: 'https://github.io', hasCrossSiteAncestor: false };
  const tenantCookie = { ...signedIn, domain: 'work.tenant.github.io', partitionKey: tenant };
  const distinct = { ...tenantCookie, partitionKey: suffix };
  const selection = await signInCookies(inspector([], [], false, frame), frame.url);
  assert.deepEqual(selection, { cookies: [], topLevelSite: tenant.topLevelSite });
  const agent = inspector([tenantCookie, distinct], [distinct], true, frame);
  await replaceSignInCookies(agent, frame.url, selection);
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

void test('rejects handback when Chromium acknowledges the write but its final cookies differ', async () => {
  for (const actual of [
    [],
    [{ ...signedIn, value: 'previous' }],
    [{ ...signedIn, domain: '.example.test' }],
    [{ ...signedIn, httpOnly: false }],
    [signedIn, { ...signedIn, partitionKey: top }],
  ]) {
    const agent = inspector([], actual, true);
    await assert.rejects(replaceSignInCookies(agent, address, approved(signedIn)), /could not match/i);
    assert.equal(agent.writes.length, 1);
  }
});

void test('rejects a missing approved identity and an extended persistent session lifetime', async () => {
  const persistent = { ...signedIn, session: false, expires: 1_880_000_000 };
  const extended = { ...persistent, expires: persistent.expires + 86_400 };
  await assert.rejects(
    replaceSignInCookies(inspector([], [extended], true), address, approved(persistent)),
    /could not match/i,
  );
  const second = { ...signedIn, name: 'language', value: 'en' };
  await assert.rejects(
    replaceSignInCookies(inspector([], [signedIn, signedIn], true), address, approved(signedIn, second)),
    /could not match/i,
  );
});
