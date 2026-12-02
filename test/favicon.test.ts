import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResolvedHost } from 'electron';
import { IconRequests, pageIcon } from '../src/main/browser/favicon';
import { Library } from '../src/main/library';
import { SessionStore } from '../src/main/session-store';
import { MAX_ICON_BYTES, isStoredIcon } from '../src/shared/favicon';

const resolved = (addresses: readonly string[]): Promise<ResolvedHost> =>
  Promise.resolve({
    endpoints: addresses.map((address) => ({ address, family: isIP(address) === 6 ? 'ipv6' : 'ipv4' })),
  });
const publicHost = (): Promise<ResolvedHost> => resolved(['93.184.216.34']);

void test('loads a page icon in the source partition and keeps the image for offline display', async () => {
  const browsing = {
    resolveHost: publicHost,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(input, 'https://site.example/icon');
      assert.equal(init?.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }));
    },
  };
  const stored = await pageIcon(
    browsing,
    'https://site.example/',
    ['https://site.example/icon'],
    new AbortController().signal,
  );
  assert.equal(stored, 'data:image/png;base64,AQID');
  assert.ok(isStoredIcon(stored));
});

void test('tries each usable icon in turn and leaves plain-http, oversized and unsupported ones out', async () => {
  const signal = new AbortController().signal;
  const page = 'https://site.example/';
  const requested: string[] = [];
  const replies = new Map<string, [string, number]>([
    ['https://site.example/too-big.png', ['image/png', MAX_ICON_BYTES + 1]],
    ['https://site.example/page.html', ['text/html', 3]],
    ['https://cdn.example.net/icon.svg', ['image/svg+xml', 3]],
  ]);
  const browsing = {
    resolveHost: publicHost,
    fetch: (address: string) => {
      requested.push(address);
      if (address.endsWith('/moved.png')) return Promise.reject(new Error('Fixture redirect.'));
      const [type, size] = replies.get(address) ?? ['image/png', 0];
      const status = size === 0 ? 404 : 200;
      return Promise.resolve(new Response(new Uint8Array(size), { status, headers: { 'content-type': type } }));
    },
  };
  const icons = [
    'http://cdn.example.net/plain.png',
    'https://fixture-user@site.example/icon.png',
    'https://site.example/moved.png',
    'https://site.example/too-big.png',
    'https://site.example/page.html',
    'https://cdn.example.net/icon.svg',
  ];
  assert.equal(await pageIcon(browsing, page, icons, signal), 'data:image/svg+xml;base64,AAAA');
  assert.deepEqual(requested, [
    'https://site.example/moved.png',
    'https://site.example/too-big.png',
    'https://site.example/page.html',
    'https://cdn.example.net/icon.svg',
  ]);
  requested.length = 0;
  assert.equal(await pageIcon(browsing, page, ['https://site.example/page.html'], signal), undefined);
  assert.deepEqual(requested, ['https://site.example/page.html', 'https://site.example/favicon.ico']);
  requested.length = 0;
  const many = Array.from({ length: 6 }, (_, index) => `https://site.example/${String(index)}.png`);
  assert.equal(await pageIcon(browsing, page, many, signal), undefined);
  assert.equal(requested.length, 4);
  requested.length = 0;
  assert.equal(await pageIcon(browsing, page, many, AbortSignal.abort()), undefined);
  assert.deepEqual(requested, []);
  assert.equal(await pageIcon(browsing, page, ['data:image/png;base64,AQID'], signal), 'data:image/png;base64,AQID');
  assert.equal(await pageIcon(browsing, 'file:///tmp/page.html', many, signal), undefined);
  assert.equal(isStoredIcon('https://site.example/legacy-icon'), false);
});

void test('fetches an icon from another site only when every address of its host is public', async () => {
  const signal = new AbortController().signal;
  const page = 'https://site.example/';
  const requested: string[] = [];
  const addresses = new Map<string, string[]>([
    ['intranet.example.com', ['10.0.0.5']],
    ['router.local', ['192.168.1.1']],
    ['192.168.0.1', ['192.168.0.1']],
    ['::1', ['::1']],
    ['dual.example.com', ['93.184.216.34', 'fd00::1']],
    ['mapped.example.com', ['::ffff:127.0.0.1']],
    ['cdn.example.net', ['93.184.216.34']],
  ]);
  const browsing = {
    resolveHost: (host: string) => {
      const found = addresses.get(host);
      return found === undefined ? Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED')) : resolved(found);
    },
    fetch: (address: string) => {
      requested.push(address);
      const status = address.endsWith('/favicon.ico') ? 404 : 200;
      return Promise.resolve(new Response(new Uint8Array(3), { status, headers: { 'content-type': 'image/png' } }));
    },
  };
  const local = [
    'https://intranet.example.com/icon.png',
    'https://router.local/icon.png',
    'https://192.168.0.1/icon.png',
    'https://[::1]/icon.png',
    'https://dual.example.com/icon.png',
    'https://mapped.example.com/icon.png',
    'https://gone.example/icon.png',
  ];
  for (const icon of local) assert.equal(await pageIcon(browsing, page, [icon], signal), undefined);
  assert.deepEqual(
    requested,
    local.map(() => 'https://site.example/favicon.ico'),
  );
  assert.equal(
    await pageIcon(browsing, page, ['https://cdn.example.net/icon.png'], signal),
    'data:image/png;base64,AAAA',
  );
});

void test('legacy bookmarks and inactive restored tabs keep their titles and discard remote icons', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keela-legacy-icon-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const active = { url: 'https://first.example/', title: 'First' };
  const inactive = { url: 'https://second.example/', title: 'Second' };
  const legacy = { ...inactive, favicon: 'https://icons.example/second.png' };
  const library = join(dir, 'library.json');
  const session = join(dir, 'session.json');
  writeFileSync(library, JSON.stringify({ bookmarks: [legacy], history: [] }));
  writeFileSync(session, JSON.stringify([{ tabs: [active, legacy], active: 0 }]));
  assert.deepEqual(new Library(library).bookmarks(), [inactive]);
  assert.deepEqual(new SessionStore(session).load(), [{ tabs: [active, inactive], active: 0 }]);
});

function iconFetches() {
  const started: { icons: string[]; signal: AbortSignal; finish(error?: Error): void }[] = [];
  const requests = new IconRequests(
    (icons, signal) =>
      new Promise<void>((resolve, reject) => {
        started.push({
          icons,
          signal,
          finish: (error) => {
            if (error === undefined) resolve();
            else reject(error);
          },
        });
      }),
  );
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return { requests, started, settled };
}

void test('fetches a changed page icon after the request in progress, newest only', async () => {
  const { requests, started, settled } = iconFetches();
  requests.announce([]);
  assert.equal(started.length, 0);
  requests.announce(['https://site.example/first.png']);
  requests.announce(['https://site.example/second.png']);
  requests.announce(['https://site.example/third.png']);
  assert.deepEqual(
    started.map((request) => request.icons),
    [['https://site.example/first.png']],
    'One request runs at a time.',
  );
  started[0]?.finish();
  await settled();
  assert.deepEqual(started[1]?.icons, ['https://site.example/third.png']);
  started[1].finish();
  await settled();
  assert.equal(started.length, 2, 'Nothing is fetched again without a new announcement.');
  requests.announce(['https://site.example/fourth.png']);
  assert.equal(started.length, 3, 'A later change is fetched once the earlier requests have ended.');
});

void test('fetches a page icon again after a failed request', async () => {
  const { requests, started, settled } = iconFetches();
  requests.announce(['https://site.example/icon.png']);
  started[0]?.finish(new Error('Fixture network error.'));
  await settled();
  requests.announce(['https://site.example/icon.png']);
  assert.equal(started.length, 2);
});

void test('drops icon work for a page that navigated away', async () => {
  const { requests, started, settled } = iconFetches();
  requests.announce(['https://site.example/old.png']);
  requests.announce(['https://site.example/old-later.png']);
  requests.cancel();
  assert.equal(started[0]?.signal.aborted, true);
  requests.announce(['https://next.example/icon.png']);
  assert.equal(started.length, 2, 'The next page does not wait for the abandoned request.');
  started[0].finish();
  await settled();
  assert.equal(started.length, 2, 'The abandoned request cannot start the icon that was waiting behind it.');
  assert.equal(started[1]?.signal.aborted, false);
  requests.cancel();
  requests.cancel();
});
