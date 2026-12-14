import { app, BaseWindow, clipboard, Menu, nativeTheme, session, WebContentsView } from 'electron';
import type {
  BrowserWindowConstructorOptions,
  ContextMenuParams,
  HandlerDetails,
  MenuItemConstructorOptions,
  WebContents,
  WindowOpenHandlerResponse,
} from 'electron';
import { join } from 'node:path';
import { displayAddress, isAgentAddress, isWeb, redactUrlText, resolveAddress } from '../../shared/address';
import type { AgentBrowserState, FindState, TabState, WindowCommand, WindowFrame, WindowState } from '../../shared/api';
import { APP_NAME } from '../../shared/brand';
import type { Library, Visit } from '../library';
import { restorable } from '../session-store';
import type { SavedWindow } from '../session-store';
import { shareable } from '../shared-page';
import { isOwnPage, ownPage } from './own-pages';
import { IconRequests, pageIcon } from './favicon';
import { finishCookieHandback, signInCookies, waitForHandback } from './sign-in-cookies';

const PRELOADS = join(__dirname, '..', '..', 'preload');
const TOOLBAR_PAGE = 'renderer/browser/index.html';
const NEW_TAB_PAGE = 'renderer/newtab/index.html';
const ERROR_PAGE = 'renderer/error/index.html';
const AGENTS_PAGE = 'renderer/index.html';
const NEW_TAB_URL = ownPage(NEW_TAB_PAGE);
const ERROR_URL = ownPage(ERROR_PAGE);
const RETRY_URL = ownPage('renderer/error/retry');

const TOOLBAR_HEIGHT = 80;
const FIND_HEIGHT = 40;
const AGENT_FRAME: WindowFrame = { width: 6, radius: 10 };
const NO_FRAME: WindowFrame = { width: 0, radius: 0 };
const TRAFFIC_LIGHTS = { x: 14, y: 12 };
const MAX_REOPENABLE = 25;
const MAX_AGENT_TABS = 32;
const ERR_ABORTED = -3;
export const AGENTS_ADDRESS = 'browserclaw://agents';
export const PARTITION = 'persist:browser';
export const AGENT_PARTITION = 'persist:agent-browser';
export const SIGN_IN_PARTITION = 'agent-private-sign-in';

interface Tab {
  id: number;
  kind: 'web' | 'agents';
  view: WebContentsView;
  targetId: string;
  favicon: string | undefined;
  faviconSite: string;
  shown: number;
  pending: string | undefined;
  omitFromRecords: boolean;
  failed: string | undefined;
  asleep: Visit | undefined;
}

export interface WindowHost {
  library: Library;
  agentBrowser(): AgentBrowserState;
  trust(contents: WebContents, page: typeof TOOLBAR_PAGE | typeof AGENTS_PAGE): void;
  focused(window: BrowserclawWindow): void;
  touched(): void;
  closing(window: BrowserclawWindow): void;
  tabAdded(contents: WebContents, window: BrowserclawWindow): void;
  tabSelected(contents: WebContents): void;
  tabVisibilityChanged(): void;
  pageMenu(contents: WebContents, params: ContextMenuParams): Electron.MenuItem[];
  opensInBackground: boolean;
  openAgents(): void;
  takeControl(): void;
  handBack(): void;
}

const site = (url: string): string => (URL.canParse(url) ? new URL(url).origin : '');

export class BrowserclawWindow {
  readonly window: BaseWindow;
  readonly toolbar: WebContentsView;
  readonly closed: Promise<void>;
  private readonly tabs: Tab[] = [];
  private readonly reopenable: string[] = [];
  private readonly opened = new Set<(targetId: string, openedByPage: WebContents | undefined) => void>();
  private readonly retired = new Set<(targetId: string) => void>();
  private active: Tab | undefined;
  private agentsSourceTab: number | undefined;
  private privateSignIn = false;
  private sequence = 0;
  private shows = 0;
  private historyVersion = 0;
  private announcing = false;
  private gone = false;
  private toolbarReady = false;
  private finding: FindState | undefined;
  private findText = '';
  private addressRequested = false;

  constructor(
    private readonly host: WindowHost,
    readonly agent: boolean,
  ) {
    const mac = process.platform === 'darwin';
    this.window = new BaseWindow({
      width: agent ? 1160 : 1280,
      height: agent ? 780 : 860,
      minWidth: 480,
      minHeight: 320,
      show: false,
      title: agent ? `${APP_NAME} — Agent window` : APP_NAME,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff',
      ...(mac
        ? {
            titleBarStyle: 'hiddenInset' as const,
            trafficLightPosition: {
              x: TRAFFIC_LIGHTS.x + (agent ? AGENT_FRAME.width : 0),
              y: TRAFFIC_LIGHTS.y + (agent ? AGENT_FRAME.width : 0),
            },
          }
        : {}),
    });
    this.toolbar = new WebContentsView({
      webPreferences: {
        preload: join(PRELOADS, 'window.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const toolbar = this.toolbar.webContents;
    host.trust(toolbar, TOOLBAR_PAGE);
    toolbar.setWindowOpenHandler(() => ({ action: 'deny' }));
    toolbar.on('will-navigate', (event) => {
      event.preventDefault();
    });
    this.window.contentView.addChildView(this.toolbar);

    this.closed = new Promise<void>((resolve) => {
      this.window.once('closed', () => {
        this.gone = true;
        for (const tab of this.tabs.splice(0)) this.discard(tab);
        if (!toolbar.isDestroyed()) toolbar.close();
        resolve();
      });
    });
    this.window.on('resize', () => {
      this.layout();
      host.touched();
    });
    this.window.on('moved', () => {
      host.touched();
    });
    this.window.on('close', () => {
      host.closing(this);
    });
    this.window.on('focus', () => {
      host.focused(this);
    });
    this.window.on('enter-full-screen', () => {
      this.layout();
      this.changed();
    });
    this.window.on('leave-full-screen', () => {
      this.layout();
      this.changed();
    });
    const ready = (): void => {
      if (this.gone) return;
      this.toolbarReady = true;
      if (this.addressRequested) this.focusAddress();
      if (host.opensInBackground) this.window.showInactive();
      else this.window.show();
    };
    void toolbar.loadURL(ownPage(TOOLBAR_PAGE)).then(ready, ready);
  }

  holds(contents: WebContents): boolean {
    return this.tabs.some((tab) => tab.view.webContents === contents);
  }

  showing(contents: WebContents): boolean {
    return !this.gone && this.active?.view.webContents === contents;
  }

  targets(): string[] {
    return this.tabs
      .filter((tab) => tab.kind === 'web' && tab.view.webContents.session === session.fromPartition(AGENT_PARTITION))
      .sort((a, b) => b.shown - a.shown)
      .map((tab) => tab.targetId);
  }

  beginPrivateSignIn(): void {
    this.privateSignIn = true;
    this.replaceTabs();
    this.focusAddress();
  }

  async finishPrivateSignIn(closing: AbortSignal): Promise<void> {
    if (!this.privateSignIn) return;
    const signal = AbortSignal.any([closing, AbortSignal.timeout(30_000)]);
    const tab = this.active;
    const contents = tab?.view.webContents;
    const unstable = 'Wait for the selected sign-in page to finish navigating, then hand it back again.';
    if (
      tab === undefined ||
      contents === undefined ||
      contents.isDestroyed() ||
      contents.session !== session.fromPartition(SIGN_IN_PARTITION)
    )
      throw new Error(unstable);
    if (tab.failed !== undefined)
      throw new Error('The selected page did not load. Reload it or go to another page, then hand it back again.');
    const address = contents.getURL();
    const blank =
      (address === '' || address === 'about:blank') && (tab.pending === undefined || tab.pending === 'about:blank');
    let selected: { address: string; approved: Awaited<ReturnType<typeof signInCookies>> } | undefined;
    if (!blank) {
      const url = URL.parse(address);
      if (url === null || !isWeb(address) || url.username !== '' || url.password !== '') throw new Error(unstable);
      const selection = tab.shown;
      const frame = contents.mainFrame;
      let navigated = false;
      const navigation = (event: { isMainFrame: boolean }): void => {
        if (event.isMainFrame) navigated = true;
      };
      const verifySelection = (): void => {
        if (
          this.gone ||
          navigated ||
          this.active !== tab ||
          tab.shown !== selection ||
          tab.pending !== undefined ||
          tab.failed !== undefined ||
          contents.isDestroyed() ||
          contents.isLoadingMainFrame() ||
          frame.detached ||
          contents.mainFrame !== frame ||
          contents.getURL() !== address ||
          frame.url !== address
        )
          throw new Error(unstable);
      };
      contents.on('did-start-navigation', navigation);
      try {
        verifySelection();
        contents.debugger.attach('1.3');
        try {
          selected = { address, approved: await waitForHandback(signInCookies(contents.debugger, address), signal) };
        } finally {
          if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
        }
        verifySelection();
      } finally {
        contents.off('did-start-navigation', navigation);
      }
    }

    this.window.setEnabled(false);
    let staging: WebContentsView | undefined;
    let destination: Tab | undefined;
    try {
      this.replaceTabs();
      staging = this.webView(undefined, AGENT_PARTITION);
      const contents = staging.webContents;
      const store = contents.session.cookies;
      contents.debugger.attach('1.3');
      const detached = new AbortController();
      contents.debugger.once('detach', () => {
        detached.abort(new Error('The sign-in debugger disconnected.'));
      });
      const connected = AbortSignal.any([signal, detached.signal]);
      const transfer = finishCookieHandback(
        { inspector: contents.debugger, flush: () => store.flushStore(), signal: connected },
        join(app.getPath('userData'), 'agent-sign-in-recovery.json'),
        selected,
        () => {
          if (this.gone) throw new Error('The agent window closed.');
          this.privateSignIn = false;
          this.clearTabs();
          return this.adopt(this.webView(), 'web', { keepFocus: true });
        },
      );
      destination = await waitForHandback(transfer, connected);
      await this.loadHandbackTab(destination, selected?.address ?? 'about:blank', signal);
    } catch (error) {
      if (!this.gone && !closing.aborted) {
        this.privateSignIn = true;
        this.replaceTabs(destination === undefined ? selected?.address : undefined);
        if (destination !== undefined && selected !== undefined)
          throw new Error(
            'The agent profile was updated, but the page could not open. Hand back the blank tab to continue.',
            {
              cause: error,
            },
          );
      }
      throw error;
    } finally {
      if (staging !== undefined && !staging.webContents.isDestroyed()) staging.webContents.close();
      if (!this.gone) this.window.setEnabled(true);
    }
  }

  private replaceTabs(address?: string): Tab {
    this.clearTabs();
    return this.createTab(address, { keepFocus: true });
  }

  private clearTabs(): void {
    this.closeFind(false);
    this.active = undefined;
    for (const tab of this.tabs.splice(0)) this.discard(tab);
    this.reopenable.length = 0;
  }

  private async loadHandbackTab(tab: Tab, address: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    tab.pending = address;
    const contents = tab.view.webContents;
    let committed!: () => void;
    const ready = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const isDestination = (url: string): boolean => (address === 'about:blank' ? url === address : isWeb(url));
    const navigated = (_event: Electron.Event, url: string): void => {
      if (isDestination(url)) committed();
    };
    contents.on('did-navigate', navigated);
    try {
      await waitForHandback(Promise.race([ready, contents.loadURL(address)]), signal);
      if (this.active !== tab || contents.isDestroyed() || !isDestination(contents.mainFrame.url))
        throw new Error('The agent tab closed or changed before the handback finished.');
    } finally {
      contents.off('did-navigate', navigated);
    }
  }

  onTabOpened(listener: (targetId: string, openedByPage: WebContents | undefined) => void): void {
    this.opened.add(listener);
  }

  onTabClosed(listener: (targetId: string) => void): void {
    this.retired.add(listener);
  }

  bounds(): { left: number; top: number; width: number; height: number } {
    const { x, y, width, height } = this.window.getBounds();
    return { left: x, top: y, width, height };
  }

  close(): Promise<void> {
    if (!this.gone) this.window.close();
    return this.closed;
  }

  focus(): void {
    if (this.gone) return;
    if (this.window.isMinimized()) this.window.restore();
    if (this.host.opensInBackground) {
      this.window.showInactive();
      return;
    }
    this.window.show();
    this.window.focus();
  }

  state(): WindowState {
    const active = this.active;
    const contents = active?.view.webContents;
    const url = active === undefined ? '' : this.committed(active);
    return {
      agent: this.agent,
      mac: process.platform === 'darwin',
      fullscreen: this.window.isFullScreen(),
      frame: this.frame(),
      ...(this.finding !== undefined ? { find: this.finding } : {}),
      tabs: this.tabs.map((tab) => this.describe(tab)),
      activeId: active?.id ?? 0,
      activeContentsId: !this.agent && active?.kind === 'web' && contents !== undefined ? contents.id : -1,
      address: active === undefined ? '' : displayAddress(this.address(active)),
      secure:
        active?.kind === 'web' &&
        active.pending === undefined &&
        active.failed === undefined &&
        active.asleep === undefined &&
        contents?.getURL().startsWith('https://') === true,
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
      loading: contents?.isLoading() ?? false,
      bookmarkable: !this.agent && active?.omitFromRecords === false && isWeb(url) && displayAddress(url) === url,
      bookmarked: !this.agent && this.host.library.isBookmarked(url),
      agentBrowser: this.host.agentBrowser(),
    };
  }

  changed(): void {
    if (this.gone) return;
    this.host.touched();
    this.announceState();
  }

  private announceState(): void {
    if (this.announcing) return;
    this.announcing = true;
    setImmediate(() => {
      this.announcing = false;
      if (this.gone || this.toolbar.webContents.isDestroyed()) return;
      this.toolbar.webContents.send('window:state', this.state());
    });
  }

  run(command: WindowCommand): void {
    switch (command.type) {
      case 'new-tab':
        this.newTab();
        break;
      case 'select-tab':
        this.withTab(command.id, (tab) => {
          this.select(tab);
        });
        break;
      case 'tab-menu':
        this.withTab(command.id, (tab) => {
          this.tabMenu(tab);
        });
        break;
      case 'close-tab':
        this.withTab(command.id, (tab) => {
          this.closeTab(tab);
        });
        break;
      case 'move-tab':
        this.withTab(command.id, (tab) => {
          this.moveTab(tab, command.index);
        });
        break;
      case 'find':
        this.find(command.text, command.forward, command.again);
        break;
      case 'close-find':
        this.closeFind();
        break;
      case 'navigate':
        this.navigate(command.text);
        break;
      case 'back':
        this.active?.view.webContents.navigationHistory.goBack();
        break;
      case 'forward':
        this.active?.view.webContents.navigationHistory.goForward();
        break;
      case 'reload':
        this.reload();
        break;
      case 'stop':
        this.active?.view.webContents.stop();
        break;
      case 'focus-page':
        this.active?.view.webContents.focus();
        break;
      case 'toggle-bookmark':
        this.toggleBookmark();
        break;
      case 'open-agents':
        this.host.openAgents();
        break;
      case 'take-control':
        this.host.takeControl();
        break;
      case 'hand-back':
        this.host.handBack();
        break;
    }
  }

  newTab(address?: string, options: { background?: boolean; keepFocus?: boolean } = {}): string {
    return this.createTab(address, options).targetId;
  }

  newAgentTarget(url: string, background: boolean): string {
    if (this.privateSignIn || this.tabs.length >= MAX_AGENT_TABS) throw new Error('The agent cannot open another tab.');
    return this.newTab(url, { background, keepFocus: true });
  }

  openTab(address: string | undefined, active: boolean): WebContents {
    return this.createTab(address, { background: !active }).view.webContents;
  }

  showContents(contents: WebContents): void {
    const tab = this.tabs.find((candidate) => candidate.view.webContents === contents);
    if (tab !== undefined && tab !== this.active) this.select(tab);
  }

  closeContents(contents: WebContents): void {
    const tab = this.tabs.find((candidate) => candidate.view.webContents === contents);
    if (tab !== undefined) this.closeTab(tab);
  }

  snapshot(): SavedWindow | undefined {
    if (this.gone || this.agent) return undefined;
    const pages = this.tabs.filter((tab) => {
      const url = this.address(tab);
      return tab.kind === 'web' && !tab.omitFromRecords && restorable(url);
    });
    if (pages.length === 0) return undefined;
    const active = this.active === undefined ? -1 : pages.indexOf(this.active);
    return {
      tabs: pages.map((tab) => ({ url: this.address(tab), title: this.title(tab), ...this.icon(tab) })),
      active: Math.max(0, active),
      bounds: this.window.getNormalBounds(),
    };
  }

  restore(saved: SavedWindow): void {
    const restored = saved.tabs.map((page) => {
      const tab = this.adopt(this.webView(), 'web', { background: true, keepFocus: true });
      tab.asleep = page;
      return tab;
    });
    const active = restored[saved.active] ?? restored[0];
    if (active !== undefined) this.select(active, false);
  }

  openAgents(fromThisWindow: boolean): void {
    const existing = this.tabs.find((tab) => tab.kind === 'agents');
    const fresh = fromThisWindow ? this.active : undefined;
    if (existing !== undefined && fresh === existing) {
      this.select(existing);
      return;
    }
    const page =
      fresh?.kind === 'web' && !fresh.omitFromRecords && fresh.failed === undefined ? this.committed(fresh) : '';
    const settings = ownPage(AGENTS_PAGE, shareable(page) ? { page } : {});
    const sameSource = this.agentsSourceTab === fresh?.id;
    this.agentsSourceTab = fresh?.id;
    if (existing !== undefined) {
      const contents = existing.view.webContents;
      if (!sameSource || contents.getURL() !== settings) {
        void contents.loadURL(settings).catch(() => undefined);
      }
      this.select(existing);
      return;
    }
    const view = new WebContentsView({
      webPreferences: {
        preload: join(PRELOADS, 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const contents = view.webContents;
    this.host.trust(contents, AGENTS_PAGE);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => {
      event.preventDefault();
    });
    this.adopt(view, 'agents', {});
    if (fresh?.kind === 'web' && page.startsWith(NEW_TAB_URL)) this.closeTab(fresh, false);
    void contents.loadURL(settings).catch(() => undefined);
  }

  focusAddress(): void {
    if (this.gone) return;
    this.addressRequested = !this.toolbarReady;
    this.toolbar.webContents.focus();
    if (this.toolbarReady) this.toolbar.webContents.send('window:focus-address');
  }

  openFind(): void {
    if (this.gone || this.active === undefined) return;
    this.finding ??= { current: 0, total: 0 };
    this.layout();
    this.changed();
    this.toolbar.webContents.focus();
    this.toolbar.webContents.send('window:focus-find');
  }

  findAgain(forward: boolean): void {
    if (this.finding === undefined || this.findText === '') this.openFind();
    else this.find(this.findText, forward, true);
  }

  navigate(text: string): void {
    const url = resolveAddress(text);
    if (url === undefined) return;
    let tab = this.active;
    if (tab === undefined) {
      this.newTab(url);
      return;
    }
    if (tab.kind === 'agents') {
      const previous = tab;
      tab = this.adopt(this.webView(), 'web', {});
      this.closeTab(previous, false);
    }
    this.load(tab, url);
    tab.view.webContents.focus();
  }

  reload(force = false): void {
    if (this.active !== undefined) this.reloadTab(this.active, force);
  }

  private reloadTab(tab: Tab, force = false): void {
    if (tab.asleep !== undefined) this.load(tab, tab.asleep.url);
    else if (tab.failed !== undefined) this.load(tab, tab.failed);
    else if (force) tab.view.webContents.reloadIgnoringCache();
    else tab.view.webContents.reload();
  }

  toggleBookmark(): void {
    const tab = this.active;
    if (this.agent || tab === undefined || tab.omitFromRecords) return;
    const url = this.committed(tab);
    if (!isWeb(url)) return;
    this.host.library.toggleBookmark({ url, title: this.title(tab), ...this.icon(tab) });
  }

  closeActiveTab(): void {
    if (this.active !== undefined) this.closeTab(this.active);
  }

  reopenClosedTab(): void {
    const url = this.reopenable.pop();
    if (url !== undefined) this.newTab(url);
  }

  clearHistory(): void {
    this.historyVersion++;
    this.reopenable.length = 0;
  }

  cycle(step: number): void {
    const index = this.active === undefined ? -1 : this.tabs.indexOf(this.active);
    const next = this.tabs[(index + step + this.tabs.length) % this.tabs.length];
    if (next !== undefined) this.select(next);
  }

  selectAt(index: number): void {
    const tab = this.tabs[Math.min(index, this.tabs.length - 1)];
    if (tab !== undefined) this.select(tab);
  }

  zoom(step: number | 'reset'): void {
    const contents = this.active?.view.webContents;
    if (contents === undefined) return;
    contents.setZoomLevel(step === 'reset' ? 0 : contents.getZoomLevel() + step);
  }

  inspect(): void {
    this.active?.view.webContents.openDevTools({ mode: 'detach' });
  }

  showTarget(targetId: string): void {
    const tab = this.tabs.find((candidate) => candidate.targetId === targetId);
    if (tab !== undefined) this.select(tab, false);
  }

  closeTargetKeepingWindow(targetId: string): void {
    const tab = this.tabs.find((candidate) => candidate.targetId === targetId);
    if (tab === undefined) return;
    if (this.tabs.length === 1) this.newTab('about:blank', { background: true, keepFocus: true });
    this.closeTab(tab);
  }

  private createTab(
    address: string | undefined,
    options: { background?: boolean; keepFocus?: boolean; after?: Tab },
  ): Tab {
    const tab = this.adopt(this.webView(), 'web', options);
    if (address === undefined) {
      if (this.agent) this.load(tab, 'about:blank');
      else void tab.view.webContents.loadURL(NEW_TAB_URL);
      if (options.background !== true && options.keepFocus !== true) this.focusAddress();
    } else {
      this.load(tab, address);
    }
    return tab;
  }

  private withTab(id: number, action: (tab: Tab) => void): void {
    const tab = this.tabs.find((candidate) => candidate.id === id);
    if (tab !== undefined) action(tab);
  }

  private get partition(): string {
    if (this.privateSignIn) return SIGN_IN_PARTITION;
    return this.agent ? AGENT_PARTITION : PARTITION;
  }

  private webView(options?: BrowserWindowConstructorOptions, partition = this.partition): WebContentsView {
    const adopted = (options as { webContents?: WebContents } | undefined)?.webContents;
    if (adopted !== undefined) {
      if (adopted.session !== session.fromPartition(partition))
        throw new Error('The popup belongs to another profile.');
      return new WebContentsView({ webContents: adopted });
    }
    return new WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: !this.agent,
      },
    });
  }

  private adopt(
    view: WebContentsView,
    kind: Tab['kind'],
    options: { background?: boolean; keepFocus?: boolean; after?: Tab; openedByPage?: boolean },
  ): Tab {
    const contents = view.webContents;
    const tab: Tab = {
      id: ++this.sequence,
      kind,
      view,
      targetId: contents.getOrCreateDevToolsTargetId(),
      favicon: undefined,
      faviconSite: '',
      shown: 0,
      pending: undefined,
      omitFromRecords: false,
      failed: undefined,
      asleep: undefined,
    };
    const after = options.after === undefined ? -1 : this.tabs.indexOf(options.after);
    this.tabs.splice(after < 0 ? this.tabs.length : after + 1, 0, tab);
    view.setVisible(false);
    this.window.contentView.addChildView(view);
    this.watch(tab);
    if (kind === 'web' && !this.agent) this.host.tabAdded(contents, this);
    if (options.background !== true || this.active === undefined) this.select(tab, options.keepFocus !== true);
    else this.changed();
    const openedByPage = options.openedByPage === true ? contents : undefined;
    if (kind === 'web' && !this.privateSignIn) for (const listener of this.opened) listener(tab.targetId, openedByPage);
    return tab;
  }

  private watch(tab: Tab): void {
    const contents = tab.view.webContents;
    let navigationVersion = this.historyVersion;
    let documentVersion = navigationVersion;
    const update = (): void => {
      this.changed();
    };
    const icons = new IconRequests(async (candidates, signal) => {
      const page = contents.getURL();
      const icon = await pageIcon(contents.session, page, candidates, signal);
      if (signal.aborted || contents.isDestroyed() || page !== contents.getURL()) return;
      if (tab.favicon === icon) return;
      tab.favicon = icon;
      tab.faviconSite = site(page);
      if (this.recordable(tab)) this.host.library.updateFavicon(page, icon);
      this.announceState();
    });
    contents.on('did-start-navigation', (event) => {
      if (!event.isMainFrame || event.isSameDocument || event.url.startsWith(ERROR_URL)) return;
      navigationVersion = this.historyVersion;
      const requested = tab.pending ?? event.url;
      tab.omitFromRecords = displayAddress(requested) !== requested || displayAddress(event.url) !== event.url;
    });
    contents.on('page-title-updated', update);
    contents.on('did-start-loading', update);
    contents.on('did-navigate-in-page', update);
    contents.on('did-stop-loading', () => {
      tab.pending = undefined;
      if (documentVersion === this.historyVersion) this.remember(tab);
      update();
    });
    contents.on('did-navigate', (_event, url) => {
      documentVersion = navigationVersion;
      icons.cancel();
      tab.pending = undefined;
      tab.asleep = undefined;
      if (site(url) !== tab.faviconSite) tab.favicon = undefined;
      if (!url.startsWith(ERROR_URL)) tab.failed = undefined;
      update();
    });
    contents.on('found-in-page', (_event, result) => {
      if (this.active !== tab || this.finding === undefined) return;
      this.finding = { current: result.activeMatchOrdinal, total: result.matches };
      this.changed();
    });
    contents.on('page-favicon-updated', (_event, announced) => {
      icons.announce(announced);
    });
    contents.once('destroyed', () => {
      icons.cancel();
      this.closeTab(tab);
    });
    if (tab.kind !== 'web') return;
    contents.on('did-fail-load', (_event, code, reason, url, mainFrame) => {
      if (!mainFrame || code === ERR_ABORTED || url.startsWith(ERROR_URL)) return;
      tab.failed = url;
      if (!this.agent)
        void contents
          .loadURL(ownPage(ERROR_PAGE, { url: displayAddress(url), reason: redactUrlText(reason) }))
          .catch(() => undefined);
    });
    const keepOut = (event: { url: string; preventDefault(): void }): void => {
      if (isOwnPage(event.url) || (this.agent && event.url !== 'about:srcdoc' && !isAgentAddress(event.url)))
        event.preventDefault();
    };
    contents.on('will-frame-navigate', (event) => {
      keepOut(event);
      const asker = event.initiator;
      if (event.url !== RETRY_URL || !event.isMainFrame || asker === null || asker === undefined) return;
      if (asker !== contents.mainFrame || !asker.url.startsWith(ERROR_URL)) return;
      if (tab.failed !== undefined && isWeb(tab.failed)) this.load(tab, tab.failed);
    });
    contents.on('will-redirect', keepOut);
    contents.setWindowOpenHandler((details) => this.opening(tab, details));
    contents.on('context-menu', (_event, params) => {
      this.contextMenu(tab, params);
    });
  }

  private opening(opener: Tab, details: HandlerDetails): WindowOpenHandlerResponse {
    if (
      !this.tabs.includes(opener) ||
      isOwnPage(details.url) ||
      (this.agent && (this.tabs.length >= MAX_AGENT_TABS || !isAgentAddress(details.url || 'about:blank')))
    )
      return { action: 'deny' };
    return {
      action: 'allow',
      createWindow: (options) => {
        const view = this.webView(options);
        this.adopt(view, 'web', {
          background: details.disposition === 'background-tab',
          after: opener,
          openedByPage: true,
        });
        return view.webContents;
      },
    };
  }

  private load(tab: Tab, url: string): void {
    if (this.agent && !isAgentAddress(url)) return;
    tab.failed = undefined;
    tab.pending = url;
    tab.omitFromRecords = displayAddress(url) !== url;
    void tab.view.webContents.loadURL(url).catch(() => undefined);
    this.changed();
  }

  private find(text: string, forward: boolean, again: boolean): void {
    const contents = this.active?.view.webContents;
    if (contents === undefined || this.finding === undefined) return;
    this.findText = text;
    if (text !== '') {
      contents.findInPage(text, { forward, findNext: !again });
      return;
    }
    contents.stopFindInPage('clearSelection');
    this.finding = { current: 0, total: 0 };
    this.changed();
  }

  private closeFind(focusPage = true): void {
    if (this.finding === undefined) return;
    this.finding = undefined;
    const contents = this.active?.view.webContents;
    if (contents !== undefined && !contents.isDestroyed()) {
      contents.stopFindInPage('clearSelection');
      if (focusPage) contents.focus();
    }
    this.layout();
    this.changed();
  }

  private moveTab(tab: Tab, index: number): void {
    const from = this.tabs.indexOf(tab);
    const to = Math.max(0, Math.min(this.tabs.length - 1, index));
    if (from === to) return;
    this.tabs.splice(from, 1);
    this.tabs.splice(to, 0, tab);
    this.changed();
  }

  private select(tab: Tab, focus = true): void {
    const previous = this.active;
    if (previous !== tab) {
      this.closeFind(false);
      previous?.view.setVisible(false);
      this.active = tab;
    }
    tab.shown = ++this.shows;
    tab.view.setVisible(true);
    if (previous !== tab) this.host.tabVisibilityChanged();
    if (tab.asleep !== undefined && tab.pending === undefined) this.load(tab, tab.asleep.url);
    if (tab.kind === 'web' && !this.agent) this.host.tabSelected(tab.view.webContents);
    this.layout();
    if (focus) tab.view.webContents.focus();
    this.changed();
  }

  private closeTab(tab: Tab, closeEmptyWindow = true): void {
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    const url = tab.view.webContents.isDestroyed() ? '' : this.committed(tab);
    if (!tab.omitFromRecords && isWeb(url) && displayAddress(url) === url) {
      this.reopenable.push(url);
      if (this.reopenable.length > MAX_REOPENABLE) this.reopenable.shift();
    }
    this.discard(tab);
    if (this.gone) return;
    if (this.active === tab) {
      this.active = undefined;
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      if (next !== undefined) this.select(next);
    }
    if (this.tabs.length === 0 && closeEmptyWindow) this.window.close();
    else this.changed();
  }

  private discard(tab: Tab): void {
    const contents = tab.view.webContents;
    if (!this.gone) this.window.contentView.removeChildView(tab.view);
    if (!contents.isDestroyed()) contents.close();
    if (tab.kind === 'web') for (const listener of this.retired) listener(tab.targetId);
  }

  private frame(): WindowFrame {
    return this.agent && !this.window.isFullScreen() ? AGENT_FRAME : NO_FRAME;
  }

  private layout(): void {
    if (this.gone) return;
    const { width, height } = this.window.getContentBounds();
    const frame = this.frame();
    const find = this.finding === undefined ? 0 : FIND_HEIGHT;
    const top = frame.width + TOOLBAR_HEIGHT + find;
    this.toolbar.setBounds({ x: 0, y: 0, width, height });
    const page = this.active?.view;
    page?.setBorderRadius(frame.radius);
    page?.setBounds({
      x: frame.width,
      y: top,
      width: Math.max(0, width - 2 * frame.width),
      height: Math.max(0, height - top - frame.width),
    });
  }

  private committed(tab: Tab): string {
    return tab.failed ?? tab.asleep?.url ?? tab.view.webContents.getURL();
  }

  private address(tab: Tab): string {
    if (tab.kind === 'agents') return AGENTS_ADDRESS;
    const current = tab.view.webContents.getURL();
    if (current.startsWith(ERROR_URL) && tab.failed !== undefined) return tab.failed;
    const url = current === '' ? (tab.asleep?.url ?? '') : current;
    return url.startsWith(NEW_TAB_URL) ? '' : url;
  }

  private title(tab: Tab): string {
    if (tab.failed !== undefined) return displayAddress(tab.failed);
    const address = this.address(tab);
    const safeAddress = displayAddress(address);
    if (tab.omitFromRecords || address !== safeAddress) return safeAddress;
    if (tab.asleep !== undefined) return tab.asleep.title;
    return redactUrlText(tab.view.webContents.getTitle() || address || 'New Tab');
  }

  private icon(tab: Tab): { favicon?: string } {
    const favicon = tab.favicon ?? tab.asleep?.favicon;
    return favicon !== undefined && tab.failed === undefined ? { favicon } : {};
  }

  private describe(tab: Tab): TabState {
    const url = this.committed(tab);
    const title = tab.kind === 'web' && url.startsWith(NEW_TAB_URL) ? 'New Tab' : this.title(tab);
    return { id: tab.id, title, loading: tab.view.webContents.isLoading(), ...this.icon(tab) };
  }

  private recordable(tab: Tab): boolean {
    return !this.agent && tab.kind === 'web' && tab.failed === undefined && !tab.omitFromRecords;
  }

  private remember(tab: Tab): void {
    if (!this.recordable(tab)) return;
    const contents = tab.view.webContents;
    const url = contents.getURL();
    if (!isWeb(url) || contents.isLoading()) return;
    this.host.library.visited({ url, title: this.title(tab), ...this.icon(tab) });
  }

  private tabMenu(tab: Tab): void {
    const contents = tab.view.webContents;
    const canOpen = () => !this.agent || this.tabs.length < MAX_AGENT_TABS;
    const canDuplicate = () => {
      const url = this.address(tab);
      return (
        canOpen() &&
        tab.kind === 'web' &&
        !tab.omitFromRecords &&
        (url === '' || url === 'about:blank' || (restorable(url) && (!this.agent || isAgentAddress(url))))
      );
    };
    const item = (label: string, action: () => void, enabled = true): MenuItemConstructorOptions => ({
      label,
      enabled,
      click: () => {
        if (!this.gone && this.tabs.includes(tab) && !contents.isDestroyed()) action();
      },
    });
    const closeGroup = (others: Tab[]) => {
      if (this.active !== undefined && others.includes(this.active)) this.select(tab);
      for (const other of others.reverse()) this.closeTab(other);
    };
    const muted = contents.audioMuted;
    Menu.buildFromTemplate([
      item(
        'New Tab to the Right',
        () => {
          if (canOpen()) this.createTab(undefined, { after: tab });
        },
        canOpen(),
      ),
      { type: 'separator' },
      item('Reload', () => {
        this.reloadTab(tab);
      }),
      item(
        'Duplicate',
        () => {
          if (canDuplicate()) this.createTab(this.address(tab) || undefined, { after: tab });
        },
        canDuplicate(),
      ),
      item(muted ? 'Unmute Tab' : 'Mute Tab', () => {
        contents.audioMuted = !muted;
      }),
      { type: 'separator' },
      item('Close Tab', () => {
        this.closeTab(tab);
      }),
      item(
        'Close Other Tabs',
        () => {
          closeGroup(this.tabs.filter((other) => other !== tab));
        },
        this.tabs.length > 1,
      ),
      item(
        'Close Tabs to the Right',
        () => {
          closeGroup(this.tabs.slice(this.tabs.indexOf(tab) + 1));
        },
        this.tabs.at(-1) !== tab,
      ),
      item(
        'Reopen Closed Tab',
        () => {
          if (canOpen()) this.reopenClosedTab();
        },
        canOpen() && this.reopenable.length > 0,
      ),
    ]).popup({ window: this.window });
  }

  private contextMenu(tab: Tab, params: ContextMenuParams): void {
    const contents = tab.view.webContents;
    const items: (MenuItemConstructorOptions | Electron.MenuItem)[] = [];
    const openInTab = (label: string, url: string): MenuItemConstructorOptions => ({
      label,
      click: () => {
        const opened = this.adopt(this.webView(), 'web', { background: true, after: tab });
        this.load(opened, url);
      },
    });
    const copy = (label: string, text: string): MenuItemConstructorOptions => ({
      label,
      click: () => {
        void clipboard.writeText(text);
      },
    });
    if (isWeb(params.linkURL)) {
      items.push(openInTab('Open Link in New Tab', params.linkURL), copy('Copy Link Address', params.linkURL));
    }
    if (params.mediaType === 'image' && isWeb(params.srcURL)) {
      items.push(openInTab('Open Image in New Tab', params.srcURL), copy('Copy Image Address', params.srcURL));
    }
    if (items.length > 0) items.push({ type: 'separator' });
    if (params.isEditable) {
      items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    } else if (params.selectionText.trim() !== '') {
      items.push({ role: 'copy' });
    } else {
      items.push(
        {
          label: 'Back',
          enabled: contents.navigationHistory.canGoBack(),
          click: () => {
            contents.navigationHistory.goBack();
          },
        },
        {
          label: 'Forward',
          enabled: contents.navigationHistory.canGoForward(),
          click: () => {
            contents.navigationHistory.goForward();
          },
        },
        {
          label: 'Reload',
          click: () => {
            contents.reload();
          },
        },
      );
    }
    const fromExtensions = this.agent ? [] : this.host.pageMenu(contents, params);
    if (fromExtensions.length > 0) items.push({ type: 'separator' }, ...fromExtensions);
    items.push(
      { type: 'separator' },
      {
        label: 'Inspect',
        click: () => {
          contents.inspectElement(params.x, params.y);
        },
      },
    );
    Menu.buildFromTemplate(items).popup({ window: this.window });
  }
}
