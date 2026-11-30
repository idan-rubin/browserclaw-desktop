import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { BrowserClaw } from 'browserclaw';
import type { CrawlPage, SsrfPolicy } from 'browserclaw';

// Stands in for the script a coding agent writes: it attaches the way browser_status describes.
const ANY_LOCAL_SITE: SsrfPolicy = { dangerouslyAllowPrivateNetwork: true };
const THE_SHOP_ONLY: SsrfPolicy = { allowedHostnames: ['127.0.0.1'] };

function connect(connectionFile: string, ssrfPolicy = ANY_LOCAL_SITE): Promise<BrowserClaw> {
  const { endpoint, token } = JSON.parse(readFileSync(connectionFile, 'utf8')) as { endpoint: string; token: string };
  return BrowserClaw.connect(endpoint, { authToken: token, ssrfPolicy });
}

async function ref(page: CrawlPage, role: string, name: string): Promise<string> {
  const { refs } = await page.snapshot();
  const found = Object.entries(refs).find(([, element]) => element.role === role && element.name === name);
  if (found === undefined) throw new Error(`The page has no ${role} named ${name}.`);
  return found[0];
}

async function snapshotWith(page: CrawlPage, text: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { snapshot } = await page.snapshot();
    if (snapshot.includes(text)) return snapshot;
    if (Date.now() > deadline) throw new Error(`The page never showed "${text}".`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const report = (value: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify(value) + '\n');
};
const failure = (action: Promise<unknown>): Promise<string> =>
  action.then(
    () => 'succeeded',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

async function main(connectionFile: string, step: string, ...args: string[]): Promise<void> {
  const browser = await connect(connectionFile, step === 'open-tabs' ? THE_SHOP_ONLY : ANY_LOCAL_SITE);
  const page = await browser.currentPage();
  if (step === 'order') {
    const [url, customer] = args;
    if (url === undefined || customer === undefined) throw new Error('Usage: order <url> <customer>');
    await page.goto(url);
    await page.type(await ref(page, 'textbox', 'Customer'), customer);
    await page.click(await ref(page, 'button', 'Submit order'));
    report({ url: await page.url(), snapshot: await snapshotWith(page, 'Order placed') });
  } else if (step === 'work-until-stopped') {
    const [url] = args;
    if (url === undefined) throw new Error('Usage: work-until-stopped <url>');
    await page.goto(url);
    await page.click(await ref(page, 'button', 'Check order status'));
    report({ url: await page.url(), snapshot: (await page.snapshot()).snapshot });
    report({
      interrupted: await failure(page.evaluate('new Promise((resolve) => setTimeout(resolve, 60000))')),
      retried: await failure(page.snapshot()),
      reconnected: await failure(connect(connectionFile)),
    });
    // Keep this handle alive through handback and try its next read with its original credentials.
    await once(process.stdin, 'data');
    report({ stale: await failure(page.snapshot()) });
  } else if (step === 'confirm') {
    const before = { url: await page.url(), snapshot: (await page.snapshot()).snapshot };
    await page.click(await ref(page, 'button', 'Confirm order'));
    report({ before, snapshot: await snapshotWith(page, 'Order confirmed') });
  } else if (step === 'open-tabs') {
    const [url] = args;
    if (url === undefined) throw new Error('Usage: open-tabs <url>');
    await page.goto(url);
    report({
      partner: await failure(page.click(await ref(page, 'button', 'Open partner offer'))),
      receipt: await failure(page.click(await ref(page, 'button', 'Open receipt'))),
    });
  } else {
    throw new Error(`Unknown step ${step}.`);
  }
  await browser.stop();
}

const [connectionFile, step, ...rest] = process.argv.slice(2);
if (connectionFile === undefined || step === undefined) {
  process.stderr.write('Usage: agent-script <connection-file> <step> [arguments]\n');
  process.exitCode = 1;
} else {
  main(connectionFile, step, ...rest).then(
    () => process.exit(0),
    (error: unknown) => {
      process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
      process.exit(1);
    },
  );
}
