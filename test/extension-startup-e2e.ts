import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';
import { eventually } from './eventually';
import { exec, launchBrowserclaw, launchOptions, root, toolbar } from './harness';

async function checkAbout(app: ElectronApplication): Promise<void> {
  const aboutWindow = (): Page | undefined => app.windows().find((page) => page.url().includes('/renderer/about/'));
  await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()
      ?.items.flatMap((menu) => menu.submenu?.items ?? [])
      .find((entry) => entry.label === 'About browserclaw desktop');
    if (item === undefined) throw new Error('Missing the About menu item.');
    (item.click as () => void)();
  });
  await eventually(() => aboutWindow() !== undefined, 'the About window opens');
  const about = aboutWindow();
  assert.ok(about);
  const version = (dir: string) =>
    (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version;
  assert.equal(
    await about.locator('#version').textContent(),
    `Version ${version(root)} (browserclaw ${version(join(root, 'node_modules', 'browserclaw'))})`,
  );
  const copyright = /^copyright: (.+)$/m.exec(readFileSync(join(root, 'electron-builder.yml'), 'utf8'))?.[1];
  assert.equal(await about.locator('#copyright').textContent(), copyright);
  await eventually(
    () => about.locator('.logo img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    'the About window shows the logo',
  );
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL().includes('/renderer/about/'))
      ?.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  });
  await eventually(() => aboutWindow() === undefined, 'Escape closes the About window');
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
    await checkAbout(app);
    const asked = prompt();
    assert.equal(asked.message, 'An installed extension could not start.');
    assert.deepEqual(asked.blocked, Array(2).fill('browserclaw desktop is still loading your extensions.'));
  } finally {
    await app?.close().catch(() => undefined);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
  }
}
