import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { permissionOrigin, Permissions, question, requested } from '../src/main/permissions';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-permissions-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test('works out which devices a page is asking for', () => {
  assert.deepEqual(requested('notifications'), ['notifications']);
  assert.deepEqual(requested('media', ['video']), ['camera']);
  assert.deepEqual(requested('media', ['audio']), ['microphone']);
  assert.deepEqual(requested('media', ['video', 'audio']), ['camera', 'microphone']);
  assert.equal(requested('media'), undefined);
  assert.equal(requested('media', ['unknown']), undefined);
  assert.deepEqual(requested('geolocation'), ['location']);
  assert.equal(requested('midi'), undefined);
});

void test('asks in plain words', () => {
  assert.equal(question('meet.example', ['camera']), 'Allow meet.example to use your camera?');
  assert.equal(
    question('meet.example', ['camera', 'microphone']),
    'Allow meet.example to use your camera and use your microphone?',
  );
  assert.equal(question('news.example', ['notifications']), 'Allow news.example to send you notifications?');
  assert.equal(question('maps.example', ['location']), 'Allow maps.example to know your location?');
});

void test('has no answer until the person gives one, then keeps it per site', (t) => {
  const permissions = new Permissions(join(folder(t), 'permissions.json'));
  assert.equal(permissions.answer('https://meet.example', ['camera']), undefined);

  permissions.remember('https://meet.example', ['camera', 'microphone'], true);
  assert.equal(permissions.answer('https://meet.example', ['camera']), true);
  assert.equal(permissions.answer('https://meet.example', ['camera', 'microphone']), true);
  assert.equal(permissions.answer('https://meet.example', ['camera', 'notifications']), undefined);
  assert.equal(permissions.answer('https://other.example', ['camera']), undefined);

  permissions.remember('https://meet.example', ['notifications'], false);
  assert.equal(permissions.answer('https://meet.example', ['notifications']), false);
  assert.equal(permissions.answer('https://meet.example', ['camera', 'notifications']), false);
});

void test('saves answers to a file only its owner can read and loads them again', (t) => {
  const file = join(folder(t), 'nested', 'permissions.json');
  new Permissions(file).remember('https://meet.example', ['camera'], true);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { 'https://meet.example': { camera: true } });
  assert.equal(new Permissions(file).answer('https://meet.example', ['camera']), true);
});

void test('ignores damaged entries in a saved file', (t) => {
  const file = join(folder(t), 'permissions.json');
  writeFileSync(
    file,
    JSON.stringify({ 'https://a.example': { camera: 'yes', usb: true, microphone: false }, 'https://b.example': null }),
  );
  const permissions = new Permissions(file);
  assert.equal(permissions.answer('https://a.example', ['camera']), undefined);
  assert.equal(permissions.answer('https://a.example', ['microphone']), false);
  assert.equal(permissions.answer('https://b.example', ['camera']), undefined);

  writeFileSync(file, '[1]');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
  writeFileSync(file, '"text"');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
  writeFileSync(file, 'not json');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
});

void test('forgets the oldest sites past a thousand and survives an unwritable file', (t) => {
  const blocker = join(folder(t), 'blocker');
  writeFileSync(blocker, '');
  const permissions = new Permissions(join(blocker, 'permissions.json'));
  for (let site = 0; site < 1001; site++) {
    permissions.remember(`https://site${String(site)}.example`, ['notifications'], true);
  }
  assert.equal(permissions.answer('https://site0.example', ['notifications']), undefined);
  assert.equal(permissions.answer('https://site1000.example', ['notifications']), true);
});

void test('ties permissions to web origins and rejects unpromptable origins', () => {
  assert.equal(permissionOrigin('https://meet.example/room'), 'https://meet.example');
  assert.equal(permissionOrigin('http://localhost:8000/'), 'http://localhost:8000');
  for (const origin of [
    'null',
    '',
    'file:///tmp/document.html',
    'data:text/plain,hello',
    'chrome-extension://test/popup.html',
  ]) {
    assert.equal(permissionOrigin(origin), undefined);
  }
});
