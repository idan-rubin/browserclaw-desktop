import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Library } from '../src/main/library';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'keela-library-'));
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

  library.visited({ url: 'https://a.example/', title: 'A', favicon: 'data:image/png;base64,' + 'a'.repeat(2048) });
  assert.deepEqual(library.history(), [{ url: 'https://a.example/', title: 'A' }]);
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
