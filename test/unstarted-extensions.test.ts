import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  STILL_STARTING,
  startChoice,
  startedWithin,
  unloadedPrompt,
  unstartedPrompt,
} from '../src/main/unstarted-extensions';

void test('names each extension that could not start and offers to open anyway', () => {
  const one = unstartedPrompt(['Ad Shield: The extension did not become ready.']);
  assert.equal(one.message, 'An installed extension could not start.');
  assert.equal(
    one.detail,
    'Ad Shield: The extension did not become ready.\n\n' +
      'keela can open anyway. Pages will load without what could not start.',
  );
  assert.deepEqual(one.buttons, ['Open Anyway', 'Restart', 'Show Extensions Folder and Quit', 'Quit']);

  const two = unstartedPrompt(['Ad Shield: Fixture load error.', 'Reader: Its saved manifest could not be read.']);
  assert.equal(two.message, 'Some installed extensions could not start.');
  assert.equal(
    two.detail,
    'Ad Shield: Fixture load error.\nReader: Its saved manifest could not be read.\n\n' +
      'keela can open anyway. Pages will load without what could not start.',
  );
  assert.equal(two.buttons?.[0], 'Open Anyway');
});

void test('offers to open anyway when the extensions folder cannot be read', () => {
  const prompt = unloadedPrompt(new Error("EACCES: permission denied, scandir 'Extensions'"));
  assert.equal(prompt.message, 'keela could not load your installed extensions.');
  assert.equal(
    prompt.detail,
    "EACCES: permission denied, scandir 'Extensions'\n\n" +
      'keela can open anyway. Pages will load without what could not start.',
  );
  assert.deepEqual(prompt.buttons, ['Open Anyway', 'Restart', 'Show Extensions Folder and Quit', 'Quit']);
  assert.equal(startChoice(prompt.cancelId ?? -1), 'quit');
  assert.equal(unloadedPrompt('Folder missing.').detail?.split('\n')[0], 'Folder missing.');
});

void test('opens only on the explicit choice, and quits when the prompt is dismissed', () => {
  const prompt = unstartedPrompt(['Reader: Fixture load error.']);
  const buttons = prompt.buttons ?? [];
  assert.equal(startChoice(buttons.indexOf('Open Anyway')), 'open');
  assert.equal(startChoice(buttons.indexOf('Restart')), 'restart');
  assert.equal(startChoice(buttons.indexOf('Show Extensions Folder and Quit')), 'show-folder');
  assert.equal(startChoice(buttons.indexOf('Quit')), 'quit');
  assert.equal(startChoice(prompt.cancelId ?? -1), 'quit', 'Escape must not open the browser.');
  assert.equal(startChoice(-1), 'quit');
  assert.equal(startChoice(9), 'quit');
});

void test('waits for extensions up to the patience, then reports one still starting', async () => {
  assert.deepEqual(await startedWithin(Promise.resolve([]), 1_000), []);
  assert.deepEqual(await startedWithin(Promise.resolve(['Reader: Fixture load error.']), 1_000), [
    'Reader: Fixture load error.',
  ]);
  assert.deepEqual(await startedWithin(new Promise<string[]>(() => undefined), 5), [STILL_STARTING]);
  await assert.rejects(startedWithin(Promise.reject(new Error('Fixture startup failure.')), 1_000), /Fixture startup/);
});
