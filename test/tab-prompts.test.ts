import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { TabPrompts } from '../src/main/browser/tab-prompts';

const tab = (): WebContents => new EventEmitter() as unknown as WebContents;
const unexpected = (): Promise<string> => assert.fail('This document must not show a dialog.');

void test('a visible tab can answer a certificate request that a hidden tab made first', async () => {
  const hidden = tab();
  const visible = tab();
  const queue = new TabPrompts<string>((contents) => contents === visible);
  const first = queue.request('same server', hidden, unexpected);
  const second = queue.request('same server', visible, () => Promise.resolve('identity'));
  assert.deepEqual(await Promise.all([first, second]), ['identity', 'identity']);
  assert.equal(hidden.listenerCount('did-navigate'), 0);
  assert.equal(visible.listenerCount('destroyed'), 0);
});

void test('switching tabs transfers an interrupted permission prompt to the visible requester', async () => {
  const firstTab = tab();
  const secondTab = tab();
  let active = firstTab;
  const queue = new TabPrompts<string>((contents) => contents === active);
  const first = queue.request(
    'same permission',
    firstTab,
    (signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve('dismissed');
          },
          { once: true },
        );
      }),
  );
  active = secondTab;
  queue.visibilityChanged();
  const second = queue.request('same permission', secondTab, () => Promise.resolve('answered'));
  assert.deepEqual(await Promise.all([first, second]), ['answered', 'answered']);
});

void test('queued requests end when their original document navigates or is destroyed', async () => {
  const firstTab = tab();
  const secondTab = tab();
  const queue = new TabPrompts<string>(() => true);
  const first = queue.request(
    'site',
    firstTab,
    (signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve('dismissed');
          },
          { once: true },
        );
      }),
  );
  const second = queue.request('site', secondTab, unexpected);
  secondTab.emit('did-navigate');
  firstTab.emit('destroyed');
  assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
  assert.equal(await queue.request('site', secondTab, () => Promise.resolve('new document')), 'new document');
});
