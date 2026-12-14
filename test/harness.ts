import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import type { ClipboardItem } from 'electron';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright-core';
import type { ElectronApplication, Page } from 'playwright-core';

export const root = resolve(__dirname, '..');
export const exec = promisify(execFile);
export const codexCli = process.env.CODEX_CLI ?? 'codex';

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return `http://127.0.0.1:${String(address.port)}`;
}

export function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise<void>((done) =>
    server.close(() => {
      done();
    }),
  );
}

export function launchOptions(userData: string, env: Record<string, string> = {}) {
  const packaged = process.env.BROWSERCLAW_EXECUTABLE ?? '';
  const source =
    env.BROWSERCLAW_TEST_PROMPT_ANSWER === undefined
      ? [root]
      : ['-r', join(root, 'dist', 'tools', 'test', 'startup-fixture.cjs'), root];
  return {
    ...(packaged !== '' ? { executablePath: packaged } : {}),
    cwd: root,
    args: [
      ...(packaged !== '' ? [] : source),
      ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : []),
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
      ),
      BROWSERCLAW_TEST: '1',
      BROWSERCLAW_USER_DATA: userData,
      ...env,
    },
  };
}

export function launchBrowserclaw(userData: string, env: Record<string, string> = {}): Promise<ElectronApplication> {
  return electron.launch(launchOptions(userData, env));
}

interface TestClipboard {
  kept: ClipboardItem[];
  last?: string;
}
type MainWithClipboard = typeof globalThis & { __browserclawTestClipboard?: TestClipboard };

export async function keepClipboard(app: ElectronApplication): Promise<void> {
  await app.evaluate(async ({ clipboard, ClipboardItem }) => {
    const filled = (await clipboard.read()).filter((item) => item.types.length > 0);
    const kept = await Promise.all(
      filled.map(async (item) => {
        const entries = await Promise.all(item.types.map(async (type) => [type, await item.getType(type)] as const));
        return new ClipboardItem(Object.fromEntries(entries));
      }),
    );
    (globalThis as MainWithClipboard).__browserclawTestClipboard = { kept };
  });
}

export async function writeTestClipboard(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(async ({ clipboard }, value) => {
    await clipboard.writeText(value);
    const mine = (globalThis as MainWithClipboard).__browserclawTestClipboard;
    if (mine !== undefined) mine.last = value;
  }, text);
}

export function readTestClipboard(app: ElectronApplication): Promise<string> {
  return app.evaluate(async ({ clipboard }) => {
    const text = await clipboard.readText();
    const mine = (globalThis as MainWithClipboard).__browserclawTestClipboard;
    if (mine !== undefined) mine.last = text;
    return text;
  });
}

async function restoreClipboard(app: ElectronApplication): Promise<void> {
  await app.evaluate(async ({ clipboard }) => {
    const mine = (globalThis as MainWithClipboard).__browserclawTestClipboard;
    if (mine?.last === undefined || (await clipboard.readText()) !== mine.last) return;
    if (mine.kept.length > 0) await clipboard.write(mine.kept);
    else clipboard.clear();
  });
}

export async function closeBrowserclaw(app: ElectronApplication): Promise<void> {
  const failure = await restoreClipboard(app).then(
    () => undefined,
    (error: unknown) => error,
  );
  await app.close();
  if (failure === undefined) return;
  console.error('The clipboard could not be put back to what it held before the run.', failure);
  process.exitCode = 1;
}

export async function pageAt(app: ElectronApplication, path: string): Promise<Page> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = app.windows().find((page) => page.url().split('?')[0]?.endsWith(path) === true);
    if (found !== undefined) return found;
    assert.ok(Date.now() < deadline, `browserclaw never showed ${path}.`);
    await delay(50);
  }
}

export function toolbar(app: ElectronApplication): Promise<Page> {
  return pageAt(app, '/renderer/browser/index.html');
}

export async function openAgentsPage(app: ElectronApplication): Promise<Page> {
  await (await toolbar(app)).locator('#open-agents').click();
  return pageAt(app, '/renderer/index.html');
}

// Copies the setup command from the app and runs it, the way a person would in Terminal.
export async function registerWithCodex(
  app: ElectronApplication,
  page: Page,
  codexHome: string,
  cwd: string,
  userData: string,
): Promise<void> {
  async function copy(format: string): Promise<string> {
    await page.locator('#setup-format').selectOption(format);
    await page.locator('#copy-setup').click();
    await page.locator('#setup-status').filter({ hasText: 'Copied.' }).waitFor();
    return readTestClipboard(app);
  }
  const { resources, packaged } = await app.evaluate(({ app }) => ({
    resources: process.resourcesPath,
    packaged: app.isPackaged,
  }));
  const helper = packaged ? join(resources, 'codex-mcp.cjs') : join(root, 'dist', 'tools', 'scripts', 'codex-mcp.cjs');
  const args = ['mcp', 'add', 'browserclaw', '--', 'node', helper, '--user-data', userData];
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
  assert.deepEqual(JSON.parse(await copy('json')), {
    mcpServers: { browserclaw: { command: 'node', args: [helper, '--user-data', userData] } },
  });
  const server = `node ${quote(helper)} --user-data ${quote(userData)}`;
  assert.equal(await copy('stdio'), server);
  for (const cli of ['claude', 'grok', 'codex']) {
    assert.equal(await copy(cli), `${cli} mcp add browserclaw -- ${server}`);
  }
  await exec(codexCli, args, {
    cwd,
    env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
    timeout: 30_000,
  });
}
