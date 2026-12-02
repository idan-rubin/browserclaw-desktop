import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { trust, trustedDocument } from '../src/main/trusted-ipc';

function agentsPage() {
  const frame = { url: 'keela://app/renderer/index.html?page=report', detached: false };
  let loading = false;
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => loading,
  });
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  trust(contents as unknown as WebContents, 'renderer/index.html');
  contents.emit('did-navigate');
  return {
    contents,
    current: () => trustedDocument(event, 'codex:stop'),
    start: () => {
      loading = true;
      contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    },
    stop: () => {
      loading = false;
      contents.emit('did-stop-loading');
    },
  };
}

void test('a stopped provisional Agents navigation restores controls with a fresh authorization', () => {
  const page = agentsPage();
  const original = page.current();
  page.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  page.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(page.current(), original);
  page.start();
  assert.equal(original.aborted, true);
  page.contents.emit('did-stop-loading');
  assert.throws(page.current, /cannot use/);
  page.stop();
  const restored = page.current();
  assert.notEqual(restored, original);
  assert.equal(restored.aborted, false);
  page.contents.emit('did-stop-loading');
  assert.equal(page.current(), restored);
  page.contents.emit('destroyed');
  assert.equal(restored.aborted, true);
  assert.throws(page.current, /cannot use/);
});

void test('replacement, renderer exit and an untrusted document cannot keep an Agents preview alive', () => {
  const page = agentsPage();
  const initial = page.current();
  page.start();
  page.contents.emit('did-navigate');
  const replaced = page.current();
  assert.equal(initial.aborted, true);
  assert.notEqual(replaced, initial);
  page.contents.emit('render-process-gone');
  assert.equal(replaced.aborted, true);
  page.stop();
  assert.throws(page.current, /cannot use/);
  page.contents.emit('did-navigate');
  page.contents.mainFrame.url = 'https://example.test/';
  page.stop();
  assert.throws(page.current, /cannot use/);
  page.contents.emit('destroyed');
});
