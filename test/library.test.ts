import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Library } from '../src/main/library';
import { MAX_ICON_BYTES } from '../src/shared/favicon';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-library-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test('starts empty and remembers visits, most recent first', (t) => {
  const library = new Library(join(folder(t), 'library.json'));
  assert.deepEqual(library.history(), []);
  assert.deepEqual(library.bookmarks(), []);

  library.visited({ url: 'https://a.example/', title: 'A' });
  library.visited({ url: 'https://b.example/', title: 'B', favicon: 'data:image/png;base64,AQID' });
  library.visited({ url: 'https://a.example/', title: 'A again' });
  assert.deepEqual(library.history(), [
    { url: 'https://a.example/', title: 'A again' },
    { url: 'https://b.example/', title: 'B', favicon: 'data:image/png;base64,AQID' },
  ]);
  assert.deepEqual(library.history(1), [{ url: 'https://a.example/', title: 'A again' }]);

  assert.equal(library.clearHistory(), true);
  assert.deepEqual(library.history(), []);
});

void test('keeps at most 500 visits', (t) => {
  const library = new Library(join(folder(t), 'library.json'));
  for (let visit = 0; visit < 502; visit++) {
    library.visited({ url: `https://example.org/${String(visit)}`, title: 'Page' });
  }
  assert.equal(library.history().length, 500);
  assert.equal(library.history()[0]?.url, 'https://example.org/501');
});

void test('reloading the latest visit writes only changed records', (t) => {
  const file = join(folder(t), 'library.json');
  const library = new Library(file);
  const page = { url: 'https://example.org/', title: 'Page' };
  library.visited(page);
  library.flush();
  utimesSync(file, 1, 1);
  library.visited({ ...page });
  assert.equal(statSync(file).mtimeMs, 1000);
  library.toggleBookmark({ ...page, title: 'Previous title' });
  library.visited(page);
  library.flush();
  assert.deepEqual(new Library(file).bookmarks(), [page]);
});

void test('bookmarks a page, renames it on a later visit and removes it', (t) => {
  const library = new Library(join(folder(t), 'library.json'));
  const changes: number[] = [];
  library.onChange(() => changes.push(library.bookmarks().length));

  assert.equal(library.toggleBookmark({ url: 'https://a.example/', title: 'Loading' }), true);
  assert.equal(library.isBookmarked('https://a.example/'), true);
  library.visited({ url: 'https://a.example/', title: 'A', favicon: 'data:image/png;base64,AQID' });
  assert.deepEqual(library.bookmarks(), [
    { url: 'https://a.example/', title: 'A', favicon: 'data:image/png;base64,AQID' },
  ]);

  assert.equal(library.toggleBookmark({ url: 'https://a.example/', title: 'A' }), false);
  assert.equal(library.isBookmarked('https://a.example/'), false);
  assert.deepEqual(changes, [1, 1, 0]);
});

void test('ignores pages it cannot record', (t) => {
  const library = new Library(join(folder(t), 'library.json'));
  library.visited({ url: '', title: 'Nowhere' });
  library.visited({ url: 'https://example.org/' + 'a'.repeat(2048), title: 'Too long' });
  assert.equal(library.toggleBookmark({ url: '', title: 'Nowhere' }), false);
  assert.deepEqual(library.history(), []);
  assert.deepEqual(library.bookmarks(), []);

  const oversized = 'data:image/png;base64,' + Buffer.alloc(MAX_ICON_BYTES + 64).toString('base64');
  library.visited({ url: 'https://a.example/', title: 'A', favicon: oversized });
  assert.deepEqual(library.history(), [{ url: 'https://a.example/', title: 'A' }]);
});

void test('keeps a full-size page icon', (t) => {
  const library = new Library(join(folder(t), 'library.json'));
  const favicon = 'data:image/x-icon;base64,' + Buffer.alloc(MAX_ICON_BYTES, 7).toString('base64');
  library.visited({ url: 'https://a.example/', title: 'A', favicon });
  assert.deepEqual(library.history(), [{ url: 'https://a.example/', title: 'A', favicon }]);
});

void test('saves to a file only its owner can read and loads it again', (t) => {
  const file = join(folder(t), 'nested', 'library.json');
  const library = new Library(file);
  library.visited({ url: 'https://a.example/', title: 'A' });
  library.toggleBookmark({ url: 'https://b.example/', title: 'B' });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  const reopened = new Library(file);
  assert.deepEqual(reopened.history(), [{ url: 'https://a.example/', title: 'A' }]);
  assert.deepEqual(reopened.bookmarks(), [{ url: 'https://b.example/', title: 'B' }]);
});

void test('drops damaged entries from a saved file', (t) => {
  const file = join(folder(t), 'library.json');
  writeFileSync(
    file,
    JSON.stringify({
      bookmarks: 'none',
      history: [null, 'https://a.example/', { url: 7 }, { url: 'https://a.example/', title: 9 }],
    }),
  );
  const library = new Library(file);
  assert.deepEqual(library.bookmarks(), []);
  assert.deepEqual(library.history(), [{ url: 'https://a.example/', title: 'https://a.example/' }]);

  writeFileSync(file, 'not json');
  assert.deepEqual(new Library(file).history(), []);
});

void test('keeps working when the file cannot be written', (t) => {
  const blocker = join(folder(t), 'blocker');
  writeFileSync(blocker, '');
  const library = new Library(join(blocker, 'library.json'));
  library.visited({ url: 'https://a.example/', title: 'A' });
  assert.deepEqual(library.history(), [{ url: 'https://a.example/', title: 'A' }]);
  assert.equal(readFileSync(blocker, 'utf8'), '');
  assert.equal(library.clearHistory(), false);
  assert.deepEqual(library.history(), []);
});

void test('browsing records keep each page and drop the URL credentials, including in legacy files', (t) => {
  const file = join(folder(t), 'library.json');
  const safe = { url: 'https://example.test/public', title: 'Public' };
  const privateVisit = { url: 'https://fixture-user:fixture-secret@example.test/private', title: 'fixture-secret' };
  const privatePage = { url: 'https://example.test/private', title: 'https://example.test/private' };
  const titleOnly = {
    url: 'https://example.test/opened',
    title: 'Opened https:/fixture-user:fixture-secret@example.test/x',
  };
  const iconOnly = {
    url: 'https://example.test/icon',
    title: 'Icon',
    favicon: 'https://fixture-user@example.test/i.png',
  };
  const history = [
    safe,
    { url: titleOnly.url, title: 'Opened https:/example.test/x' },
    { url: iconOnly.url, title: 'Icon' },
  ];
  writeFileSync(
    file,
    JSON.stringify({ bookmarks: [privateVisit, safe, privatePage], history: [safe, titleOnly, iconOnly], schema: 1 }),
  );
  const library = new Library(file);
  assert.deepEqual(library.bookmarks(), [privatePage, safe]);
  assert.deepEqual(library.history(), history);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { bookmarks: [privatePage, safe], history, schema: 1 });
  assert.equal(library.toggleBookmark(privateVisit), false);
  assert.deepEqual(library.bookmarks(), [safe]);
  library.visited({ url: 'https://fixture-user@example.test/account', title: 'fixture-user' });
  assert.deepEqual(library.history()[0], {
    url: 'https://example.test/account',
    title: 'https://example.test/account',
  });
  const live = { ...titleOnly, title: 'Report (HTTP:fixture-user:fixture-secret@example.test)' };
  const cleaned = { ...live, title: 'Report (HTTP:example.test)' };
  assert.equal(library.toggleBookmark(live), true);
  library.visited(live);
  assert.deepEqual(library.history()[0], cleaned);
  assert.deepEqual(library.bookmarks().at(-1), cleaned);
  assert.ok(!readFileSync(file, 'utf8').includes('fixture-secret'));
});

void test(
  'an unwritable legacy file still keeps URL credentials out of memory',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  (t) => {
    const dir = folder(t);
    const file = join(dir, 'library.json');
    writeFileSync(
      file,
      JSON.stringify({ bookmarks: [{ url: 'https://fixture-user@example.test/', title: 'Account' }] }),
    );
    const warn = t.mock.method(console, 'warn', () => undefined);
    chmodSync(dir, 0o500);
    try {
      assert.deepEqual(new Library(file).bookmarks(), [
        { url: 'https://example.test/', title: 'https://example.test/' },
      ]);
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      chmodSync(dir, 0o700);
    }
  },
);

void test('changing icons in a populated library defers disk writes and keeps history in visit order', (t) => {
  const file = join(folder(t), 'library.json');
  const history = Array.from({ length: 500 }, (_, i) => ({ url: 'https://example.test/' + String(i), title: 'Page' }));
  const target = history[499];
  assert.ok(target !== undefined);
  writeFileSync(file, JSON.stringify({ history, bookmarks: [target] }));
  const library = new Library(file);
  const before = readFileSync(file);
  const notify = t.mock.fn();
  library.onChange(notify);
  for (const icon of [
    'data:image/png;base64,AQID',
    'data:image/png;base64,AQID',
    undefined,
    'invalid',
    'data:image/png;base64,BAUG',
  ]) {
    library.updateFavicon(target.url, icon);
    library.updateFavicon('https://absent.example', icon);
  }
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(
    library.history().map((page) => page.url),
    history.map((page) => page.url),
  );
  library.flush();
  assert.deepEqual(new Library(file).bookmarks(), [{ ...target, favicon: 'data:image/png;base64,BAUG' }]);
  assert.deepEqual(new Library(file).history().at(-1), library.bookmarks()[0]);
  library.flush();
});

void test('a burst of visits and icon changes is saved once, after a short delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = join(folder(t), 'library.json');
  const library = new Library(file);
  const notify = t.mock.fn();
  library.onChange(notify);
  for (let visit = 0; visit < 500; visit++) {
    library.visited({ url: `https://example.org/${String(visit)}`, title: 'Page' });
  }
  assert.equal(notify.mock.callCount(), 500);
  assert.throws(() => statSync(file), { code: 'ENOENT' });
  t.mock.timers.tick(1000);
  assert.equal(new Library(file).history().length, 500);
  utimesSync(file, 1, 1);
  const latest = { url: 'https://example.org/499', title: 'Page' };
  for (let load = 0; load < 50; load++) {
    library.updateFavicon(latest.url, `data:image/png;base64,${load % 2 === 0 ? 'AQID' : 'BAUG'}`);
    library.visited({ ...latest, favicon: `data:image/png;base64,${load % 2 === 0 ? 'AQID' : 'BAUG'}` });
  }
  assert.equal(statSync(file).mtimeMs, 1000);
  t.mock.timers.tick(1000);
  assert.equal(new Library(file).history()[0]?.favicon, 'data:image/png;base64,BAUG');
  library.visited({ url: 'https://example.org/last', title: 'Last' });
  library.flush();
  assert.equal(new Library(file).history()[0]?.url, 'https://example.org/last');
  t.mock.timers.tick(1000);
});
