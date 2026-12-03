import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { permissionOrigin, permissionSite, Permissions, question, requested } from '../src/main/permissions';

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
  assert.deepEqual(requested('pointerLock'), ['pointer']);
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
  assert.equal(question('game.example', ['pointer']), 'Allow game.example to lock and hide your pointer?');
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
  const saved = { 'https://meet.example': { camera: true } };
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);
  writeFileSync(file, JSON.stringify({ sites: saved }));
  assert.equal(new Permissions(file).answer('https://meet.example', ['camera']), true);
});

void test('preserves saved decisions and asks once for a new embedded origin', async (t) => {
  const file = join(folder(t), 'permissions.json');
  const top = 'https://top.example';
  const frame = 'https://frame.example';
  writeFileSync(
    file,
    JSON.stringify({
      [top]: { camera: true, microphone: true, location: true, notifications: true },
      [frame]: { camera: false },
    }),
  );
  const permissions = new Permissions(file);
  const embedded = permissionSite(top, frame, ['microphone']);
  const elsewhere = permissionSite('https://other.example', frame, ['microphone']);
  assert.ok(embedded !== undefined && elsewhere !== undefined);
  const checkSaved = async (profile: Permissions): Promise<void> => {
    assert.equal(await profile.request(top, ['camera', 'microphone', 'location'], unexpected, allow), true);
    assert.equal(await profile.request(embedded, ['camera'], unexpected, unexpected), false);
    assert.equal(profile.answer(top, ['notifications']), true);
    assert.equal(profile.answer(elsewhere, ['microphone']), undefined);
  };
  await checkSaved(permissions);
  assert.equal(permissions.answer(embedded, ['microphone']), undefined);
  assert.equal(await permissions.request(embedded, ['microphone'], allow, allow), true);

  const restart = new Permissions(file);
  await checkSaved(restart);
  assert.equal(await restart.request(embedded, ['microphone'], unexpected, allow), true);
  restart.reset(frame);
  assert.equal(new Permissions(file).answer(embedded, ['microphone']), undefined);
  assert.equal(restart.answer(top, ['camera']), true);
});

void test('a combined media request asks only for the device that still needs consent', async (t) => {
  const file = join(folder(t), 'permissions.json');
  const site = 'https://meet.example';
  writeFileSync(file, JSON.stringify({ [site]: { camera: true } }));
  const permissions = new Permissions(file);
  const result = await permissions.request(
    site,
    ['camera', 'microphone'],
    (missing) => {
      assert.deepEqual(missing, ['microphone']);
      return deny();
    },
    unexpected,
  );
  assert.equal(result, false);
  const restart = new Permissions(file);
  assert.equal(await restart.request(site, ['camera'], unexpected, allow), true);
  assert.equal(restart.answer(site, ['microphone']), false);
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

void test('resets saved decisions for the selected origin across restarts', (t) => {
  const file = join(folder(t), 'personal');
  const personal = new Permissions(file);
  const site = 'https://meet.example';
  let changes = 0;
  personal.onChange = () => {
    changes++;
  };
  personal.remember(site, ['camera'], true);
  personal.remember(site, ['notifications'], false);
  personal.remember('https://maps.example', ['location'], true);
  assert.deepEqual(personal.origins(), ['https://maps.example', site]);
  personal.reset(site);
  assert.equal(changes, 4);
  assert.deepEqual(personal.origins(), ['https://maps.example']);
  const restart = new Permissions(file);
  assert.equal(restart.answer(site, ['camera']), undefined);
  assert.equal(restart.answer(site, ['notifications']), undefined);
  assert.equal(restart.answer('https://maps.example', ['location']), true);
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
  assert.deepEqual(permissions.origins(), [site]);
  assert.equal(permissions.answer(site, ['camera']), true);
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
  const same = permissions.request(site, ['camera'], unexpected, allow);
  const secondDevice = permissions.request(site, ['microphone'], deny, unexpected);
  assert.equal(await secondDevice, false);
  grant.reply(true);
  assert.equal(await first, true);
  assert.equal(await same, true);
  assert.equal(await permissions.request(site, ['camera'], unexpected, deny), false);
  assert.equal(await permissions.request(site, ['microphone'], unexpected, unexpected), false);
});

void test('overlapping requests share the missing microphone prompt and check their own OS permissions', async (t) => {
  const site = 'https://meet.example';
  const microphone = ['microphone'] as const;
  const combined = ['camera', 'microphone'] as const;
  for (const [first, second] of [
    [microphone, combined],
    [combined, microphone],
  ] as const) {
    for (const allowed of [false, true]) {
      const file = join(folder(t), 'permissions');
      const permissions = new Permissions(file);
      permissions.remember(site, ['camera'], true);
      const prompt = waiting();
      const firstRequest = permissions.request(
        site,
        first,
        (missing) => {
          assert.deepEqual(missing, microphone);
          return prompt.result;
        },
        first === combined ? deny : allow,
      );
      const secondRequest = permissions.request(site, second, unexpected, second === combined ? deny : allow);
      prompt.reply(allowed);
      assert.equal(await firstRequest, first === microphone && allowed);
      assert.equal(await secondRequest, second === microphone && allowed);
      assert.equal(new Permissions(file).answer(site, microphone), allowed);
    }
  }
});

void test('a combined request waits for an overlapping decision and asks only for the remaining device', async (t) => {
  const permissions = new Permissions(join(folder(t), 'permissions'));
  const site = 'https://meet.example';
  const prompt = waiting();
  const microphone = permissions.request(site, ['microphone'], () => prompt.result, allow);
  const combined = permissions.request(
    site,
    ['camera', 'microphone'],
    (missing) => {
      assert.deepEqual(missing, ['camera']);
      return allow();
    },
    allow,
  );
  prompt.reply(true);
  assert.deepEqual(await Promise.all([microphone, combined]), [true, true]);
});

void test('closing a waiting request skips its OS check and lets the other request finish', async (t) => {
  const permissions = new Permissions(join(folder(t), 'permissions'));
  const site = 'https://meet.example';
  permissions.remember(site, ['camera'], true);
  const prompt = waiting();
  const microphone = permissions.request(site, ['microphone'], () => prompt.result, allow);
  const tab = new AbortController();
  const combined = permissions.request(site, ['camera', 'microphone'], unexpected, unexpected, tab.signal);
  tab.abort();
  prompt.reply(true);
  assert.deepEqual(await Promise.all([microphone, combined]), [true, false]);
});

void test('honors a denial for one device while a combined request awaits the OS', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  permissions.remember(site, ['camera', 'microphone'], true);
  const osCheck = waiting();
  const combined = permissions.request(site, ['camera', 'microphone'], unexpected, () => osCheck.result);
  permissions.remember(site, ['microphone'], false);
  osCheck.reply(true);
  assert.equal(await combined, false);
  assert.equal(await permissions.request(site, ['camera'], unexpected, allow), true);
});

void test('reset invalidates outstanding site prompts and OS checks while fresh requests can proceed', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  permissions.remember(site, ['camera'], true);
  const prompt = waiting();
  const osCheck = waiting();
  const camera = permissions.request(site, ['camera'], unexpected, () => osCheck.result);
  const notifications = permissions.request(site, ['notifications'], () => prompt.result, allow);
  const waitingNotifications = permissions.request(site, ['notifications'], unexpected, unexpected);
  permissions.reset(site);
  const fresh = waiting();
  const microphone = permissions.request(site, ['microphone'], () => fresh.result, allow);
  prompt.reply(true);
  osCheck.reply(true);
  assert.equal(await camera, false);
  assert.equal(await notifications, false);
  assert.equal(await waitingNotifications, false);
  assert.equal(permissions.answer(site, ['notifications']), undefined);
  const again = permissions.request(site, ['microphone'], unexpected, allow);
  fresh.reply(true);
  assert.equal(await microphone, true);
  assert.equal(await again, true);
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

void test('a prompt closed without an answer denies this request and asks again next time', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  const unanswered = (): Promise<boolean | undefined> => Promise.resolve(undefined);
  assert.equal(await permissions.request(site, ['camera'], unanswered, unexpected), false);
  assert.equal(permissions.answer(site, ['camera']), undefined);
  assert.deepEqual(permissions.origins(), []);
  assert.equal(await permissions.request(site, ['camera'], allow, allow), true);
});

void test('a request waiting on a prompt that closes unanswered asks for itself', async (t) => {
  const site = 'https://meet.example';
  const permissions = new Permissions(join(folder(t), 'permissions'));
  let close: (answer: boolean | undefined) => void = () => undefined;
  const closing = (): Promise<boolean | undefined> =>
    new Promise((resolve) => {
      close = resolve;
    });
  const first = permissions.request(site, ['camera'], closing, unexpected);
  const second = permissions.request(site, ['camera'], allow, allow);
  close(undefined);
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.equal(permissions.answer(site, ['camera']), true);
});

void test('identifies both origins for embedded requests and limits notifications to the same origin', () => {
  const top = 'https://top.example';
  const frame = 'https://frame.example';
  assert.equal(permissionSite(top, frame, ['camera']), frame + ' on ' + top);
  assert.equal(permissionSite(top, frame, ['notifications']), undefined);
  assert.equal(permissionSite(top, top, ['notifications']), top);
  assert.equal(permissionSite(top, 'null', ['location']), undefined);
  assert.equal(permissionSite('null', frame, ['location']), undefined);
});
