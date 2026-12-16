import { isDeepStrictEqual } from 'node:util';
import { isAgentAddress } from '../shared/address';
import { discoveryTarget, MAX_CDP_MESSAGE_BYTES, MAX_CDP_REPLY_BYTES } from './chrome-transport';
import type { ChromeSession, ChromeTransport } from './chrome-transport';

type Message = Record<string, unknown>;

export interface DebuggerLink {
  close(): void;
  send(method: string, params?: Message, sessionId?: string): Promise<unknown>;
  onEvent(listener: (method: string, params: unknown, sessionId: string) => void): void;
  onClose(listener: () => void): void;
}

export interface PageGuard {
  onRequest(listener: (request: Message) => void): void;
  decide(requestId: string, allowed: boolean): void;
  close(): void;
}

export interface Bounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AgentTabs {
  list(): string[];
  open(url: string, background: boolean): string;
  close(targetId: string): void;
  show(targetId: string): void;
  bounds(): Bounds;
  onOpened(listener: (targetId: string, openedByPage?: PageGuard) => void): void;
  onClosed(listener: (targetId: string) => void): void;
}

interface Client {
  pending: number;
  root: string;
  message(text: string): void;
  ended(): void;
  browsers: Map<string, BrowserSession>;
}

interface BrowserSession {
  id: string;
  parent: BrowserSession | undefined;
  client: Client;
  autoAttach: boolean;
  pausesNewTabs: boolean;
  pausesDocuments: boolean;
  discover: boolean;
  attaching: Map<string, Promise<string>>;
}

interface Popup {
  targetId: string;
  guard: PageGuard;
  announcing: boolean;
  waiting: Set<string>;
  queued: Message[];
}

interface Decision {
  id: string;
  popup: Popup;
  requestId: string;
  deciding: Set<BrowserSession>;
}

interface SessionOwner {
  client: Client;
  tab: string;
  parent?: string;
}

interface TabSession {
  client: Client;
  targetId: string;
  browser: BrowserSession | undefined;
  autoAttachments: BrowserSession['attaching'] | undefined;
}

interface CommandId {
  session: string;
  id: number;
  method: string;
}

interface PendingCommand extends CommandId {
  wrapped: boolean;
  finish(failed: boolean): boolean;
  abandon(): void;
}

class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const BROWSER_TARGET = {
  targetId: 'browserclaw',
  type: 'browser',
  title: '',
  url: '',
  attached: true,
  canAccessOpener: false,
};

const MAX_BROWSER_SESSIONS = 8;
const MAX_CLIENT_DEBUGGERS = 128;
const MAX_DEBUGGERS = 256;
const COMMAND_LIMITS = { perClient: 64, total: 128, bytes: 2 * MAX_CDP_MESSAGE_BYTES };
const PROGRESS_BYTES = 64 * 1024;
const WINDOW_COMMANDS = new Set(['Browser.getVersion', 'Target.getTargets', 'Target.createTarget']);
const PROGRESS_COMMANDS = new Set([
  'Fetch.continueRequest',
  'Fetch.failRequest',
  'Fetch.disable',
  'Runtime.runIfWaitingForDebugger',
  'Target.detachFromTarget',
  'Page.handleJavaScriptDialog',
  'Page.stopLoading',
  'Page.screencastFrameAck',
]);
const NO_GPU_DETAILS = {
  devices: [],
  driverBugWorkarounds: [],
  videoDecoding: [],
  videoEncoding: [],
  imageDecoding: [],
};
const DOCUMENT_REQUESTS = { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] };
const TAB_REQUESTS = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] };
// Only these tab-scoped debugger operations are part of the agent interface. Other
// CDP commands can read host files, inspect the whole browser, or export profile data.
const TAB_COMMANDS = new Set([
  'Accessibility.enable',
  'Accessibility.disable',
  'Accessibility.getAXNodeAndAncestors',
  'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
  'Accessibility.queryAXTree',
  'DOM.describeNode',
  'DOM.disable',
  'DOM.discardSearchResults',
  'DOM.enable',
  'DOM.getBoxModel',
  'DOM.getContentQuads',
  'DOM.getDocument',
  'DOM.getFrameOwner',
  'DOM.getSearchResults',
  'DOM.performSearch',
  'DOM.pushNodesByBackendIdsToFrontend',
  'DOM.requestNode',
  'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.setAttributeValue',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setDefaultBackgroundColorOverride',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setFocusEmulationEnabled',
  'Emulation.setLocaleOverride',
  'Emulation.setTimezoneOverride',
  'Emulation.setTouchEmulationEnabled',
  'Fetch.disable',
  'Fetch.failRequest',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.insertText',
  'Inspector.enable',
  'Log.enable',
  'Network.disable',
  'Network.enable',
  'Network.getResponseBody',
  'Network.setCacheDisabled',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.bringToFront',
  'Page.captureScreenshot',
  'Page.close',
  'Page.disable',
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Page.handleJavaScriptDialog',
  'Page.navigateToHistoryEntry',
  'Page.reload',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Page.screencastFrameAck',
  'Page.setInterceptFileChooserDialog',
  'Page.setLifecycleEventsEnabled',
  'Page.startScreencast',
  'Page.stopLoading',
  'Page.stopScreencast',
  'Runtime.addBinding',
  'Runtime.callFunctionOn',
  'Runtime.disable',
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.getProperties',
  'Runtime.releaseObject',
  'Runtime.releaseObjectGroup',
  'Runtime.runIfWaitingForDebugger',
]);
const NETWORK_EVENTS = new Set([
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.requestServedFromCache',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Network.dataReceived',
  'Fetch.requestPaused',
]);
const PUBLIC_HEADERS = new Set(['content-type', 'content-length', 'location', 'cache-control']);
const CHILD_TARGETS = [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }];

function record(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A CDP network event can carry a complete cookie object as well as several copies of
// the raw request or response headers. Use the same filter for redirects and frames.
function networkDetails(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(networkDetails);
  if (!record(value)) return value;
  const result: Message = {};
  for (const [key, field] of Object.entries(value)) {
    if (/cookie/i.test(key)) {
      if (Array.isArray(field)) result[key] = [];
    } else if (/headersText$/i.test(key) || key === 'postData' || key === 'postDataEntries') {
      continue;
    } else if (/headers$/i.test(key)) {
      result[key] = Array.isArray(field)
        ? field.filter(
            (entry: unknown) =>
              record(entry) && typeof entry.name === 'string' && PUBLIC_HEADERS.has(entry.name.toLowerCase()),
          )
        : Object.fromEntries(
            Object.entries(record(field) ? field : {}).filter(([name]) => PUBLIC_HEADERS.has(name.toLowerCase())),
          );
    } else {
      result[key] = networkDetails(field);
    }
  }
  return result;
}

function encodeMessage(message: Message): string {
  let remaining = MAX_CDP_REPLY_BYTES;
  const json = JSON.stringify(message, (key: string, value: unknown) => {
    remaining -= key.length + (typeof value === 'string' ? value.length : 1) + 1;
    if (remaining < 0) throw new Error('Chrome message is too large.');
    return value;
  });
  if (Buffer.byteLength(json) > MAX_CDP_REPLY_BYTES) throw new Error('Chrome message is too large.');
  return json;
}

function documentAddress(input: unknown): string {
  if (typeof input !== 'string' || !isAgentAddress(input))
    throw new ProtocolError(-32602, 'The agent can open only web pages.');
  return input;
}

const EDIT_KEYS: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Escape: 27,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  PageUp: 33,
  PageDown: 34,
  Meta: 91,
};
const OWN_MODIFIER: Record<string, number> = { Control: 2, Meta: 4 };
const SYMBOL_KEYS = new Map<string, number>([
  ...')!@#$%^&*('.split('').map((key, digit) => [key, 48 + digit] as const),
  ...Object.entries({
    ';:': 186,
    '=+': 187,
    ',<': 188,
    '-_': 189,
    '.>': 190,
    '/?': 191,
    '`~': 192,
    '[{': 219,
    '\\|': 220,
    ']}': 221,
    '\'"': 222,
  }).flatMap(([keys, code]) => keys.split('').map((key) => [key, code] as const)),
]);
const KEY_DETAILS = ['code', 'location', 'autoRepeat', 'isKeypad', 'text', 'unmodifiedText'];

function editingKey(params: Message): Message {
  const { key, type } = params;
  const modifiers = params.modifiers ?? 0;
  const selectAll = (key === 'a' || key === 'A') && (modifiers === 2 || modifiers === 4);
  if (
    typeof key !== 'string' ||
    !(modifiers === 0 || modifiers === 8 || modifiers === OWN_MODIFIER[key] || selectAll) ||
    (key === 'Delete' && modifiers === 8)
  ) {
    throw new ProtocolError(-32602, 'The agent can send ordinary text and navigation keys only.');
  }
  let virtualKey = EDIT_KEYS[key];
  if (!Object.hasOwn(EDIT_KEYS, key)) {
    if (!/^[^\u0000-\u001f\u007f-\u009f]$/u.test(key)) throw new ProtocolError(-32602, 'Unsupported editing key.');
    virtualKey = /^[A-Za-z0-9 ]$/.test(key) ? key.toUpperCase().charCodeAt(0) : (SYMBOL_KEYS.get(key) ?? 0);
  }
  const details = KEY_DETAILS.filter((name) => params[name] !== undefined).map((name): [string, unknown] => [
    name,
    params[name],
  ]);
  const commands = selectAll && type !== 'keyUp' ? { commands: ['selectAll'] } : {};
  return { key, type, modifiers, windowsVirtualKeyCode: virtualKey, ...Object.fromEntries(details), ...commands };
}

function documentsOnly(params: Message): boolean {
  const { patterns } = params;
  return (
    params.handleAuthRequests !== true &&
    Array.isArray(patterns) &&
    patterns.length > 0 &&
    patterns.every(
      (pattern) =>
        record(pattern) &&
        (pattern.urlPattern ?? '*') === '*' &&
        pattern.resourceType === 'Document' &&
        (pattern.requestStage ?? 'Request') === 'Request',
    )
  );
}

const unknownMethod = (method: string): ProtocolError => new ProtocolError(-32601, `'${method}' wasn't found`);

function wrapped(message: unknown): Message & { method: string; id: number } {
  let command: unknown;
  try {
    command = JSON.parse(typeof message === 'string' ? message : '');
  } catch {
    command = undefined;
  }
  if (
    !record(command) ||
    typeof command.method !== 'string' ||
    typeof command.id !== 'number' ||
    !Number.isSafeInteger(command.id)
  ) {
    throw new ProtocolError(-32602, 'The message for the target must hold one command.');
  }
  return { ...command, method: command.method, id: command.id };
}
const unknownSession = (): ProtocolError => new ProtocolError(-32001, 'Session not found.');

export class TabTransport implements ChromeTransport {
  private readonly clients = new Set<Client>();
  private readonly owners = new Map<string, SessionOwner>();
  private readonly native = new Map<string, { client: Client; parent?: string }>();
  private readonly attaching = new Set<{ client: Client; parent: string | undefined }>();
  private readonly tabSessions = new Map<string, TabSession>();
  private readonly announced = new Map<string, Promise<void>>();
  private readonly popups = new Map<string, Popup>();
  private readonly decisions = new Map<string, Decision>();
  private inFlightBytes = 0;
  private readonly pending = new Set<PendingCommand>();
  private sequence = 0;
  private failure: Error | undefined;

  constructor(
    private readonly link: DebuggerLink,
    private readonly tabs: AgentTabs,
    private readonly commandLimits = COMMAND_LIMITS,
  ) {
    link.onEvent((method, params, sessionId) => {
      try {
        this.event(method, params, sessionId);
      } catch {
        const owner = this.owners.get(sessionId);
        if (owner !== undefined) {
          const tab = this.tabSessions.get(owner.tab);
          if (tab?.browser === undefined) this.end(owner.client);
          else {
            this.detach(owner.tab);
            this.emit(tab.browser, 'Target.detachedFromTarget', { sessionId: owner.tab, targetId: tab.targetId });
          }
        }
      }
    });
    tabs.onOpened((targetId, openedByPage) => {
      const popup = openedByPage === undefined ? undefined : this.hold(targetId, openedByPage);
      void this.announce(targetId).then(() => {
        if (popup === undefined) return;
        popup.announcing = false;
        this.settle(popup);
      });
    });
    link.onClose(() => {
      this.close();
    });
    tabs.onClosed((targetId) => {
      this.retire(targetId);
    });
  }

  close(error = new Error('The agent window closed.')): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.owners.clear();
    this.native.clear();
    this.attaching.clear();
    this.tabSessions.clear();
    this.unguardAll();
    const clients = [...this.clients];
    this.clients.clear();
    for (const command of this.pending) command.abandon();
    for (const client of clients) client.ended();
  }

  async query(method: 'Browser.getVersion' | 'Target.getTargets'): Promise<Message> {
    if (this.failure !== undefined) throw this.failure;
    if (method === 'Target.getTargets') return { targetInfos: await this.targets() };
    const version = await this.link.send(method);
    if (!record(version)) throw new Error('Chrome did not report its version.');
    return version;
  }

  async connect(onMessage: (text: string) => void, onClose: () => void, targetId?: string): Promise<ChromeSession> {
    if (this.failure !== undefined) throw this.failure;
    const client: Client = {
      pending: 0,
      root: '',
      message: onMessage,
      ended: onClose,
      browsers: new Map(),
    };
    if (targetId === undefined) {
      const browser = this.browserSession(client, undefined);
      client.root = browser.id;
    } else {
      client.root = await this.attach(client, this.allowed(targetId), undefined);
    }
    this.clients.add(client);
    return {
      send: (text) => {
        this.receive(client, text);
      },
      close: () => {
        this.disconnect(client);
      },
    };
  }

  private disconnect(client: Client): void {
    if (!this.clients.delete(client)) return;
    for (const browser of client.browsers.values()) this.stopPausingDocuments(browser);
    for (const [sessionId, session] of this.tabSessions) if (session.client === client) this.detach(sessionId);
    for (const [sessionId, owner] of this.owners) if (owner.client === client) this.owners.delete(sessionId);
    client.browsers.clear();
  }

  private detach(sessionId: string): void {
    this.forget(sessionId);
    this.detachNative(sessionId);
  }

  private detachNative(sessionId: string, parent?: string, retry = true): void {
    const tracked = this.native.has(sessionId);
    void this.link.send('Target.detachFromTarget', { sessionId }, parent).then(
      () => {
        this.releaseNative(sessionId);
      },
      (error: unknown) => {
        if (error instanceof Error && /session.*not found|no session|target closed/i.test(error.message)) {
          this.releaseNative(sessionId);
        } else if (this.failure === undefined && (!tracked || this.native.has(sessionId))) {
          if (retry) this.detachNative(sessionId, parent, false);
          else {
            this.close(new Error('The agent debugger could not release a session. Reopen the agent window.'));
            this.link.close();
          }
        }
      },
    );
  }

  private requireCapacity(client: Client, pending: boolean): void {
    let local = 0;
    for (const session of this.native.values()) if (session.client === client) local++;
    if (pending) for (const request of this.attaching) if (request.client === client) local++;
    if (local >= MAX_CLIENT_DEBUGGERS || this.native.size + (pending ? this.attaching.size : 0) >= MAX_DEBUGGERS) {
      throw new ProtocolError(-32000, 'Too many debugger sessions.');
    }
  }

  private trackNative(sessionId: string, client: Client, parent?: string): void {
    if (this.native.has(sessionId)) return;
    this.requireCapacity(client, false);
    this.native.set(sessionId, parent === undefined ? { client } : { client, parent });
  }

  private releaseNative(sessionId: string): void {
    this.native.delete(sessionId);
    this.owners.delete(sessionId);
    for (const request of this.attaching) if (request.parent === sessionId) this.attaching.delete(request);
    for (const command of this.pending)
      if (command.session === sessionId && (command.wrapped || !WINDOW_COMMANDS.has(command.method))) command.abandon();
    for (const [child, session] of this.native) {
      if (session.parent === sessionId) this.releaseNative(child);
    }
  }

  private async attachNative(client: Client, params: Message, parent?: string): Promise<string> {
    this.requireCapacity(client, true);
    const request = { client, parent };
    this.attaching.add(request);
    try {
      const reply = await this.link.send('Target.attachToTarget', params, parent);
      if (this.failure !== undefined) throw this.failure;
      const sessionId = record(reply) ? reply.sessionId : undefined;
      if (typeof sessionId !== 'string') throw new Error('Chrome did not return a debugging session.');
      try {
        this.trackNative(sessionId, client, parent);
        if (parent !== undefined) {
          const owner = this.owners.get(parent);
          if (owner?.client !== client || !this.attaching.has(request)) throw unknownSession();
          this.owners.set(sessionId, { client, tab: owner.tab, parent });
        }
        return sessionId;
      } catch (error) {
        this.detachNative(sessionId, parent);
        throw error;
      }
    } finally {
      this.attaching.delete(request);
    }
  }

  private browserSession(client: Client, parent: BrowserSession | undefined): BrowserSession {
    if (client.browsers.size >= MAX_BROWSER_SESSIONS) throw new ProtocolError(-32000, 'Too many browser sessions.');
    const browser: BrowserSession = {
      id: 'browserclaw-browser-' + String(++this.sequence),
      parent,
      client,
      autoAttach: false,
      pausesNewTabs: false,
      pausesDocuments: false,
      discover: false,
      attaching: new Map(),
    };
    client.browsers.set(browser.id, browser);
    return browser;
  }

  private allowed(targetId: unknown): string {
    if (typeof targetId !== 'string' || !this.tabs.list().includes(targetId)) {
      throw new ProtocolError(-32602, 'No target with given id found');
    }
    return targetId;
  }

  private async targets(filter?: unknown): Promise<Message[]> {
    const reply = await this.link.send('Target.getTargets', Array.isArray(filter) ? { filter } : {});
    const infos = record(reply) && Array.isArray(reply.targetInfos) ? reply.targetInfos : [];
    const known = new Map<string, Message>();
    for (const info of infos) if (record(info) && typeof info.targetId === 'string') known.set(info.targetId, info);
    return this.tabs
      .list()
      .map((targetId) => discoveryTarget(known.get(targetId)))
      .filter((info) => info !== undefined);
  }

  private async targetInfo(targetId: string): Promise<Message> {
    const reply = await this.link.send('Target.getTargetInfo', { targetId });
    const info = record(reply) && record(reply.targetInfo) ? discoveryTarget(reply.targetInfo) : undefined;
    if (info === undefined) throw new Error('Chrome did not describe the tab.');
    return info;
  }

  private end(client: Client): void {
    this.disconnect(client);
    client.ended();
  }

  private send(client: Client, message: Message, oversized?: Message): void {
    if (!this.clients.has(client)) return;
    try {
      client.message(encodeMessage(message));
    } catch {
      if (oversized === undefined) this.end(client);
      else this.send(client, oversized);
    }
  }

  private emit(browser: BrowserSession, method: string, params: Message): void {
    const { client } = browser;
    this.send(client, { method, params, ...(browser.id === client.root ? {} : { sessionId: browser.id }) });
  }

  private async attach(
    client: Client,
    targetId: string,
    browser: BrowserSession | undefined,
    autoAttachments?: BrowserSession['attaching'],
  ): Promise<string> {
    const sessionId = await this.attachNative(client, { targetId, flatten: true });
    this.tabSessions.set(sessionId, { client, targetId, browser, autoAttachments });
    this.owners.set(sessionId, { client, tab: sessionId });
    if (browser === undefined) return sessionId;
    try {
      if (!client.browsers.has(browser.id) || (autoAttachments !== undefined && browser.attaching !== autoAttachments))
        throw unknownSession();
      const targetInfo = await this.targetInfo(targetId);
      if (!this.tabSessions.has(sessionId)) throw unknownSession();
      this.allowed(targetId);
      const popup = this.popups.get(targetId);
      const waits = autoAttachments !== undefined && browser.pausesNewTabs && popup?.announcing === true;
      if (waits) popup.waiting.add(sessionId);
      this.emit(browser, 'Target.attachedToTarget', {
        sessionId,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: waits,
      });
      return sessionId;
    } catch (error) {
      if (this.tabSessions.has(sessionId)) this.detach(sessionId);
      throw error;
    }
  }

  private autoAttach(browser: BrowserSession, targetId: string): Promise<string> {
    const attachments = browser.attaching;
    const current = attachments.get(targetId);
    if (current !== undefined) return current;
    const pending = this.attach(browser.client, targetId, browser, attachments).catch((error: unknown) => {
      if (attachments.get(targetId) === pending) attachments.delete(targetId);
      throw error;
    });
    attachments.set(targetId, pending);
    return pending;
  }

  private async attachExisting(browser: BrowserSession, targetId: string, retry = true): Promise<void> {
    const attachments = browser.attaching;
    try {
      await this.autoAttach(browser, targetId);
    } catch (error) {
      if (
        browser.attaching !== attachments ||
        !this.clients.has(browser.client) ||
        !this.tabs.list().includes(targetId)
      )
        return;
      if (!retry || error instanceof ProtocolError) {
        if (browser.pausesNewTabs && this.popups.has(targetId)) this.tabs.close(targetId);
        throw error;
      }
      await this.attachExisting(browser, targetId, false);
    }
  }

  private sessions(): BrowserSession[] {
    return [...this.clients].flatMap((client) => [...client.browsers.values()]);
  }

  private announce(targetId: string): Promise<void> {
    let announcing = this.announced.get(targetId);
    if (announcing === undefined) {
      const work = this.sessions().map(async (browser) => {
        if (browser.discover) {
          const targetInfo = await this.targetInfo(targetId).catch(() => undefined);
          if (targetInfo !== undefined) this.emit(browser, 'Target.targetCreated', { targetInfo });
        }
        if (browser.autoAttach) {
          const session = await this.autoAttach(browser, targetId).catch(() => undefined);
          if (session === undefined && browser.pausesNewTabs && this.popups.has(targetId)) this.tabs.close(targetId);
        }
      });
      announcing = Promise.all(work).then(() => undefined);
      this.announced.set(targetId, announcing);
    }
    return announcing;
  }

  private hold(targetId: string, guard: PageGuard): Popup {
    const popup: Popup = { targetId, guard, announcing: true, waiting: new Set(), queued: [] };
    this.popups.set(targetId, popup);
    guard.onRequest((params) => {
      if (this.popups.get(targetId) === popup) this.paused(popup, params);
    });
    return popup;
  }

  private paused(popup: Popup, params: Message): void {
    if (popup.announcing || popup.waiting.size > 0) popup.queued.push(params);
    else this.offer(popup, params);
  }

  private settle(popup: Popup): void {
    if (popup.announcing || popup.waiting.size > 0) return;
    for (const params of popup.queued.splice(0)) this.offer(popup, params);
  }

  private resumed(sessionId: string, authorized: boolean): void {
    for (const popup of this.popups.values()) {
      if (!popup.waiting.delete(sessionId)) continue;
      if (authorized) this.settle(popup);
      else this.tabs.close(popup.targetId);
    }
  }

  private offer(popup: Popup, params: Message): void {
    const { requestId, redirectedRequestId } = params;
    if (typeof requestId !== 'string') return;
    const deciding = new Set(this.sessions().filter((browser) => browser.pausesDocuments));
    if (deciding.size === 0) {
      popup.guard.decide(requestId, false);
      return;
    }
    const scoped = (real: string): string => `${popup.targetId}/${real}`;
    const id = scoped(requestId);
    this.decisions.set(id, { id, popup, requestId, deciding });
    const redirected =
      typeof redirectedRequestId === 'string' ? { redirectedRequestId: scoped(redirectedRequestId) } : {};
    const details = networkDetails(params) as Message;
    for (const browser of deciding)
      this.emit(browser, 'Fetch.requestPaused', { ...details, requestId: id, ...redirected });
  }

  private decision(browser: BrowserSession, requestId: unknown): Decision {
    const decision = typeof requestId === 'string' ? this.decisions.get(requestId) : undefined;
    if (decision?.deciding.has(browser) !== true) throw new ProtocolError(-32602, 'Invalid InterceptionId.');
    return decision;
  }

  private conclude(decision: Decision, allowed: boolean): void {
    this.decisions.delete(decision.id);
    decision.popup.guard.decide(decision.requestId, allowed);
  }

  private stopPausingDocuments(browser: BrowserSession): void {
    if (!browser.pausesDocuments) return;
    browser.pausesDocuments = false;
    for (const popup of this.popups.values()) {
      for (const request of popup.queued.splice(0)) {
        if (typeof request.requestId === 'string') popup.guard.decide(request.requestId, false);
      }
    }
    for (const decision of this.decisions.values()) {
      if (decision.deciding.has(browser)) this.conclude(decision, false);
    }
  }

  private unguard(popup: Popup): void {
    if (this.popups.get(popup.targetId) === popup) this.popups.delete(popup.targetId);
    for (const decision of [...this.decisions.values()]) {
      if (decision.popup === popup) this.decisions.delete(decision.id);
    }
    popup.guard.close();
  }

  private unguardAll(): void {
    for (const popup of [...this.popups.values()]) this.unguard(popup);
  }

  private retire(targetId: string): void {
    this.announced.delete(targetId);
    const popup = this.popups.get(targetId);
    if (popup !== undefined) this.unguard(popup);
    for (const browser of this.sessions()) {
      browser.attaching.delete(targetId);
      if (browser.discover) this.emit(browser, 'Target.targetDestroyed', { targetId });
    }
  }

  private forget(tabSession: string): void {
    const session = this.tabSessions.get(tabSession);
    session?.autoAttachments?.delete(session.targetId);
    this.tabSessions.delete(tabSession);
    this.resumed(tabSession, false);
    for (const [sessionId, owner] of this.owners) if (owner.tab === tabSession) this.owners.delete(sessionId);
  }

  private event(method: string, params: unknown, sessionId: string): void {
    if (sessionId === '') {
      if (method === 'Target.detachedFromTarget' && record(params)) this.detached(params);
      return;
    }
    const owner = this.owners.get(sessionId);
    if (owner === undefined) return;
    const { client } = owner;
    const details = this.eventDetails(sessionId, owner, method, params);
    if (details !== undefined && this.clients.has(client))
      client.message(encodeMessage({ method, params: details, ...(sessionId === client.root ? {} : { sessionId }) }));
  }

  private eventDetails(parent: string, owner: SessionOwner, method: string, params: unknown): unknown {
    if (method.startsWith('Network.') || method.startsWith('Fetch.')) {
      return NETWORK_EVENTS.has(method) ? networkDetails(params) : undefined;
    }
    if (!record(params) || typeof params.sessionId !== 'string') return params;
    const child = params.sessionId;
    if (method === 'Target.attachedToTarget') {
      try {
        this.trackNative(child, owner.client, parent);
      } catch {
        this.detachNative(child, parent);
        return undefined;
      }
      const info = params.targetInfo;
      const related = record(info) && (info.type === 'iframe' || info.type === 'worker');
      const agentPage = record(info) && info.type === 'page' && this.tabs.list().includes(String(info.targetId));
      const url = record(info) ? info.url : undefined;
      if (
        (!related && !agentPage) ||
        (typeof url === 'string' && url !== '' && !isAgentAddress(url) && !/^blob:https?:\/\//i.test(url))
      ) {
        this.detachNative(child, parent);
        return undefined;
      }
      this.owners.set(child, { client: owner.client, tab: owner.tab, parent });
    } else if (method === 'Target.detachedFromTarget') {
      if (this.native.get(child)?.parent !== parent) return undefined;
      const visible = this.owners.has(child);
      this.releaseNative(child);
      if (!visible) return undefined;
    } else if (method === 'Target.receivedMessageFromTarget') {
      const childOwner = this.owners.get(child);
      if (childOwner?.parent !== parent || typeof params.message !== 'string') return undefined;
      if (params.message.length > MAX_CDP_REPLY_BYTES) throw new Error('Chrome message is too large.');
      const inner = JSON.parse(params.message) as Message;
      if (typeof inner.method === 'string') {
        const details = this.eventDetails(child, childOwner, inner.method, inner.params);
        if (details === undefined) return undefined;
        return { ...params, message: encodeMessage({ ...inner, params: details }) };
      }
      const command = this.pendingCommand(child, inner.id);
      if (command?.wrapped === true) command.finish(inner.error !== undefined);
    }
    return params;
  }

  private detached(params: Message): void {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string') return;
    const session = this.tabSessions.get(sessionId);
    if (session !== undefined) {
      this.forget(sessionId);
      if (session.browser === undefined) this.end(session.client);
    }
    this.releaseNative(sessionId);
    if (session?.browser !== undefined)
      this.emit(session.browser, 'Target.detachedFromTarget', { sessionId, targetId: session.targetId });
  }

  private pendingCommand(session: string, id: unknown): PendingCommand | undefined {
    for (const command of this.pending) if (command.session === session && command.id === id) return command;
    return undefined;
  }

  private owns(client: Client, session: unknown): session is string {
    return typeof session === 'string' && (client.browsers.has(session) || this.owners.get(session)?.client === client);
  }

  private reserve(
    client: Client,
    commands: [CommandId, ...CommandId[]],
    bytes: number,
    abandoned: () => void,
  ): PendingCommand {
    const progress = PROGRESS_COMMANDS.has(commands.at(-1)?.method ?? '');
    if (
      client.pending + commands.length > this.commandLimits.perClient + (progress ? 4 : 0) ||
      this.pending.size + commands.length > this.commandLimits.total + (progress ? 8 : 0) ||
      this.inFlightBytes + bytes > this.commandLimits.bytes + (progress ? PROGRESS_BYTES : 0)
    )
      throw new ProtocolError(-32000, 'Too many outstanding browser commands.');

    if (commands.some(({ session, id }) => this.pendingCommand(session, id) !== undefined))
      throw new ProtocolError(-32602, 'This session already has a command with that ID.');
    this.inFlightBytes += bytes;
    client.pending += commands.length;
    let remaining = commands.length;
    const entries: PendingCommand[] = [];
    const track = (command: CommandId): PendingCommand => {
      const index = entries.length;
      const entry: PendingCommand = {
        ...command,
        wrapped: index !== 0,
        finish: (failed) => {
          if (!this.pending.delete(entry)) return false;
          client.pending--;
          if (--remaining === 0) this.inFlightBytes -= bytes;
          if (failed) for (const nested of entries.slice(index + 1)) nested.finish(false);
          return true;
        },
        abandon: () => {
          if (entry.finish(true) && !entry.wrapped) abandoned();
        },
      };
      entries.push(entry);
      this.pending.add(entry);
      return entry;
    };
    const first = track(commands[0]);
    for (const nested of commands.slice(1)) track(nested);
    return first;
  }

  private receive(client: Client, text: string): void {
    if (!this.clients.has(client)) throw new Error('The Chrome session is closed.');
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_CDP_MESSAGE_BYTES) throw new Error('Chrome message is too large.');
    if (this.inFlightBytes + bytes > this.commandLimits.bytes + PROGRESS_BYTES)
      throw new Error('Too many outstanding browser commands.');
    const request: unknown = JSON.parse(text);
    if (
      !record(request) ||
      typeof request.id !== 'number' ||
      !Number.isSafeInteger(request.id) ||
      typeof request.method !== 'string'
    )
      throw new Error('Invalid Chrome command.');
    const { id, method } = request;
    const session = request.sessionId ?? client.root;
    const address = session === client.root ? {} : { sessionId: session };
    const params = record(request.params) ? request.params : {};
    const failed = (message: string, code = -32000): Message => ({ id, error: { code, message }, ...address });
    let pending: PendingCommand | undefined;
    const finish = (failed: boolean): boolean =>
      pending === undefined || (pending.finish(failed) && this.owns(client, session));
    const reject = (error: unknown): void => {
      if (finish(true))
        this.send(
          client,
          failed(
            error instanceof Error ? error.message : String(error),
            error instanceof ProtocolError ? error.code : undefined,
          ),
        );
    };
    try {
      if (!this.owns(client, session)) throw unknownSession();
      if (this.pendingCommand(session, id)?.wrapped === false) {
        this.end(client);
        return;
      }
      const commands: [CommandId, ...CommandId[]] = [{ session, id, method }];
      const nested =
        method === 'Target.sendMessageToTarget' && !client.browsers.has(session)
          ? this.screened(method, params, session, commands)
          : undefined;
      pending = this.reserve(client, commands, bytes, () => {
        this.send(client, failed('The session closed before the command finished.'));
      });
      const work =
        nested === undefined ? this.command(client, session, method, params) : this.link.send(method, nested, session);
      void work.then((result) => {
        if (finish(false))
          this.send(client, { id, result: result ?? {}, ...address }, failed('The reply is too large.'));
      }, reject);
    } catch (error) {
      reject(error);
    }
  }

  private async command(client: Client, session: string, method: string, params: Message): Promise<unknown> {
    const browser = client.browsers.get(session);
    switch (method) {
      case 'Browser.getVersion':
        return this.link.send(method);
      case 'Browser.getWindowForTarget':
        return { windowId: 1, bounds: { ...this.tabs.bounds(), windowState: 'normal' } };
      case 'Browser.getWindowBounds':
        return { bounds: { ...this.tabs.bounds(), windowState: 'normal' } };
      case 'Browser.setWindowBounds':
      case 'Browser.setDownloadBehavior':
      case 'Page.setDownloadBehavior':
        return {};
      case 'Target.getTargets':
        return { targetInfos: await this.targets(params.filter) };
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] };
      case 'Target.createTarget':
        return this.create(params);
      case 'Target.closeTarget':
        this.tabs.close(this.allowed(params.targetId));
        return { success: true };
      case 'Target.activateTarget':
        this.tabs.show(this.allowed(params.targetId));
        return {};
      case 'Page.bringToFront': {
        const tab = this.tabSessions.get(session);
        if (tab === undefined) break;
        this.tabs.show(tab.targetId);
        return {};
      }
    }
    if (browser !== undefined) return this.browserCommand(browser, method, params);
    if (method === 'Target.attachToTarget') {
      const targetId = this.allowed(params.targetId);
      const sessionId = await this.attachNative(client, { targetId, flatten: params.flatten === true }, session);
      return { sessionId };
    }
    if (method === 'Target.getTargetInfo' && params.targetId !== undefined) this.allowed(params.targetId);
    const screened = method === 'Target.getTargetInfo' ? params : this.screened(method, params, session);
    if (method === 'Runtime.runIfWaitingForDebugger') this.resumed(session, true);
    return this.link.send(method, screened, session);
  }

  private screened(method: string, params: Message, parent: string, commands?: CommandId[]): Message {
    if (method === 'Input.dispatchKeyEvent') return editingKey(params);
    if (
      method === 'Input.dispatchMouseEvent' &&
      (params.button === 'middle' || (typeof params.buttons === 'number' && (params.buttons & 4) !== 0))
    ) {
      throw new ProtocolError(-32602, 'The agent cannot use the system selection clipboard.');
    }
    if (method === 'Page.navigate') return { ...params, url: documentAddress(params.url) };
    if (method === 'Page.createIsolatedWorld') return { ...params, grantUniveralAccess: false };
    if (method === 'Target.setAutoAttach') return { ...params, filter: CHILD_TARGETS };
    if (method === 'Network.setBypassServiceWorker' && isDeepStrictEqual(params, { bypass: true })) return params;
    if (method === 'Fetch.enable') {
      if (documentsOnly(params)) return DOCUMENT_REQUESTS;
      if (isDeepStrictEqual(params, TAB_REQUESTS)) return TAB_REQUESTS;
    }
    if (method === 'Fetch.continueRequest') return { requestId: params.requestId };

    if (method === 'Target.sendMessageToTarget' && commands !== undefined) {
      const command = wrapped(params.message);
      const child = params.sessionId;
      if (typeof child !== 'string' || this.owners.get(child)?.parent !== parent || command.sessionId !== undefined) {
        throw unknownSession();
      }
      commands.push({ session: child, id: command.id, method: command.method });
      const inner = this.screened(command.method, record(command.params) ? command.params : {}, child, commands);
      return { sessionId: child, message: JSON.stringify({ id: command.id, method: command.method, params: inner }) };
    }
    if (method === 'Target.detachFromTarget') {
      if (typeof params.sessionId !== 'string' || this.owners.get(params.sessionId)?.parent !== parent)
        throw unknownSession();
      return { sessionId: params.sessionId };
    }
    if (!TAB_COMMANDS.has(method)) throw unknownMethod(method);
    return params;
  }

  private async create(params: Message): Promise<Message> {
    const url = typeof params.url === 'string' && params.url !== '' ? params.url : 'about:blank';
    const targetId = this.tabs.open(documentAddress(url), params.background === true);
    await this.announce(targetId);
    return { targetId };
  }

  private async browserCommand(browser: BrowserSession, method: string, params: Message): Promise<unknown> {
    const { client } = browser;
    switch (method) {
      case 'Target.getTargetInfo':
        if (params.targetId === undefined || params.targetId === BROWSER_TARGET.targetId) {
          return { targetInfo: BROWSER_TARGET };
        }
        return { targetInfo: await this.targetInfo(this.allowed(params.targetId)) };
      case 'SystemInfo.getInfo':
        return { gpu: NO_GPU_DETAILS, modelName: '', modelVersion: '', commandLine: '' };
      case 'Target.setDiscoverTargets':
        browser.discover = params.discover === true;
        if (browser.discover) {
          for (const targetInfo of await this.targets()) this.emit(browser, 'Target.targetCreated', { targetInfo });
        }
        return {};
      case 'Target.setAutoAttach':
        browser.autoAttach = params.autoAttach === true;
        browser.pausesNewTabs = browser.autoAttach && params.waitForDebuggerOnStart === true;
        if (browser.autoAttach) {
          const results = await Promise.allSettled(
            this.tabs.list().map((targetId) => this.attachExisting(browser, targetId)),
          );
          const first = results[0];
          if (first?.status === 'rejected' && results.every((result) => result.status === 'rejected'))
            throw first.reason;
        } else {
          this.release(browser, false);
        }
        return {};
      case 'Target.attachToTarget': {
        const targetId = this.allowed(params.targetId);
        if (params.flatten !== true)
          throw new ProtocolError(-32602, 'browserclaw desktop supports flattened sessions only.');
        return { sessionId: await this.attach(client, targetId, browser) };
      }
      case 'Target.attachToBrowserTarget': {
        const child = this.browserSession(client, browser);
        this.emit(browser, 'Target.attachedToTarget', {
          sessionId: child.id,
          targetInfo: BROWSER_TARGET,
          waitingForDebugger: false,
        });
        return { sessionId: child.id };
      }
      case 'Target.detachFromTarget': {
        const sessionId = params.sessionId;
        const child = typeof sessionId === 'string' ? client.browsers.get(sessionId) : undefined;
        if (child?.parent !== undefined) {
          this.removeBrowser(child, child.parent);
          return {};
        }
        if (typeof sessionId !== 'string' || this.tabSessions.get(sessionId)?.client !== client) {
          throw new ProtocolError(-32602, 'No session with given id');
        }
        await this.link.send('Target.detachFromTarget', { sessionId });
        this.detached({ sessionId });
        return {};
      }
      case 'Fetch.enable':
        if (!documentsOnly(params)) {
          throw new ProtocolError(-32602, 'browserclaw desktop pauses only document requests, before they are sent.');
        }
        browser.pausesDocuments = true;
        return {};
      case 'Fetch.disable':
        this.stopPausingDocuments(browser);
        return {};
      case 'Fetch.continueRequest': {
        const decision = this.decision(browser, params.requestId);
        decision.deciding.delete(browser);
        if (decision.deciding.size === 0) this.conclude(decision, true);
        return {};
      }
      case 'Fetch.failRequest':
        this.conclude(this.decision(browser, params.requestId), false);
        return {};
      default:
        throw unknownMethod(method);
    }
  }

  private removeBrowser(browser: BrowserSession, parent: BrowserSession): void {
    for (const child of browser.client.browsers.values())
      if (child.parent === browser) this.removeBrowser(child, browser);
    this.release(browser, true);
    this.stopPausingDocuments(browser);
    browser.client.browsers.delete(browser.id);
    this.emit(parent, 'Target.detachedFromTarget', { sessionId: browser.id });
  }

  private release(browser: BrowserSession, all: boolean): void {
    browser.attaching = new Map();
    for (const [sessionId, session] of this.tabSessions) {
      if (session.browser !== browser || !(all || session.autoAttachments !== undefined)) continue;
      this.detach(sessionId);
      this.emit(browser, 'Target.detachedFromTarget', { sessionId, targetId: session.targetId });
    }
  }
}
