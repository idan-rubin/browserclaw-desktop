import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pageIcon } from '../src/main/browser/favicon';
import { Library } from '../src/main/library';
import { SessionStore } from '../src/main/session-store';
import { MAX_ICON_BYTES, isStoredIcon } from '../src/shared/favicon';

void test('loads a page icon in the source partition and keeps the image for offline display', async () => {
  const browsing = {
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

void test('leaves external, oversized and unsupported icons out of browser UI', async () => {
  const signal = new AbortController().signal;
  const page = 'https://site.example/';
  const offline = {
    fetch: () => {
      throw new Error('Unexpected request');
    },
  };
  assert.equal(await pageIcon(offline, page, ['https://elsewhere.example/icon'], signal), undefined);
  assert.equal(await pageIcon(offline, page, ['data:image/png;base64,AQID'], signal), 'data:image/png;base64,AQID');
  for (const [mime, size] of [
    ['text/html', 3],
    ['image/png', MAX_ICON_BYTES + 1],
  ] as const) {
    const browsing = {
      fetch: () => Promise.resolve(new Response(new Uint8Array(size), { headers: { 'content-type': mime } })),
    };
    assert.equal(await pageIcon(browsing, page, [page + 'icon'], signal), undefined);
  }
  assert.equal(isStoredIcon('https://site.example/legacy-icon'), false);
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
