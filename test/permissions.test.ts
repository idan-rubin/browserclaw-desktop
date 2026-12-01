import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { permissionOrigin, Permissions, question, requested } from '../src/main/permissions';

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'keela-permissions-'));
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
    JSON.stringify({
      'https://a.example': { camera: 'yes', usb: true, microphone: false },
      'https://b.example': null,
      'https://c.example': {},
      'file:': { camera: true },
    }),
  );
  const permissions = new Permissions(file);
  assert.equal(permissions.answer('https://a.example', ['camera']), undefined);
  assert.equal(permissions.answer('https://a.example', ['microphone']), false);
  assert.equal(permissions.answer('https://b.example', ['camera']), undefined);
  assert.deepEqual(permissions.origins(), ['https://a.example']);

  writeFileSync(file, '[1]');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
  writeFileSync(file, '"text"');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
  writeFileSync(file, 'not json');
  assert.equal(new Permissions(file).answer('https://a.example', ['microphone']), undefined);
});

void test('forgets the oldest sites past a thousand', (t) => {
  const file = join(folder(t), 'permissions.json');
  const saved = Array.from({ length: 1000 }, (_entry, i) => [
    `https://site${String(i)}.example`,
    { notifications: true },
  ]);
  writeFileSync(file, JSON.stringify(Object.fromEntries(saved)));
  const permissions = new Permissions(file);
  permissions.remember('https://site1000.example', ['notifications'], true);
  assert.equal(permissions.answer('https://site0.example', ['notifications']), undefined);
  assert.equal(permissions.answer('https://site1000.example', ['notifications']), true);
});

void test('resets saved decisions for the selected origin and profile across restarts', (t) => {
  const dir = folder(t);
  const file = join(dir, 'personal');
  const personal = new Permissions(file);
  const agent = new Permissions(join(dir, 'agent'));
  const site = 'https://meet.example';
  let changes = 0;
  personal.onChange = () => {
    changes++;
  };
  personal.remember(site, ['camera'], true);
  personal.remember(site, ['notifications'], false);
  personal.remember('https://maps.example', ['location'], true);
  agent.remember(site, ['microphone'], true);
  assert.deepEqual(personal.origins(), ['https://maps.example', site]);
  personal.reset(site);
  assert.equal(changes, 4);
  assert.deepEqual(personal.origins(), ['https://maps.example']);
  const restart = new Permissions(file);
  assert.equal(restart.answer(site, ['camera']), undefined);
  assert.equal(restart.answer(site, ['notifications']), undefined);
  assert.equal(restart.answer('https://maps.example', ['location']), true);
  assert.equal(agent.answer(site, ['microphone']), true);
});

void test('reports failed writes and keeps the last saved decisions', (t) => {
  const dir = join(folder(t), 'profile');
  const file = join(dir, 'permissions');
  const site = 'https://meet.example';
  const permissions = new Permissions(file);
  permissions.remember(site, ['camera'], true);
  renameSync(dir, dir + '-backup');
  writeFileSync(dir, '');
  assert.throws(() => {
    permissions.reset(site);
  });
  assert.throws(() => {
    permissions.remember(site, ['microphone'], true);
  });
  assert.deepEqual(permissions.origins(), [site]);
  assert.equal(permissions.answer(site, ['camera']), true);
  assert.equal(permissions.answer(site, ['microphone']), undefined);
  rmSync(dir);
  renameSync(dir + '-backup', dir);
  permissions.reset(site);
  assert.deepEqual(new Permissions(file).origins(), []);
});

function waiting(): { result: Promise<boolean>; reply: (answer: boolean) => void } {
  let reply!: (answer: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    reply = resolve;
  });
  return { result, reply };
}
const allow = (): Promise<boolean> => Promise.resolve(true);
const deny = (): Promise<boolean> => Promise.resolve(false);
const unexpected = (): Promise<boolean> => assert.fail('Unexpected prompt');

void test('asks once for parallel requests and respects saved denials and OS decisions', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  const grant = waiting();
  const first = permissions.request(site, ['camera'], () => grant.result, allow);
  const same = permissions.request(site, ['camera'], unexpected, unexpected);
  const secondDevice = permissions.request(site, ['microphone'], deny, unexpected);
  assert.equal(first, same);
  assert.equal(await secondDevice, false);
  grant.reply(true);
  assert.equal(await first, true);
  assert.equal(await permissions.request(site, ['camera'], unexpected, deny), false);
  assert.equal(await permissions.request(site, ['microphone'], unexpected, unexpected), false);
});

void test('reset invalidates outstanding site prompts and OS checks while fresh requests can proceed', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  permissions.remember(site, ['camera'], true);
  const prompt = waiting();
  const osCheck = waiting();
  const camera = permissions.request(site, ['camera'], unexpected, () => osCheck.result);
  const notifications = permissions.request(site, ['notifications'], () => prompt.result, allow);
  const otherPrompt = waiting();
  const other = permissions.request('https://other.example', ['location'], () => otherPrompt.result, allow);
  permissions.reset(site);
  const fresh = waiting();
  const microphone = permissions.request(site, ['microphone'], () => fresh.result, allow);
  prompt.reply(true);
  osCheck.reply(true);
  otherPrompt.reply(true);
  assert.equal(await camera, false);
  assert.equal(await notifications, false);
  assert.equal(await other, true);
  assert.equal(permissions.answer(site, ['notifications']), undefined);
  assert.equal(permissions.request(site, ['microphone'], unexpected, unexpected), microphone);
  fresh.reply(true);
  assert.equal(await microphone, true);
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
