import { setTimeout as delay } from 'node:timers/promises';

const READ_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const POLL_MS = 150;
const TEXT_SETTLED_MS = 1_000;
const TEXT_SETTLED_WHILE_LOADING_MS = 3_000;
const TEXT_SETTLE_LIMIT_MS = 8_000;
export const CHANGED_PAGE = 'The shared page changed address. Open the final page in keela and share its address.';

interface PageText {
  title: string;
  text: string;
}

interface TargetMessage {
  sessionId: string;
  message: string;
}

interface Patience {
  signal?: AbortSignal;
  timeout?: number;
}

export interface PageLink {
  send(
    method: 'Target.createTarget',
    params: { url: string; background: boolean },
    patience?: Patience,
  ): Promise<{ targetId: string }>;
  send(
    method: 'Target.attachToTarget',
    params: { targetId: string; flatten: boolean },
    patience?: Patience,
  ): Promise<{ sessionId: string }>;
  send(method: 'Target.sendMessageToTarget', params: TargetMessage, patience?: Patience): Promise<unknown>;
  send(method: 'Target.closeTarget', params: { targetId: string }, patience?: Patience): Promise<unknown>;
  on(event: 'Target.receivedMessageFromTarget', listener: (event: TargetMessage) => void): unknown;
  off(event: 'Target.receivedMessageFromTarget', listener: (event: TargetMessage) => void): unknown;
}

export interface PageHost {
  isConnected(): boolean;
  newBrowserCDPSession(): Promise<PageLink>;
  once(event: 'disconnected', listener: () => void): unknown;
  close(): Promise<void>;
}

interface Grant {
  url: URL;
  browser: PageHost;
  cdp: PageLink;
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

export function shareable(address: string): boolean {
  try {
    approvedUrl(address);
    return true;
  } catch {
    return false;
  }
}

// Check the live address in the same isolated-world evaluation that reads the text.
// It runs inside the page, where the unit tests cannot measure it; the Codex end-to-end test covers it.
/* c8 ignore start */
function extractText(address: string): PageText | 'pending' | 'redirected' {
  if (location.href === 'about:blank') return 'pending';
  if (location.href !== address) return 'redirected';
  const body = document.querySelector('body');
  if (document.readyState === 'loading' || body === null) return 'pending';
  const parts: string[] = [];
  let remaining = 16_000;
  const excluded =
    'script,style,noscript,template,input,textarea,select,button,[contenteditable],[hidden],[inert],[aria-hidden="true"],' +
    '[role="textbox"],[role="searchbox"],[role="combobox"],[role="listbox"],[role="option"],[role="button"],' +
    '[role="slider"],[role="spinbutton"],[role="switch"],[role="checkbox"],[role="radio"]';
  const redactions = new WeakMap<Element, boolean>();
  function redacted(element: Element): boolean {
    const known = redactions.get(element);
    if (known !== undefined) return known;
    const style = getComputedStyle(element);
    const hidden =
      style.getPropertyValue('-webkit-text-security') !== 'none' ||
      style.filter !== 'none' ||
      style.maskImage !== 'none' ||
      style.clipPath !== 'none' ||
      (element.parentElement !== null && redacted(element.parentElement));
    redactions.set(element, hidden);
    return hidden;
  }
  const range = document.createRange();
  if (document.designMode.toLowerCase() !== 'on') {
    const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let i = 0; i < 20_000 && remaining > 0; i++) {
      const node = nodes.nextNode();
      if (!node) break;
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest(excluded) ||
        !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        redacted(parent)
      )
        continue;
      const fill = getComputedStyle(parent).getPropertyValue('-webkit-text-fill-color');
      if (fill === 'transparent' || (fill.startsWith('rgba(') && fill.endsWith(', 0)'))) continue;
      range.selectNodeContents(node);
      if (![...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) continue;
      const line = (node.textContent ?? '').slice(0, remaining).replace(/\s+/g, ' ').trim();
      if (line !== '') {
        parts.push(line);
        remaining -= line.length + 1;
      }
    }
  }
  return { title: document.title.slice(0, 512), text: parts.join('\n') };
}
/* c8 ignore stop */

interface Reply {
  id?: number;
  error?: { message: string };
  result?: Record<string, unknown>;
}

interface LifecycleEvent {
  method?: string;
  params?: { frameId?: string; name?: string; url?: string; frame?: { id: string; url: string; urlFragment?: string } };
}

function trackPage(cdp: PageLink, sessionId: string, address: string) {
  const idleFrames = new Set<string>();
  const redirectedFrames = new Set<string>();
  const track = (event: TargetMessage): void => {
    if (event.sessionId !== sessionId) return;
    const { method, params } = JSON.parse(event.message) as LifecycleEvent;
    if (method === 'Page.frameNavigated' && params?.frame !== undefined) {
      const frame = params.frame;
      const url = frame.url + (frame.urlFragment ?? '');
      if (url !== 'about:blank' && url !== address) redirectedFrames.add(frame.id);
    }
    if (params?.frameId === undefined) return;
    if (method === 'Page.navigatedWithinDocument' && params.url !== address) redirectedFrames.add(params.frameId);
    if (method === 'Page.lifecycleEvent') {
      if (params.name === 'init') idleFrames.delete(params.frameId);
      if (params.name === 'networkIdle') idleFrames.add(params.frameId);
    }
  };
  cdp.on('Target.receivedMessageFromTarget', track);
  return {
    idleFrames,
    redirectedFrames,
    stop: (): void => {
      cdp.off('Target.receivedMessageFromTarget', track);
    },
  };
}

function targetCommands(cdp: PageLink, sessionId: string, signal: AbortSignal) {
  let sequence = 0;
  return async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    signal.throwIfAborted();
    const id = ++sequence;
    let resolveReply: (reply: Reply) => void;
    const response = new Promise<Reply>((resolve) => {
      resolveReply = resolve;
    });
    const receive = (event: TargetMessage): void => {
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
  // No abort signal: the returned ID is needed to close the tab even if sharing is revoked meanwhile.
  const { targetId } = await cdp.send(
    'Target.createTarget',
    { url: 'about:blank', background: true },
    { timeout: READ_TIMEOUT_MS },
  );
  let network: ReturnType<typeof trackPage> | undefined;
  try {
    signal.throwIfAborted();
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false }, { signal });
    const command = targetCommands(cdp, sessionId, signal);
    network = trackPage(cdp, sessionId, url.href);
    await command('Network.enable', {});
    await command('Network.setCacheDisabled', { cacheDisabled: true });
    await command('Page.enable', {});
    await command('Page.setLifecycleEventsEnabled', { enabled: true });
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });
    const nav = await command('Page.navigate', { url: url.href });
    const frameId = nav.frameId;
    if (typeof nav.errorText === 'string' || nav.isDownload === true || typeof frameId !== 'string') {
      throw new Error('keela could not open the shared page.');
    }

    const expression = `(${extractText.toString()})(${JSON.stringify(url.href)})`;
    let text: string | undefined;
    let changedAt = 0;
    let firstReadAt: number | undefined;
    for (;;) {
      signal.throwIfAborted();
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
        if (evaluated.exceptionDetails !== undefined) throw new Error('keela could not read the shared page.');
        value = (evaluated.result as { value?: unknown }).value;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/context.*(destroyed|not found)|cannot find context|no frame with given id/i.test(error.message)
        )
          throw error;
      }
      if (value === 'redirected' || network.redirectedFrames.has(frameId)) throw new Error(CHANGED_PAGE);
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

export class SharedPageReader {
  private grant: Grant | undefined;
  private generation = 0;

  constructor(private readonly connect: (address: string) => Promise<PageHost>) {}

  get enabled(): boolean {
    return this.grant?.browser.isConnected() === true;
  }

  async enable(input: string): Promise<void> {
    const url = approvedUrl(input);
    const generation = ++this.generation;
    await this.release();
    if (generation !== this.generation) throw new Error('Page sharing was canceled.');
    const browser = await this.connect(url.href);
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
    if (!grant) throw new Error('Share a page in browserclaw keela first.');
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
    // Close the owned hidden view immediately, including while its creation or debugger attachment is still pending.
    const disconnected = Promise.all([Promise.allSettled([grant.pending]), grant.browser.close()]);
    const patience = new AbortController();
    try {
      await Promise.race([disconnected, delay(CLEANUP_TIMEOUT_MS, undefined, { signal: patience.signal })]);
    } finally {
      patience.abort();
    }
  }
}

// Render invisible formatting controls explicitly in both the preview and the shared copy.
export function previewText(page: PageText): PageText {
  const visible = (value: string): string =>
    value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (character) =>
      character === '\n'
        ? character
        : character
            .split('')
            .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
            .join(''),
    );
  return { title: visible(page.title).slice(0, 512), text: visible(page.text).slice(0, 16_000) };
}
