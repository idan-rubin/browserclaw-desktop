import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { restorable, SessionStore } from '../src/main/session-store';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-session-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test('only web pages and local files come back after a restart', () => {
  assert.equal(restorable('https://example.com/'), true);
  assert.equal(restorable('http://127.0.0.1:8080/'), true);
  assert.equal(restorable('file:///Users/me/page.html'), true);
  assert.equal(restorable(''), false);
  assert.equal(restorable('browserclaw://agents'), false);
  assert.equal(restorable('javascript:alert(1)'), false);
});

void test('starts empty and returns the windows it saved', (t) => {
  const file = join(folder(t), 'nested', 'session.json');
  const store = new SessionStore(file);
  assert.deepEqual(store.load(), []);

  const windows = [
    {
      tabs: [
        { url: 'https://a.example/', title: 'A', favicon: 'https://a.example/icon.png' },
        { url: 'https://b.example/', title: 'B' },
      ],
      active: 1,
      bounds: { x: 40, y: 60, width: 1200, height: 800 },
    },
    { tabs: [{ url: 'file:///tmp/notes.html', title: 'Notes' }], active: 0 },
  ];
  store.save(windows);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(new SessionStore(file).load(), windows);
});

void test('drops what it cannot reopen and repairs the rest', (t) => {
  const file = join(folder(t), 'session.json');
  const store = new SessionStore(file);
  store.save([
    { tabs: [{ url: 'browserclaw://agents', title: 'Agents' }], active: 0 },
    {
      tabs: [
        { url: 'javascript:alert(1)', title: 'No' },
        { url: 'https://kept.example/', title: 'Kept' },
      ],
      active: 9,
      bounds: { x: 0, y: 0, width: 0, height: 600 },
    },
  ]);
  assert.deepEqual(store.load(), [{ tabs: [{ url: 'https://kept.example/', title: 'Kept' }], active: 0 }]);

  writeFileSync(
    file,
    JSON.stringify([
      null,
      'text',
      { tabs: 'none' },
      { tabs: [{ url: 'https://a.example/', title: 'A' }], active: -3, bounds: 'wide' },
      { tabs: [{ url: 'https://b.example/', title: 'B' }], active: 'first', bounds: { x: 1, y: 2, width: 'w' } },
      { tabs: [{ url: 'https://c.example/', title: 'C' }], active: 0.9, bounds: null },
    ]),
  );
  assert.deepEqual(store.load(), [
    { tabs: [{ url: 'https://a.example/', title: 'A' }], active: 0 },
    { tabs: [{ url: 'https://b.example/', title: 'B' }], active: 0 },
    { tabs: [{ url: 'https://c.example/', title: 'C' }], active: 0 },
  ]);

  writeFileSync(file, '{"tabs":[]}');
  assert.deepEqual(store.load(), []);
  writeFileSync(file, 'not json');
  assert.deepEqual(store.load(), []);
});

void test('keeps at most twenty windows and survives an unwritable file', (t) => {
  const dir = folder(t);
  const file = join(dir, 'session.json');
  const store = new SessionStore(file);
  const many = Array.from({ length: 25 }, (_unused, index) => ({
    tabs: [{ url: `https://site${String(index)}.example/`, title: 'Site' }],
    active: 0,
  }));
  store.save(many);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as unknown[]).length, 20);

  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, '');
  const blocked = new SessionStore(join(blocker, 'session.json'));
  blocked.save(many);
  assert.deepEqual(blocked.load(), []);
});
