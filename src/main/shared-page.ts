import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, CDPSession } from 'playwright-core';

const READ_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const POLL_MS = 150;
const TEXT_SETTLED_MS = 1_000;
const TEXT_SETTLED_WHILE_LOADING_MS = 3_000;
const TEXT_SETTLE_LIMIT_MS = 8_000;

interface PageText {
  title: string;
  text: string;
}

interface Grant {
  url: URL;
  browser: Browser;
  cdp: CDPSession;
  lifetime: AbortController;
  pending?: Promise<PageText>;
}

function approvedUrl(input: string): URL {
  const url = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error('Share an HTTPS page without embedded credentials.');
  }
  return url;
}

// Executed only in the task tab's isolated world. Check the current origin in the same
// evaluation that reads the DOM, so a redirect cannot turn a prior URL check stale.
function extractText(origin: string): PageText | 'pending' | 'redirected' {
  if (location.href === 'about:blank') return 'pending';
  if (location.origin !== origin) return 'redirected';
  const body = document.querySelector('body');
  if (document.readyState === 'loading' || body === null) return 'pending';
  const parts: string[] = [];
  let remaining = 16_000;
  const excluded =
    'script,style,noscript,template,input,textarea,select,button,[contenteditable],[hidden],[inert],[aria-hidden="true"],' +
    '[role="textbox"],[role="searchbox"],[role="combobox"],[role="listbox"],[role="option"],[role="button"],' +
    '[role="slider"],[role="spinbutton"],[role="switch"],[role="checkbox"],[role="radio"]';
  if (document.designMode.toLowerCase() !== 'on') {
    const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let i = 0; i < 20_000 && remaining > 0; i++) {
      const node = nodes.nextNode();
      if (!node) break;
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest(excluded) ||
        !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
        continue;
      const line = (node.textContent ?? '').slice(0, remaining).replace(/\s+/g, ' ').trim();
      if (line !== '') {
        parts.push(line);
        remaining -= line.length + 1;
      }
    }
  }
  return { title: document.title.slice(0, 512), text: parts.join('\n') };
}

interface Reply {
  id?: number;
  error?: { message: string };
  result?: Record<string, unknown>;
}

interface LifecycleEvent {
  method?: string;
  params?: { frameId: string; name: string };
}

function trackNetworkIdle(cdp: CDPSession, sessionId: string) {
  const idleFrames = new Set<string>();
  const track = (event: { sessionId: string; message: string }): void => {
    if (event.sessionId !== sessionId) return;
    const { method, params } = JSON.parse(event.message) as LifecycleEvent;
    if (method !== 'Page.lifecycleEvent' || params === undefined) return;
    if (params.name === 'init') idleFrames.delete(params.frameId);
    if (params.name === 'networkIdle') idleFrames.add(params.frameId);
  };
  cdp.on('Target.receivedMessageFromTarget', track);
  return {
    idleFrames,
    stop: (): void => {
      cdp.off('Target.receivedMessageFromTarget', track);
    },
  };
}

// Playwright exposes a browser-level CDP session. A nested CDP session lets us send
// commands to this one target without looking through the user's other pages for it.
function targetCommands(cdp: CDPSession, sessionId: string, signal: AbortSignal) {
  let sequence = 0;
  return async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    signal.throwIfAborted();
    const id = ++sequence;
    let resolveReply: (reply: Reply) => void;
    const response = new Promise<Reply>((resolve) => {
      resolveReply = resolve;
    });
    const receive = (event: { sessionId: string; message: string }): void => {
      if (event.sessionId !== sessionId) return;
      const reply = JSON.parse(event.message) as Reply;
      if (reply.id === id) resolveReply(reply);
    };
    cdp.on('Target.receivedMessageFromTarget', receive);
    const interrupted = (): void => {
      resolveReply({ id, error: { message: 'Reading the shared page was interrupted.' } });
    };
    signal.addEventListener('abort', interrupted, { once: true });
    try {
      await cdp.send(
        'Target.sendMessageToTarget',
        { sessionId, message: JSON.stringify({ id, method, params }) },
        { signal },
      );
      const reply = await response;
      if (reply.error) throw new Error(reply.error.message);
      return reply.result ?? {};
    } finally {
      cdp.off('Target.receivedMessageFromTarget', receive);
      signal.removeEventListener('abort', interrupted);
    }
  };
}

async function readTarget(grant: Grant): Promise<PageText> {
  const { cdp, url } = grant;
  const signal = AbortSignal.any([grant.lifetime.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
  // Keep the result of target creation even if sharing is revoked while Chrome is
  // handling it: the returned ID is needed to close exactly the tab we created.
  const { targetId } = await cdp.send(
    'Target.createTarget',
    { url: 'about:blank', background: true },
    { timeout: READ_TIMEOUT_MS },
  );
  let network: ReturnType<typeof trackNetworkIdle> | undefined;
  try {
    signal.throwIfAborted();
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false }, { signal });
    const command = targetCommands(cdp, sessionId, signal);
    network = trackNetworkIdle(cdp, sessionId);
    await command('Page.enable', {});
    await command('Page.setLifecycleEventsEnabled', { enabled: true });
    // Hidden tabs do not run frame callbacks.
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });
    const nav = await command('Page.navigate', { url: url.href });
    const frameId = nav.frameId;
    if (typeof nav.errorText === 'string' || nav.isDownload === true || typeof frameId !== 'string') {
      throw new Error('Chrome could not open the shared page.');
    }

    const expression = `(${extractText.toString()})(${JSON.stringify(url.origin)})`;
    let text: string | undefined;
    let changedAt = 0;
    let firstReadAt: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      // Redirects can replace the execution context between these two requests.
      let value: unknown;
      try {
        const world = await command('Page.createIsolatedWorld', {
          frameId,
          worldName: 'browserclaw-reader',
        });
        const evaluated = await command('Runtime.evaluate', {
          expression,
          contextId: world.executionContextId,
          returnByValue: true,
          timeout: 2_000,
        });
        if (evaluated.exceptionDetails !== undefined) throw new Error('Chrome could not read the shared page.');
        value = (evaluated.result as { value?: unknown }).value;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/context.*(destroyed|not found)|cannot find context|no frame with given id/i.test(error.message)
        )
          throw error;
      }
      if (value === 'redirected')
        throw new Error('This page redirected to another site. Sign in in Chrome, then share the final page.');
      if (
        typeof value === 'object' &&
        value !== null &&
        'title' in value &&
        typeof value.title === 'string' &&
        'text' in value &&
        typeof value.text === 'string'
      ) {
        const now = Date.now();
        if (value.text !== text) {
          text = value.text;
          changedAt = now;
        }
        firstReadAt ??= now;
        const settledAfter = network.idleFrames.has(frameId) ? TEXT_SETTLED_MS : TEXT_SETTLED_WHILE_LOADING_MS;
        if (now - changedAt >= settledAfter || now - firstReadAt >= TEXT_SETTLE_LIMIT_MS) {
          return { title: value.title, text };
        }
      }
      await delay(POLL_MS, undefined, { signal });
    }
  } finally {
    network?.stop();
    await cdp.send('Target.closeTarget', { targetId }, { timeout: CLEANUP_TIMEOUT_MS });
  }
}

/** Holds a user-approved URL and attached Chrome connection in memory for this app session. */
export class SharedPageReader {
  private grant: Grant | undefined;
  private generation = 0;

  constructor(private readonly connect: () => Promise<Browser>) {}

  get enabled(): boolean {
    return this.grant?.browser.isConnected() === true;
  }

  async enable(input: string): Promise<void> {
    const url = approvedUrl(input);
    const generation = ++this.generation;
    await this.release();
    if (generation !== this.generation) throw new Error('Page sharing was canceled.');
    const browser = await this.connect();
    try {
      if (generation !== this.generation) throw new Error('Page sharing was canceled.');
      const cdp = await browser.newBrowserCDPSession();
      if (generation !== this.generation || !browser.isConnected()) throw new Error('Page sharing was canceled.');
      const grant: Grant = { url, browser, cdp, lifetime: new AbortController() };
      this.grant = grant;
      browser.once('disconnected', () => {
        grant.lifetime.abort();
        if (this.grant === grant) this.grant = undefined;
      });
    } catch (err) {
      await browser.close();
      throw err;
    }
  }

  async read(): Promise<PageText> {
    const grant = this.grant;
    if (!grant) throw new Error('Share a page in BrowserClaw Desktop first.');
    grant.pending ??= readTarget(grant).finally(() => {
      delete grant.pending;
    });
    const result = await grant.pending;
    if (this.grant !== grant) throw new Error('Page sharing has ended.');
    return result;
  }

  async disable(): Promise<void> {
    ++this.generation;
    await this.release();
  }

  private async release(): Promise<void> {
    const grant = this.grant;
    this.grant = undefined;
    if (!grant) return;
    grant.lifetime.abort();
    // For connectOverCDP this disconnects our transport and leaves personal Chrome running.
    const cleanup = Promise.allSettled([grant.pending]).then(() => grant.browser.close());
    const patience = new AbortController();
    try {
      await Promise.race([cleanup, delay(CLEANUP_TIMEOUT_MS, undefined, { signal: patience.signal })]);
    } finally {
      patience.abort();
    }
  }
}
