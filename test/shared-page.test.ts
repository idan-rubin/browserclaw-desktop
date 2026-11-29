import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Browser } from 'playwright-core';
import { SharedPageReader } from '../src/main/shared-page';

void test('revoking during background tab creation closes only the new tab and skips navigation', async () => {
  const events = new EventEmitter();
  const commands: string[] = [];
  const cdp = {
    send(method: string, params: unknown): Promise<unknown> {
      commands.push(method);
      if (method === 'Target.createTarget') {
        assert.deepEqual(params, { url: 'about:blank', background: true });
        return new Promise((resolve) =>
          events.once('created', () => {
            resolve({ targetId: 'owned' });
          }),
        );
      }
      assert.equal(method, 'Target.closeTarget');
      assert.deepEqual(params, { targetId: 'owned' });
      return Promise.resolve({ success: true });
    },
  };
  let disconnects = 0;
  const browser = Object.assign(events, {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve(cdp),
    close: () => {
      disconnects++;
      return Promise.resolve();
    },
  }) as unknown as Browser;
  const reader = new SharedPageReader(() => Promise.resolve(browser));
  await reader.enable('https://example.com/inbox');
  const read = reader.read();
  const stopped = reader.disable();
  assert.equal(reader.enabled, false);
  events.emit('created');
  await assert.rejects(read);
  await stopped;
  assert.deepEqual(commands, ['Target.createTarget', 'Target.closeTarget']);
  assert.equal(disconnects, 1);
  await assert.rejects(reader.read(), /Share a page/);
});

void test('rejects an unapproved URL before asking Chrome to connect', async () => {
  const reader = new SharedPageReader(() => {
    throw new Error('Unexpected connection');
  });
  for (const url of [
    'http://example.org',
    'http://localhost.example.org',
    'file:///tmp/page',
    'https://user:password@example.org',
  ]) {
    await assert.rejects(reader.enable(url), /Share an HTTPS page/);
  }
});

void test('a late Chrome approval cannot revive a revoked share', async () => {
  const events = new EventEmitter();
  let disconnects = 0;
  const browser = {
    close: () => {
      disconnects++;
      return Promise.resolve();
    },
  } as unknown as Browser;
  const requested = new Promise<void>((resolve) => events.once('requested', resolve));
  const reader = new SharedPageReader(() => {
    events.emit('requested');
    return new Promise((resolve) =>
      events.once('approved', () => {
        resolve(browser);
      }),
    );
  });
  const enabling = reader.enable('https://example.com');
  await requested;
  await reader.disable();
  events.emit('approved');
  await assert.rejects(enabling, /canceled/);
  assert.equal(reader.enabled, false);
  assert.equal(disconnects, 1);
});

void test('stopping ends even when Chrome has stopped answering', { timeout: 15_000 }, async () => {
  const never = new Promise<never>(() => undefined);
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    newBrowserCDPSession: () => Promise.resolve({ send: () => never }),
    close: () => never,
  }) as unknown as Browser;
  const reader = new SharedPageReader(() => Promise.resolve(browser));
  await reader.enable('https://example.com/inbox');
  void reader.read().catch(() => undefined);
  await reader.disable();
  assert.equal(reader.enabled, false);
});
