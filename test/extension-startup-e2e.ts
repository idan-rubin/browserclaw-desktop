import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication } from 'playwright-core';
import { exec, launchBrowserclaw, launchOptions, root, toolbar } from './harness';

function checkAboutPanel(userData: string): void {
  const about = JSON.parse(readFileSync(join(userData, 'about.json'), 'utf8')) as Electron.AboutPanelOptionsOptions;
  assert.equal(about.applicationName, 'browserclaw desktop');
  const version = (dir: string) =>
    (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version;
  assert.equal(
    process.platform === 'darwin' ? about.credits : about.applicationVersion,
    `Desktop version ${version(root)}\nBrowserClaw version ${version(join(root, 'node_modules', 'browserclaw'))}`,
  );
}

interface Shown {
  message: string;
  blocked: string[];
  windows: number;
}

export async function checkDamagedExtensionStartup(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'browserclaw-extension-startup-'));
  const userData = join(temp, 'browserclaw data');
  const damaged = 'a'.repeat(32);
  mkdirSync(join(userData, 'Extensions', damaged, '1_0'), { recursive: true });
  writeFileSync(join(userData, 'Extensions', damaged, '1_0', 'manifest.json'), '{');
  const report = join(userData, 'prompt.json');
  const prompt = (): Shown => JSON.parse(readFileSync(report, 'utf8')) as Shown;
  let app: ElectronApplication | undefined;
  try {
    const options = launchOptions(userData, { BROWSERCLAW_TEST_PROMPT_ANSWER: 'Quit' });
    const executable = options.executablePath ?? (createRequire(__filename)('electron') as string);
    const { stderr } = await exec(executable, options.args, { cwd: options.cwd, env: options.env, timeout: 30_000 });
    assert.ok(existsSync(report), 'The startup fixture exited before asking about the damaged extension. ' + stderr);
    assert.equal(prompt().windows, 0, 'Declining must exit without having opened a personal window.');
    rmSync(report);

    app = await launchBrowserclaw(userData, { BROWSERCLAW_TEST_PROMPT_ANSWER: 'Open Anyway' });
    await toolbar(app);
    checkAboutPanel(userData);
    const asked = prompt();
    assert.equal(asked.message, 'An installed extension could not start.');
    assert.deepEqual(asked.blocked, Array(2).fill('browserclaw is still loading your extensions.'));
  } finally {
    await app?.close().catch(() => undefined);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
  }
}
