import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { BaseWindow, WebContentsView } from 'electron';
import type { WebContents } from 'electron';
import { CHANGED_PAGE } from '../shared-page';
import type { PageHost, PageLink } from '../shared-page';
import { PARTITION } from './window';

const VIEWPORT = { x: 0, y: 0, width: 1280, height: 800 };
const MESSAGE = 'Target.receivedMessageFromTarget';
const NO_DIALOGS =
  'window.alert = () => {}; window.confirm = () => false; window.prompt = () => null; window.print = () => {};';

const READER_COMMANDS = new Set([
  'Network.enable',
  'Network.setCacheDisabled',
  'Page.enable',
  'Page.setLifecycleEventsEnabled',
  'Emulation.setFocusEmulationEnabled',
  'Page.navigate',
  'Page.createIsolatedWorld',
  'Runtime.evaluate',
]);

const background = new WeakSet<WebContents>();
const reading = new Map<string, number>();

export const canRequestSystemAccess = (contents: WebContents | null): boolean =>
  contents !== null && !background.has(contents);

// Chromium names no page when it checks notifications or a cross-origin frame,
// so a hidden reader open on the same site could be the one asking.
export const hiddenReaderOn = (...addresses: (string | undefined)[]): boolean =>
  addresses.some((address) => reading.has(URL.parse(address ?? '')?.origin ?? ''));

interface Command {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface Request {
  targetId?: string;
  sessionId?: string;
  message?: string;
  url?: string;
  background?: boolean;
  flatten?: boolean;
}

export class BackgroundPages extends EventEmitter implements PageHost, PageLink {
  private readonly views = new Map<string, WebContentsView>();
  private host: BaseWindow | undefined;
  private open = true;
  private blocked = false;

  constructor(private readonly address: string) {
    super();
  }

  isConnected(): boolean {
    return this.open;
  }

  newBrowserCDPSession(): Promise<PageLink> {
    return Promise.resolve(this);
  }

  send(method: 'Target.createTarget', params: { url: string; background: boolean }): Promise<{ targetId: string }>;
  send(method: 'Target.attachToTarget', params: { targetId: string; flatten: boolean }): Promise<{ sessionId: string }>;
  send(method: 'Target.sendMessageToTarget', params: { sessionId: string; message: string }): Promise<void>;
  send(method: 'Target.closeTarget', params: { targetId: string }): Promise<void>;
  async send(method: string, params: Request): Promise<unknown> {
    switch (method) {
      case 'Target.createTarget':
        return { targetId: await this.create() };
      case 'Target.attachToTarget':
        return { sessionId: await this.attach(params.targetId) };
      case 'Target.sendMessageToTarget':
        this.forward(params.sessionId, params.message);
        return undefined;
      case 'Target.closeTarget':
        this.shut(params.targetId);
        return undefined;
      default:
        throw new Error(`keela's page reader does not answer ${method}.`);
    }
  }

  close(): Promise<void> {
    for (const id of [...this.views.keys()]) this.shut(id);
    if (this.open) {
      this.open = false;
      this.emit('disconnected');
    }
    return Promise.resolve();
  }

  private async create(): Promise<string> {
    if (!this.open) throw new Error('Page sharing has ended.');
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        disableDialogs: true,
      },
    });
    this.host ??= new BaseWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });
    this.host.contentView.addChildView(view);
    view.setBounds(VIEWPORT);
    const contents = view.webContents;
    background.add(contents);
    const site = URL.parse(this.address)?.origin ?? '';
    reading.set(site, (reading.get(site) ?? 0) + 1);
    contents.once('destroyed', () => {
      const others = (reading.get(site) ?? 1) - 1;
      if (others > 0) reading.set(site, others);
      else reading.delete(site);
    });
    const guard = (event: { isMainFrame: boolean; url: string; preventDefault(): void }): void => {
      if (event.isMainFrame && event.url !== this.address) {
        this.blocked = true;
        event.preventDefault();
      }
    };
    contents.on('will-navigate', guard);
    contents.on('will-redirect', guard);
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const id = randomUUID();
    this.views.set(id, view);
    await contents.loadURL('about:blank');
    return id;
  }

  private async attach(id: string | undefined): Promise<string> {
    const contents = this.page(id);
    const inspector = contents.debugger;
    inspector.attach('1.3');
    const { frameTree } = (await inspector.sendCommand('Page.getFrameTree')) as {
      frameTree: { frame: { id: string } };
    };
    const topFrame = frameTree.frame.id;
    if (!topFrame) throw new Error('keela could not identify the preview frame.');
    // HTTP never sends a fragment. The navigation and extraction checks still compare the entire document address.
    const requestAddress = this.address.split('#', 1)[0];
    inspector.on('message', (_event, method: string, params: unknown) => {
      if (method === 'Fetch.requestPaused') {
        const { requestId, frameId, request } = params as {
          requestId: string;
          frameId: string;
          request: { url: string };
        };
        const allow = !!frameId && (frameId !== topFrame || request.url.split('#', 1)[0] === requestAddress);
        if (!allow) this.blocked = true;
        const decision = allow
          ? inspector.sendCommand('Fetch.continueRequest', { requestId })
          : inspector.sendCommand('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        void decision.catch(() => {
          if (!contents.isDestroyed()) contents.close();
        });
        return;
      }
      if (!method.startsWith('Page.')) return;
      this.emit(MESSAGE, { sessionId: id, message: JSON.stringify({ method, params }) });
    });
    await inspector.sendCommand('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
    await inspector.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: NO_DIALOGS });
    return id ?? '';
  }

  private forward(id: string | undefined, message = ''): void {
    const { id: sequence, method, params } = JSON.parse(message) as Command;
    const reply = (outcome: object): void => {
      const result = this.blocked ? { error: { message: CHANGED_PAGE } } : outcome;
      this.emit(MESSAGE, { sessionId: id, message: JSON.stringify({ id: sequence, ...result }) });
    };
    if (this.blocked || !READER_COMMANDS.has(method)) {
      reply({ error: { message: `keela's page reader does not send ${method}.` } });
      return;
    }
    this.page(id)
      .debugger.sendCommand(method, params)
      .then(
        (result: unknown) => {
          reply({ result });
        },
        (error: unknown) => {
          reply({ error: { message: error instanceof Error ? error.message : 'The page did not answer.' } });
        },
      );
  }

  private shut(id: string | undefined): void {
    const view = this.views.get(id ?? '');
    if (view === undefined) return;
    this.views.delete(id ?? '');
    if (!view.webContents.isDestroyed()) view.webContents.close();
    if (this.views.size > 0) return;
    this.host?.destroy();
    this.host = undefined;
  }

  private page(id: string | undefined): WebContents {
    const view = this.views.get(id ?? '');
    if (view === undefined || view.webContents.isDestroyed()) throw new Error('The shared page is no longer open.');
    return view.webContents;
  }
}
