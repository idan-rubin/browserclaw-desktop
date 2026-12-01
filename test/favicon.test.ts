import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageIcon } from '../src/main/browser/favicon';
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
