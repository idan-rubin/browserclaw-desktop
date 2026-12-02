import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication } from 'playwright-core';
import { exec, launchKeela, launchOptions, toolbar } from './harness';

interface Shown {
  message: string;
  detail: string;
  buttons: string[];
  blocked: string[];
  windows: number;
}

// One damaged extension must not keep keela from opening, and keela must not open without it unasked.
export async function checkDamagedExtensionStartup(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-extension-startup-'));
  const userData = join(temp, 'keela data');
  const damaged = 'a'.repeat(32);
  mkdirSync(join(userData, 'Extensions', damaged, '1_0'), { recursive: true });
  writeFileSync(join(userData, 'Extensions', damaged, '1_0', 'manifest.json'), '{');
  const report = join(userData, 'prompt.json');
  const prompt = (): Shown => JSON.parse(readFileSync(report, 'utf8')) as Shown;
  let app: ElectronApplication | undefined;
  try {
    // Quit deliberately exits without creating a renderer. No Playwright connection is needed to observe that.
    const options = launchOptions(userData, { KEELA_TEST_PROMPT_ANSWER: 'Quit' });
    const executable = options.executablePath ?? (createRequire(__filename)('electron') as string);
    const { stderr } = await exec(executable, options.args, { cwd: options.cwd, env: options.env, timeout: 30_000 });
    assert.ok(existsSync(report), 'The startup fixture exited before asking about the damaged extension. ' + stderr);
    assert.equal(prompt().windows, 0, 'Declining must exit without having opened a personal window.');
    rmSync(report);

    app = await launchKeela(userData, { KEELA_TEST_PROMPT_ANSWER: 'Open Without It' });
    await toolbar(app);
    const asked = prompt();
    assert.equal(asked.windows, 0);
    assert.equal(asked.message, 'An installed extension could not start.');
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
