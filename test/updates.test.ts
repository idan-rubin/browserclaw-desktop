import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { feedUrl, startUpdates } from '../src/main/updates';
import type { Updater, UpdateOptions } from '../src/main/updates';

class FakeUpdater implements Updater {
  feed = '';
  checks = 0;
  installs = 0;
  private readonly listeners = new Map<string, ((error: Error) => void)[]>();

  setFeedURL(options: { url: string }): void {
    this.feed = options.url;
  }

  checkForUpdates(): void {
    this.checks++;
  }

  quitAndInstall(): void {
    this.installs++;
  }

  on(event: 'update-downloaded' | 'error', listener: (error: Error) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: 'update-downloaded' | 'error', error = new Error('update')): void {
    for (const listener of this.listeners.get(event) ?? []) listener(error);
  }
}

function options(overrides: Partial<UpdateOptions> = {}): UpdateOptions & { asked: number; frozen: number } {
  const state = {
    platform: 'darwin',
    arch: 'arm64',
    version: '0.1.0',
    asked: 0,
    frozen: 0,
    restart: () => {
      state.asked++;
      return Promise.resolve(true);
    },
    beforeRestart: () => {
      state.frozen++;
    },
    ...overrides,
  };
  return state;
}

void test('asks update.electronjs.org about this platform and version', () => {
  assert.equal(
    feedUrl('darwin', 'arm64', '0.1.0'),
    'https://update.electronjs.org/idan-rubin/browserclaw-desktop/darwin-arm64/0.1.0',
  );
});

void test('checks at launch and again on an interval until stopped', async () => {
  const updater = new FakeUpdater();
  const stop = startUpdates(updater, options({ interval: 20 }));
  assert.equal(updater.feed, 'https://update.electronjs.org/idan-rubin/browserclaw-desktop/darwin-arm64/0.1.0');
  assert.equal(updater.checks, 1);
  await delay(70);
  stop();
  const checked: number = updater.checks;
  assert.ok(checked >= 3, `checked ${String(checked)} times`);
  await delay(50);
  assert.equal(updater.checks, checked);
});

void test('saves the session and installs when the person restarts', async () => {
  const updater = new FakeUpdater();
  const settings = options();
  const stop = startUpdates(updater, settings);
  updater.emit('update-downloaded');
  updater.emit('update-downloaded');
  await delay(0);
  stop();
  assert.equal(settings.asked, 1);
  assert.equal(settings.frozen, 1);
  assert.equal(updater.installs, 1);
});

void test('leaves the update for the next launch when the person picks Later', async () => {
  const updater = new FakeUpdater();
  const settings = options({ restart: () => Promise.resolve(false) });
  const stop = startUpdates(updater, settings);
  updater.emit('update-downloaded');
  await delay(0);
  stop();
  assert.equal(settings.frozen, 0);
  assert.equal(updater.installs, 0);
});

void test('logs a failed check and keeps going', (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const updater = new FakeUpdater();
  const stop = startUpdates(updater, options());
  updater.emit('error', new Error('offline'));
  stop();
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0]?.arguments[0], 'browserclaw could not check for updates.');
});
