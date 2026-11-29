// End-to-end smoke test. It launches the real app (from source, or a packaged build when
// BROWSERCLAW_DESKTOP_EXECUTABLE is set), saves a model key through the UI, runs one task
// against a local page in a real Chrome window, and checks the answer the app shows.
// It also checks that the agent service answers on loopback and on no other interface.
// A local stub stands in for the model, so the test needs no API key and no network.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import type { DesktopApi } from '../src/shared/api';

const root = resolve(__dirname, '..');
const outDir = join(root, 'dist', 'e2e');
const NAME = 'Ada';
const REPLY = 'okay-to-continue-314';

const PAGE = `<!doctype html><title>Sign up</title><h1>Sign up</h1><input placeholder="Name" id="n">
<button onclick="this.textContent='Hello '+document.getElementById('n').value">Go</button>`;

function listen(server: Server): Promise<number> {
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      done((server.address() as AddressInfo).port);
    });
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      done(body);
    });
    request.on('error', fail);
  });
}

/** Picks the next reply from what the service sent, the way a model would from the snapshot. */
function decide(conversation: string): Record<string, unknown> {
  if (conversation.includes('content moderation filter')) return { allowed: true };
  if (conversation.includes(`button "Hello ${NAME}"`)) {
    return { action: 'done', reasoning: 'The button now greets the user.', answer: `Hello ${NAME}` };
  }
  const textbox = /textbox "Name"[^\n]*\[ref=(e\d+)\]([^\n]*)/.exec(conversation);
  if (textbox !== null && !conversation.includes(REPLY)) {
    return { action: 'ask_user', reasoning: 'Confirm before filling the form.', text: 'May I continue?' };
  }
  if (textbox !== null && textbox[2]?.includes(NAME) !== true) {
    return { action: 'type', reasoning: 'Fill in the name.', ref: textbox[1], text: NAME };
  }
  const button = /button "Go"[^\n]*\[ref=(e\d+)\]/.exec(conversation);
  if (button !== null) return { action: 'click', reasoning: 'Press Go.', ref: button[1] };
  return { action: 'wait', reasoning: 'Nothing to act on yet.' };
}

function conversationOf(rawBody: string): string {
  const parsed: unknown = JSON.parse(rawBody);
  if (typeof parsed !== 'object' || parsed === null || !('messages' in parsed) || !Array.isArray(parsed.messages)) {
    return '';
  }
  return parsed.messages
    .map((message: unknown) => {
      if (typeof message !== 'object' || message === null || !('content' in message)) return '';
      return typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    })
    .join('\n');
}

function stubModel(): Server {
  return createServer((request, response) => {
    void readBody(request).then((rawBody) => {
      const content = JSON.stringify(decide(conversationOf(rawBody)));
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          id: 'stub',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
}

function environment(extra: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  return { ...merged, ...extra };
}

/** The port the app started the agent service on, read from the app's own log line. */
function servicePort(userData: string): number {
  const log = readFileSync(join(userData, 'logs', 'service.log'), 'utf8');
  for (const line of log.split('\n')) {
    if (!line.includes('desktop: starting the agent service')) continue;
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed === 'object' && parsed !== null && 'port' in parsed && typeof parsed.port === 'number') {
      return parsed.port;
    }
  }
  throw new Error('The app did not log the agent service port.');
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(3_000) });
    return true;
  } catch {
    return false;
  }
}

/** The agent API must answer on loopback and on no other network interface. */
async function assertLoopbackOnly(port: number): Promise<void> {
  if (!(await answers(`http://127.0.0.1:${String(port)}/health`))) {
    throw new Error('The agent service does not answer on loopback.');
  }
  const others = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address);
  for (const address of others) {
    if (await answers(`http://${address}:${String(port)}/health`)) {
      throw new Error(`The agent service answers on ${address}. It must listen on loopback only.`);
    }
  }
  console.log(`PASS: the agent service answers on 127.0.0.1 only (${String(others.length)} other address(es) checked)`);
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const site = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(PAGE);
  });
  const stub = stubModel();
  const sitePort = await listen(site);
  const stubPort = await listen(stub);
  const userData = mkdtempSync(join(tmpdir(), 'browserclaw-e2e-'));

  const packaged = process.env.BROWSERCLAW_DESKTOP_EXECUTABLE ?? '';
  const args = packaged !== '' ? [] : [root];
  if (process.platform === 'linux') args.push('--no-sandbox', '--password-store=basic');

  const app = await electron.launch({
    ...(packaged !== '' ? { executablePath: packaged } : {}),
    args,
    cwd: root,
    env: environment({
      BROWSERCLAW_DESKTOP_TEST: '1',
      BROWSERCLAW_DESKTOP_USER_DATA: userData,
      BROWSERCLAW_DESKTOP_SERVICE_PRELOAD: join(root, 'dist', 'tools', 'test', 'service-preload.mjs'),
      BROWSERCLAW_TEST_LLM_BASE_URL: `http://127.0.0.1:${String(stubPort)}/v1`,
      SSRF_ALLOW_PRIVATE: 'true',
    }),
  });

  let page = await app.firstWindow();
  try {
    await page.waitForSelector('#service[data-status="ready"]', { timeout: 60_000 });
    await assertLoopbackOnly(servicePort(userData));

    await page.selectOption('#provider', 'openai');
    await page.fill('#api-key', 'stub-key');
    await page.click('#save-model');
    await page.waitForSelector('#run:not([disabled])', { timeout: 15_000 });

    await page.fill('#prompt', `Type ${NAME} into the Name field, press Go, and report what the button says.`);
    await page.fill('#start-url', `http://127.0.0.1:${String(sitePort)}/`);
    await page.click('#run');

    const waitingSelector = '.run[data-status="needs-you"]';
    await page.locator(waitingSelector).waitFor({ timeout: 120_000 });
    if (process.platform === 'darwin') {
      await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (window === undefined) throw new Error('The app has no window to close.');
        return new Promise<void>((resolve) => {
          window.once('closed', resolve);
          window.close();
        });
      });
      const reopened = app.waitForEvent('window');
      await app.evaluate(({ app: desktop }) => {
        desktop.emit('activate');
      });
      page = await reopened;
    } else {
      await page.reload();
    }
    const waiting = page.locator(waitingSelector);
    await waiting.waitFor();
    assert.equal(await waiting.locator('.ask p').first().textContent(), 'May I continue?');
    assert.ok(await page.locator('#run').isDisabled(), 'Another task must wait for the active one');
    const rejection = await page.evaluate(async () => {
      const api = (window as unknown as { browserclaw: DesktopApi }).browserclaw;
      try {
        await api.startRun({ prompt: 'Start another task' });
        return '';
      } catch (err) {
        return String(err);
      }
    });
    assert.match(rejection, /finish or stop the current task/i);
    await waiting.getByRole('textbox', { name: 'Your reply' }).fill(REPLY);
    await waiting.getByRole('button', { name: 'Send' }).click();

    const answer = page.locator('.run[data-status="done"] .answer');
    await answer.waitFor({ timeout: 120_000 });
    await page.reload();
    await answer.waitFor();
    assert.ok(await page.locator('#run').isEnabled(), 'A completed task must release the browser');
    assert.equal(await page.getByText('Reply sent.', { exact: true }).count(), 1);
    assert.ok(!(await page.locator('#runs').innerText()).includes(REPLY));
    assert.ok(!readFileSync(join(userData, 'logs', 'service.log'), 'utf8').includes(REPLY));
    const shown = (await answer.textContent()) ?? '';
    await page.screenshot({ path: join(outDir, 'app.png') });
    if (!shown.includes(`Hello ${NAME}`)) throw new Error(`The app showed an unexpected answer: ${shown}`);
    console.log(`PASS: the task completed and the app shows "${shown}"`);
  } catch (err) {
    await page.screenshot({ path: join(outDir, 'failure.png') }).catch(() => undefined);
    try {
      console.error(readFileSync(join(userData, 'logs', 'service.log'), 'utf8').slice(-4000));
    } catch {
      console.error('No service log was written.');
    }
    throw err;
  } finally {
    await app.close();
    site.close();
    stub.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
