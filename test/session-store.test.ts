import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { restorable, SessionStore } from '../src/main/session-store';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'keela-session-'));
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
  assert.equal(restorable('keela://agents'), false);
  assert.equal(restorable('javascript:alert(1)'), false);
});

void test('starts empty and returns the windows it saved', (t) => {
  const file = join(folder(t), 'nested', 'session.json');
  const store = new SessionStore(file);
  assert.deepEqual(store.load(), []);

  const windows = [
    {
      tabs: [
        { url: 'https://a.example/', title: 'A', favicon: 'data:image/png;base64,AQID' },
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
    { tabs: [{ url: 'keela://agents', title: 'Agents' }], active: 0 },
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

void test('session writes and legacy restores keep every tab without its URL credentials', (t) => {
  const file = join(folder(t), 'session.json');
  const first = { url: 'https://example.test/public', title: 'Public' };
  const active = { url: 'https://example.test/work', title: 'Work' };
  const credentialed = { url: 'https://:fixture-secret@example.test/account', title: 'fixture-secret' };
  const credentialTitle = {
    url: 'https://example.test/admin',
    title: 'Account https://user:fixture-secret@example.test/',
  };
  assert.equal(restorable(credentialed.url), false);
  assert.equal(restorable('https://user@example.test/'), false);
  const account = { url: 'https://example.test/account', title: 'https://example.test/account' };
  const admin = { url: credentialTitle.url, title: 'Account https://example.test/' };
  const store = new SessionStore(file);
  writeFileSync(file, JSON.stringify([{ tabs: [first, credentialed, active, credentialTitle], active: 2 }]));
  const cleaned = [{ tabs: [first, account, active, admin], active: 2 }];
  assert.deepEqual(store.load(), cleaned);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), cleaned);
  store.save([{ tabs: [credentialed, first, active, credentialTitle], active: 2 }]);
  assert.deepEqual(store.load(), [{ tabs: [account, first, active, admin], active: 2 }]);
  assert.ok(!readFileSync(file, 'utf8').includes('fixture-secret'));
  writeFileSync(
    file,
    JSON.stringify([
      { tabs: [credentialed], active: 0 },
      { tabs: [credentialTitle], active: 'invalid' },
    ]),
  );
  assert.deepEqual(store.load(), [
    { tabs: [account], active: 0 },
    { tabs: [admin], active: 0 },
  ]);
  assert.ok(!readFileSync(file, 'utf8').includes('fixture-secret'));
});
