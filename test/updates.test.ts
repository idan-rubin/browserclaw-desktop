import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { feedUrl, startUpdates } from '../src/main/updates';
import type { Updater, UpdateOptions } from '../src/main/updates';

class FakeUpdater extends EventEmitter implements Updater {
  feed = '';
  checks = 0;
  installs = 0;

  setFeedURL(options: { url: string }): void {
    this.feed = options.url;
  }

  checkForUpdates(): void {
    this.checks++;
  }

  quitAndInstall(): void {
    this.installs++;
  }
}

function options(overrides: Partial<UpdateOptions> = {}) {
  const shutdown = new AbortController();
  const state = {
    platform: 'darwin',
    arch: 'arm64',
    version: '0.0.1',
    shutdown: shutdown.signal,
    quit: () => {
      shutdown.abort();
    },
    asked: 0,
    frozen: 0,
    failureQuits: 0,
    restart: () => {
      state.asked++;
      return Promise.resolve(true);
    },
    beforeRestart: () => {
      state.frozen++;
    },
    quitAfterInstallFailure: () => {
      state.failureQuits++;
    },
    ...overrides,
  };
  return state;
}

void test('asks update.electronjs.org about this platform and version', () => {
  assert.equal(
    feedUrl('darwin', 'arm64', '0.0.1'),
    'https://update.electronjs.org/idan-rubin/browserclaw-desktop/darwin-arm64/0.0.1',
  );
});

void test('checks at launch, waits for a result before checking again, and stops on request', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updater = new FakeUpdater();
  const interval = 4 * 60 * 60 * 1000;
  const settings = options();
  startUpdates(updater, settings);
  assert.equal(updater.feed, 'https://update.electronjs.org/idan-rubin/browserclaw-desktop/darwin-arm64/0.0.1');
  t.mock.timers.tick(interval * 2);
  assert.equal(updater.checks, 1);
  updater.emit('update-not-available');
  t.mock.timers.tick(interval - 1);
  assert.equal(updater.checks, 1);
  t.mock.timers.tick(1);
  assert.equal(updater.checks, 2);
  settings.quit();
  updater.emit('update-not-available');
  updater.emit('update-downloaded');
  t.mock.timers.tick(interval);
  assert.equal(updater.checks, 2);
  assert.equal(settings.asked, 0);
  assert.equal(updater.installs, 0);
});

void test('saves the session and installs when the person restarts', async () => {
  const updater = new FakeUpdater();
  const settings = options();
  startUpdates(updater, settings);
  updater.emit('update-downloaded');
  updater.emit('update-downloaded');
  await Promise.resolve();
  settings.quit();
  updater.emit('error', new Error('late relaunch error'));
  assert.equal(settings.asked, 1);
  assert.equal(settings.frozen, 1);
  assert.equal(updater.installs, 1);
  assert.equal(settings.failureQuits, 0);
});

void test('quits once after a failed install with the session saved', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const failure = new Error('could not prepare the relaunch');
  for (const mode of ['event', 'throw']) {
    const updater = new FakeUpdater();
    const settings = options();
    const install = t.mock.method(updater, 'quitAndInstall', () => {
      assert.equal(settings.frozen, 1);
      if (mode === 'throw') throw failure;
    });
    startUpdates(updater, settings);
    updater.emit('update-downloaded');
    await Promise.resolve();
    if (mode === 'event') {
      assert.equal(settings.failureQuits, 0);
      updater.emit('error', failure);
    }
    updater.emit('error', failure);
    updater.emit('update-downloaded');
    assert.equal(settings.failureQuits, 1);
    assert.equal(settings.asked, 1);
    assert.equal(install.mock.callCount(), 1);
  }
  assert.equal(logged.mock.callCount(), 2);
});

void test('stops polling while the prompt is open and after the person picks Later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updater = new FakeUpdater();
  let decide!: (now: boolean) => void;
  const decision = new Promise<boolean>((resolve) => {
    decide = resolve;
  });
  const settings = options({ interval: 20, restart: () => decision });
  startUpdates(updater, settings);
  updater.emit('update-downloaded');
  t.mock.timers.tick(60);
  assert.equal(updater.checks, 1);
  decide(false);
  await decision;
  updater.emit('update-not-available');
  t.mock.timers.tick(60);
  settings.quit();
  assert.equal(updater.checks, 1);
  assert.equal(settings.frozen, 0);
  assert.equal(updater.installs, 0);
});

void test('handles errors during feed setup without checking an unusable feed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged = t.mock.method(console, 'error', () => undefined);
  const error = new Error('invalid feed');
  for (const failure of ['event', 'throw']) {
    const updater = new FakeUpdater();
    t.mock.method(updater, 'setFeedURL', () => {
      if (failure === 'throw') throw error;
      assert.equal(updater.listenerCount('error'), 1);
      updater.emit('error', error);
    });
    const settings = options({ interval: 20 });
    startUpdates(updater, settings);
    t.mock.timers.tick(20);
    assert.equal(updater.checks, 0);
    settings.quit();
  }
  assert.equal(logged.mock.callCount(), 2);
  for (const call of logged.mock.calls)
    assert.deepEqual(call.arguments, ['browserclaw desktop could not check for updates.', error]);
});

void test('retries failed checks on the next scheduled interval', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged = t.mock.method(console, 'error', () => undefined);
  const updater = new FakeUpdater();
  const check = t.mock.method(updater, 'checkForUpdates');
  check.mock.mockImplementationOnce(() => {
    throw new Error('offline');
  });
  const settings = options({ interval: 20 });
  startUpdates(updater, settings);
  t.mock.timers.tick(20);
  assert.equal(check.mock.callCount(), 2);
  updater.emit('error', new Error('connection lost'));
  t.mock.timers.tick(20);
  assert.equal(check.mock.callCount(), 3);
  assert.equal(logged.mock.callCount(), 2);
  settings.quit();
});

void test('keeps a downloaded update staged if the restart prompt fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged = t.mock.method(console, 'error', () => undefined);
  const updater = new FakeUpdater();
  const failure = new Error('dialog unavailable');
  const settings = options({ interval: 20, restart: () => Promise.reject(failure) });
  startUpdates(updater, settings);
  updater.emit('update-downloaded');
  await Promise.resolve();
  t.mock.timers.tick(60);
  assert.equal(updater.checks, 1);
  assert.equal(settings.frozen, 0);
  assert.equal(updater.installs, 0);
  assert.equal(settings.failureQuits, 0);
  assert.deepEqual(logged.mock.calls[0]?.arguments, [
    'browserclaw desktop could not restart to install the update.',
    failure,
  ]);
  settings.quit();
});

void test('keeps the app open if saving the session fails before install', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const updater = new FakeUpdater();
  const settings = options({
    beforeRestart: () => {
      throw new Error('could not save the session');
    },
  });
  startUpdates(updater, settings);
  updater.emit('update-downloaded');
  await Promise.resolve();
  assert.equal(updater.installs, 0);
  assert.equal(settings.failureQuits, 0);
});

void test('skips update setup when the app quit during startup', () => {
  const updater = new FakeUpdater();
  const settings = options();
  settings.quit();
  startUpdates(updater, settings);
  assert.equal(updater.feed, '');
  assert.equal(updater.checks, 0);
});

void test('ignores a restart decision that arrives during app shutdown', async () => {
  const updater = new FakeUpdater();
  const settings = options();
  startUpdates(updater, settings);
  updater.emit('update-downloaded');
  assert.equal(settings.asked, 1);
  settings.quit();
  await Promise.resolve();
  assert.equal(settings.frozen, 0);
  assert.equal(updater.installs, 0);
});
