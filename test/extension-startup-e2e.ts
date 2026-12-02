import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication } from 'playwright-core';
import { eventually } from './eventually';
import { launchKeela, toolbar } from './harness';

interface Shown {
  message: string;
  detail: string;
  buttons: string[];
  blocked: string[];
}

// A native prompt cannot be clicked from a test. This answers it with the button named in the environment
// and keeps what it asked.
const ANSWER_PROMPTS = `
const { app, dialog } = require('electron');
let host;
app.once('ready', () => {
  const { Extensions } = require(require('node:path').join(app.getAppPath(), 'dist/main/browser/extensions.js'));
  const start = Extensions.prototype.start;
  Extensions.prototype.start = function () {
    host = this.host;
    return start.call(this);
  };
});
const shown = [];
globalThis.__keelaTestPrompts = shown;
dialog.showMessageBox = (...args) => {
  const options = args[args.length - 1];
  const blocked = [];
  // Exercise the callbacks of an already running extension while the startup warning is still open.
  for (const callback of ['createTab', 'createWindow']) {
    try { host[callback]('about:blank', true); }
    catch (error) { blocked.push(error.message); }
  }
  shown.push({ message: options.message, detail: options.detail, buttons: options.buttons, blocked });
  return Promise.resolve({ response: options.buttons.indexOf(process.env.KEELA_TEST_PROMPT_ANSWER), checkboxChecked: false });
};
`;

const prompts = (app: ElectronApplication): Promise<Shown[]> =>
  app.evaluate(() => (globalThis as unknown as { __keelaTestPrompts: Shown[] }).__keelaTestPrompts);

// One damaged extension must not keep keela from opening, and keela must not open without it unasked.
export async function checkDamagedExtensionStartup(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-extension-startup-'));
  const userData = join(temp, 'keela data');
  const damaged = 'a'.repeat(32);
  mkdirSync(join(userData, 'Extensions', damaged, '1_0'), { recursive: true });
  writeFileSync(join(userData, 'Extensions', damaged, '1_0', 'manifest.json'), '{');
  const preload = join(temp, 'answer-prompts.cjs');
  writeFileSync(preload, ANSWER_PROMPTS);
  let app: ElectronApplication | undefined;
  try {
    app = await launchKeela(userData, { KEELA_TEST_PROMPT_ANSWER: 'Quit' }, preload);
    const declined = app;
    const process = declined.process();
    await eventually(
      () => process.exitCode !== null || process.signalCode !== null,
      'keela quits when the person declines to open without the extension',
      30_000,
    );
    assert.equal(declined.windows().length, 0, 'keela must not open a window before the person agrees.');
    app = undefined;

    app = await launchKeela(userData, { KEELA_TEST_PROMPT_ANSWER: 'Open Without It' }, preload);
    await toolbar(app);
    const [asked, ...others] = await prompts(app);
    assert.equal(others.length, 0);
    assert.equal(asked?.message, 'An installed extension could not start.');
    assert.equal(
      asked.detail,
      `${damaged}: Its saved manifest could not be read.\n\n` +
        'keela can open without it. Pages will load without its protection and features.',
    );
    assert.deepEqual(asked.blocked, Array(2).fill('keela is still loading your extensions.'));
    assert.deepEqual(asked.buttons, ['Open Without It', 'Restart', 'Show Extensions Folder and Quit', 'Quit']);
  } finally {
    await app?.close().catch(() => undefined);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
  }
}
