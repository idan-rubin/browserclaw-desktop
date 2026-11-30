import { MAX_CDP_MESSAGE_BYTES } from './chrome-transport';
import type { ChromeSession, ChromeTransport } from './chrome-transport';

type Message = Record<string, unknown>;

export interface DebuggerLink {
  send(method: string, params?: Message, sessionId?: string): Promise<unknown>;
  onEvent(listener: (method: string, params: unknown, sessionId: string) => void): void;
  onClose(listener: () => void): void;
}

export interface PageGuard {
  send(method: string, params?: Message): Promise<unknown>;
  onEvent(listener: (method: string, params: unknown) => void): void;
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
  attaching: Map<string, Promise<string | undefined>>;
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

interface TabSession {
  client: Client;
  targetId: string;
  browser: BrowserSession | undefined;
  automatic: boolean;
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
  targetId: 'keela',
  type: 'browser',
  title: '',
  url: '',
  attached: true,
  canAccessOpener: false,
};

const TAB_TARGET_COMMANDS = new Set(['Target.attachToTarget', 'Target.getTargetInfo']);
const RELATED_TARGET_COMMANDS = new Set(['Target.setAutoAttach', 'Target.detachFromTarget']);
const NO_GPU_DETAILS = {
  devices: [],
  driverBugWorkarounds: [],
  videoDecoding: [],
  videoEncoding: [],
  imageDecoding: [],
};
const DOCUMENT_REQUESTS = { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] };
const PROFILE_WIDE_COMMANDS = new Set([
  'Page.setDownloadBehavior',
  'Network.getAllCookies',
  'Network.getCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Storage.clearDataForOrigin',
  'Storage.clearDataForStorageKey',
]);

function record(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function wrapped(message: unknown): Message & { method: string } {
  let command: unknown;
  try {
    command = JSON.parse(typeof message === 'string' ? message : '');
  } catch {
    command = undefined;
  }
  if (!record(command) || typeof command.method !== 'string') {
    throw new ProtocolError(-32602, 'The message for the target must hold one command.');
  }
  return { ...command, method: command.method };
}
const unknownSession = (): ProtocolError => new ProtocolError(-32001, 'Session not found.');

export class TabTransport implements ChromeTransport {
  private readonly clients = new Set<Client>();
  private readonly owners = new Map<string, { client: Client; tab: string }>();
  private readonly tabSessions = new Map<string, TabSession>();
  private readonly announced = new Map<string, Promise<void>>();
  private readonly popups = new Map<string, Popup>();
  private readonly decisions = new Map<string, Decision>();
  private sequence = 0;
  private failure: Error | undefined;

  constructor(
    private readonly link: DebuggerLink,
    private readonly tabs: AgentTabs,
  ) {
    link.onEvent((method, params, sessionId) => {
      this.event(method, params, sessionId);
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
    this.tabSessions.clear();
    this.unguardAll();
    const clients = [...this.clients];
    this.clients.clear();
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
    const client: Client = { root: '', message: onMessage, ended: onClose, browsers: new Map() };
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
    for (const [sessionId, session] of this.tabSessions) if (session.client === client) this.detach(sessionId);
    for (const [sessionId, owner] of this.owners) if (owner.client === client) this.owners.delete(sessionId);
    for (const browser of client.browsers.values()) this.stopPausingDocuments(browser);
    client.browsers.clear();
    if (this.clients.size === 0) this.unguardAll();
  }

  private detach(sessionId: string): void {
    this.tabSessions.delete(sessionId);
    this.resumed(sessionId);
    void this.link.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }

  private browserSession(client: Client, parent: BrowserSession | undefined): BrowserSession {
    const browser: BrowserSession = {
      id: 'keela-browser-' + String(++this.sequence),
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
    return this.tabs.list().flatMap((targetId) => {
      const info = known.get(targetId);
      return info === undefined ? [] : [info];
    });
  }

  private async targetInfo(targetId: string): Promise<Message> {
    const reply = await this.link.send('Target.getTargetInfo', { targetId });
    if (!record(reply) || !record(reply.targetInfo)) throw new Error('Chrome did not describe the tab.');
    return reply.targetInfo;
  }

  private emit(browser: BrowserSession, method: string, params: Message): void {
    const { client } = browser;
    if (!this.clients.has(client)) return;
    client.message(
      JSON.stringify({ method, params, ...(browser.id === client.root ? {} : { sessionId: browser.id }) }),
    );
  }

  private async attach(
    client: Client,
    targetId: string,
    browser: BrowserSession | undefined,
    automatic = false,
  ): Promise<string> {
    const reply = await this.link.send('Target.attachToTarget', { targetId, flatten: true });
    if (this.failure !== undefined) throw this.failure;
    const sessionId = record(reply) ? reply.sessionId : undefined;
    if (typeof sessionId !== 'string') throw new Error('Chrome did not return a debugging session.');
    this.tabSessions.set(sessionId, { client, targetId, browser, automatic });
    this.owners.set(sessionId, { client, tab: sessionId });
    if (browser === undefined) return sessionId;
    try {
      if (!client.browsers.has(browser.id)) throw unknownSession();
      const targetInfo = await this.targetInfo(targetId);
      const popup = this.popups.get(targetId);
      const waits = automatic && browser.pausesNewTabs && popup?.announcing === true;
      if (waits) popup.waiting.add(sessionId);
      this.emit(browser, 'Target.attachedToTarget', {
        sessionId,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: waits,
      });
      return sessionId;
    } catch (error) {
      this.forget(sessionId);
      this.detach(sessionId);
      throw error;
    }
  }

  private autoAttach(browser: BrowserSession, targetId: string): Promise<string | undefined> {
    let attaching = browser.attaching.get(targetId);
    if (attaching === undefined) {
      attaching = this.attach(browser.client, targetId, browser, true).catch(() => undefined);
      browser.attaching.set(targetId, attaching);
    }
    return attaching;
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
        if (browser.autoAttach) await this.autoAttach(browser, targetId);
      });
      announcing = Promise.all(work).then(() => undefined);
      this.announced.set(targetId, announcing);
    }
    return announcing;
  }

  private hold(targetId: string, guard: PageGuard): Popup | undefined {
    if (!this.sessions().some((browser) => browser.autoAttach && browser.pausesNewTabs)) {
      guard.close();
      return undefined;
    }
    const popup: Popup = { targetId, guard, announcing: true, waiting: new Set(), queued: [] };
    this.popups.set(targetId, popup);
    guard.onEvent((method, params) => {
      if (method === 'Fetch.requestPaused' && record(params) && this.popups.get(targetId) === popup) {
        this.paused(popup, params);
      }
    });
    guard.send('Fetch.enable', DOCUMENT_REQUESTS).catch(() => {
      this.unguard(popup);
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

  private resumed(sessionId: string): void {
    for (const popup of this.popups.values()) if (popup.waiting.delete(sessionId)) this.settle(popup);
  }

  private offer(popup: Popup, params: Message): void {
    const { requestId, redirectedRequestId } = params;
    if (typeof requestId !== 'string') return;
    const deciding = new Set(this.sessions().filter((browser) => browser.pausesDocuments));
    if (deciding.size === 0) {
      this.answer(popup, 'Fetch.continueRequest', { requestId });
      return;
    }
    const scoped = (real: string): string => `${popup.targetId}/${real}`;
    const id = scoped(requestId);
    this.decisions.set(id, { id, popup, requestId, deciding });
    const redirected =
      typeof redirectedRequestId === 'string' ? { redirectedRequestId: scoped(redirectedRequestId) } : {};
    for (const browser of deciding)
      this.emit(browser, 'Fetch.requestPaused', { ...params, requestId: id, ...redirected });
  }

  private answer(popup: Popup, method: string, params: Message): void {
    void popup.guard.send(method, params).catch(() => undefined);
  }

  private decision(browser: BrowserSession, requestId: unknown): Decision {
    const decision = typeof requestId === 'string' ? this.decisions.get(requestId) : undefined;
    if (decision?.deciding.has(browser) !== true) throw new ProtocolError(-32602, 'Invalid InterceptionId.');
    return decision;
  }

  private conclude(decision: Decision, method: string, params: Message): void {
    this.decisions.delete(decision.id);
    this.answer(decision.popup, method, { ...params, requestId: decision.requestId });
  }

  private stopPausingDocuments(browser: BrowserSession): void {
    browser.pausesDocuments = false;
    for (const decision of [...this.decisions.values()]) {
      if (decision.deciding.delete(browser) && decision.deciding.size === 0) {
        this.conclude(decision, 'Fetch.continueRequest', {});
      }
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
    this.tabSessions.delete(tabSession);
    this.resumed(tabSession);
    for (const [sessionId, owner] of this.owners) if (owner.tab === tabSession) this.owners.delete(sessionId);
  }

  private event(method: string, params: unknown, sessionId: string): void {
    if (sessionId === '') {
      if (method === 'Target.detachedFromTarget' && record(params)) this.detached(params);
      return;
    }
    const owner = this.owners.get(sessionId);
    if (owner === undefined) return;
    if (record(params) && typeof params.sessionId === 'string') {
      if (method === 'Target.attachedToTarget') this.owners.set(params.sessionId, owner);
      if (method === 'Target.detachedFromTarget') this.owners.delete(params.sessionId);
    }
    const { client } = owner;
    client.message(JSON.stringify({ method, params, ...(sessionId === client.root ? {} : { sessionId }) }));
  }

  private detached(params: Message): void {
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'string') return;
    const session = this.tabSessions.get(sessionId);
    if (session === undefined) return;
    this.forget(sessionId);
    const { client, browser, targetId } = session;
    if (browser === undefined) {
      if (this.clients.delete(client)) client.ended();
      return;
    }
    this.emit(browser, 'Target.detachedFromTarget', { sessionId, targetId });
  }

  private receive(client: Client, text: string): void {
    if (!this.clients.has(client)) throw new Error('The Chrome session is closed.');
    if (Buffer.byteLength(text) > MAX_CDP_MESSAGE_BYTES) throw new Error('Chrome message is too large.');
    const request: unknown = JSON.parse(text);
    const id = record(request) ? request.id : undefined;
    const method = record(request) ? request.method : undefined;
    if (!record(request) || !Number.isInteger(id) || typeof method !== 'string') {
      throw new Error('Invalid Chrome command.');
    }
    const session = request.sessionId ?? client.root;
    const address = session === client.root ? {} : { sessionId: session };
    const params = record(request.params) ? request.params : {};
    const reply = (outcome: Message): void => {
      if (this.clients.has(client)) client.message(JSON.stringify({ id, ...outcome, ...address }));
    };
    this.command(client, session, method, params).then(
      (result) => {
        reply({ result: result ?? {} });
      },
      (error: unknown) => {
        const code = error instanceof ProtocolError ? error.code : -32000;
        reply({ error: { code, message: error instanceof Error ? error.message : String(error) } });
      },
    );
  }

  private async command(client: Client, session: unknown, method: string, params: Message): Promise<unknown> {
    const browser = typeof session === 'string' ? client.browsers.get(session) : undefined;
    if (typeof session !== 'string' || (browser === undefined && this.owners.get(session)?.client !== client)) {
      throw unknownSession();
    }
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
    if (method === 'Target.attachToTarget') this.allowed(params.targetId);
    else if (method === 'Target.getTargetInfo' && params.targetId !== undefined) this.allowed(params.targetId);
    const screened = TAB_TARGET_COMMANDS.has(method) ? params : this.screened(method, params);
    if (method === 'Runtime.runIfWaitingForDebugger') this.resumed(session);
    return this.link.send(method, screened, session);
  }

  private screened(method: string, params: Message): Message {
    if (method.startsWith('Browser.') || PROFILE_WIDE_COMMANDS.has(method)) throw unknownMethod(method);
    if (method === 'Target.sendMessageToTarget') {
      const command = wrapped(params.message);
      const inner = this.screened(command.method, record(command.params) ? command.params : {});
      return { ...params, message: JSON.stringify({ ...command, params: inner }) };
    }
    if (method.startsWith('Target.') && !RELATED_TARGET_COMMANDS.has(method)) throw unknownMethod(method);
    return params;
  }

  private async create(params: Message): Promise<Message> {
    const url = typeof params.url === 'string' && params.url !== '' ? params.url : 'about:blank';
    const targetId = this.tabs.open(url, params.background === true);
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
          await Promise.all(this.tabs.list().map((targetId) => this.autoAttach(browser, targetId)));
        } else {
          this.release(browser, false);
        }
        return {};
      case 'Target.attachToTarget': {
        const targetId = this.allowed(params.targetId);
        if (params.flatten !== true) throw new ProtocolError(-32602, 'keela supports flattened sessions only.');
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
          this.release(child, true);
          this.stopPausingDocuments(child);
          client.browsers.delete(child.id);
          this.emit(child.parent, 'Target.detachedFromTarget', { sessionId: child.id });
          return {};
        }
        if (typeof sessionId !== 'string' || this.tabSessions.get(sessionId)?.client !== client) {
          throw new ProtocolError(-32602, 'No session with given id');
        }
        await this.link.send('Target.detachFromTarget', { sessionId });
        return {};
      }
      case 'Fetch.enable':
        if (!documentsOnly(params)) {
          throw new ProtocolError(-32602, 'keela pauses only document requests, before they are sent.');
        }
        browser.pausesDocuments = true;
        return {};
      case 'Fetch.disable':
        this.stopPausingDocuments(browser);
        return {};
      case 'Fetch.continueRequest': {
        const decision = this.decision(browser, params.requestId);
        decision.deciding.delete(browser);
        if (decision.deciding.size === 0) this.conclude(decision, method, params);
        return {};
      }
      case 'Fetch.failRequest':
        this.conclude(this.decision(browser, params.requestId), method, params);
        return {};
      default:
        throw unknownMethod(method);
    }
  }

  private release(browser: BrowserSession, all: boolean): void {
    browser.attaching.clear();
    for (const [sessionId, session] of this.tabSessions) {
      if (session.browser !== browser || !(all || session.automatic)) continue;
      this.forget(sessionId);
      this.detach(sessionId);
      this.emit(browser, 'Target.detachedFromTarget', { sessionId, targetId: session.targetId });
    }
  }
}
