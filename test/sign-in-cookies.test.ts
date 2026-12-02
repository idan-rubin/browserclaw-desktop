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
  assert.deepEqual(agent.writes, [
    { ...expired, domain: '.example.test' },
    { ...expired, partitionKey: top },
    installed,
  ]);
});

void test('handing back a signed-out page clears its previous session and preserves unrelated partitions', async () => {
  const retained = { ...signedIn, partitionKey: other };
  const agent = inspector([signedIn, retained], [retained], true);
  await replaceSignInCookies(agent, address, approved());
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

void test('rejects handback and expires what was installed when the final cookies differ', async () => {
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
    await assert.rejects(replaceSignInCookies(agent, address, approved(...selected)), /could not match/i);
    assert.deepEqual(
      agent.writes.slice(selected.length).map(({ name, value, expires }) => ({ name, value, expires })),
      actual.map(({ name }) => ({ name, value: '', expires: 1 })),
    );
  }
});
