import { app, dialog, screen, session, systemPreferences } from 'electron';
import type { Session, WebContents } from 'electron';
import { basename, join } from 'node:path';
import { isAgentAddress } from '../../shared/address';
import { waitForPopupGuard } from '../popup-guard';
import type { AgentBrowserState, WindowCommand } from '../../shared/api';
import type { Library } from '../library';
import { permissionOrigin, question, requested } from '../permissions';
import type { Device, Permissions } from '../permissions';
import type { Frame, SavedWindow, SessionStore } from '../session-store';
import { handle, listen, trust } from '../trusted-ipc';
import { canRequestSystemAccess, hiddenReaderOn } from './background-pages';
import { Extensions } from './extensions';
import { serveOwnPages } from './own-pages';
import { AGENT_PARTITION, KeelaWindow, PARTITION, SIGN_IN_PARTITION } from './window';

const NEW_TAB_TILES = 'renderer/newtab/tiles.json';
const TILES_SHOWN = 8;

export interface AgentControls {
  state(): AgentBrowserState;
  open(): Promise<void>;
  close(): Promise<void>;
  takeControl(): void;
  handBack(): void;
}

const COMMANDS = new Set<WindowCommand['type']>([
  'new-tab',
  'select-tab',
  'close-tab',
  'move-tab',
  'find',
  'close-find',
  'navigate',
  'back',
  'forward',
  'reload',
  'stop',
  'focus-page',
  'toggle-bookmark',
  'open-agents',
  'take-control',
  'hand-back',
]);
const GRANTED_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);
const SAVE_DELAY_MS = 1000;
const MIN_VISIBLE = { width: 120, height: 60 };

function onScreen(bounds: Frame): boolean {
  return screen.getAllDisplays().some(({ workArea }) => {
    const width = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const height = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    return width >= MIN_VISIBLE.width && height >= MIN_VISIBLE.height;
  });
}

function command(value: unknown): WindowCommand | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, id, text, index, forward, again } = value as Record<string, unknown>;
  if (typeof type !== 'string' || !COMMANDS.has(type as WindowCommand['type'])) return undefined;
  if ((type === 'select-tab' || type === 'close-tab' || type === 'move-tab') && typeof id !== 'number')
    return undefined;
  if (type === 'move-tab' && !Number.isInteger(index)) return undefined;
  if ((type === 'navigate' || type === 'find') && (typeof text !== 'string' || text.length > 8192)) return undefined;
  if (type === 'find' && (typeof forward !== 'boolean' || typeof again !== 'boolean')) return undefined;
  return value as WindowCommand;
}

function saveDownloads(browsing: Session): void {
  browsing.on('will-download', (event, item, contents) => {
    if (!canRequestSystemAccess(contents)) {
      event.preventDefault();
      return;
    }
    const name = basename(item.getFilename());
    item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), name) });
    item.once('done', (_done, state) => {
      if (state === 'completed') app.dock?.downloadFinished(item.getSavePath());
    });
  });
}

async function systemAllows(devices: readonly Device[]): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  for (const name of devices) {
    if ((name === 'camera' || name === 'microphone') && !(await systemPreferences.askForMediaAccess(name)))
      return false;
  }
  return true;
}

const opensInTab = (url: string | undefined): string | undefined =>
  url !== undefined && /^(https?|chrome-extension):\/\//i.test(url) ? url : undefined;

export class BrowserShell {
  agent: AgentControls | undefined;
  readonly extensions: Extensions;
  private readonly windows = new Set<KeelaWindow>();
  private front: KeelaWindow | undefined;
  private saving: NodeJS.Timeout | undefined;
  private frozen = false;
  private readyForWindows = false;

  constructor(
    readonly library: Library,
    readonly permissions: Permissions,
    readonly agentPermissions: Permissions,
    private readonly sessions: SessionStore,
    localFilesAllowed: boolean,
  ) {
    const browsing = session.fromPartition(PARTITION);
    serveOwnPages(session.defaultSession);
    serveOwnPages(browsing, {
      [NEW_TAB_TILES]: () =>
        library
          .bookmarks()
          .slice(0, TILES_SHOWN)
          .map(({ url, title, favicon }) => ({ url, title, favicon })),
    });
    saveDownloads(browsing);
    this.guard(browsing, permissions);
    if (!localFilesAllowed)
      browsing.protocol.handle(
        'file',
        () => new Response('Use npm start to open local files safely.', { status: 403 }),
      );
    const agent = session.fromPartition(AGENT_PARTITION);
    agent.protocol.handle('file', () => new Response(null, { status: 403 }));
    agent.webRequest.onBeforeRequest((details, decide) => {
      if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') {
        decide({});
        return;
      }
      if (!isAgentAddress(details.url) && details.url !== 'about:srcdoc') {
        decide({ cancel: true });
        return;
      }
      void waitForPopupGuard(details).then(
        (ready) => {
          decide({ cancel: !ready });
        },
        () => {
          decide({ cancel: true });
        },
      );
    });
    agent.on('will-download', (event) => {
      event.preventDefault();
    });
    const signIn = session.fromPartition(SIGN_IN_PARTITION);
    signIn.protocol.handle('file', () => new Response(null, { status: 403 }));
    signIn.webRequest.onBeforeRequest((details, decide) => {
      const document = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
      decide({ cancel: document && !isAgentAddress(details.url) && details.url !== 'about:srcdoc' });
    });
    signIn.on('will-download', (event) => {
      event.preventDefault();
    });
    signIn.setPermissionRequestHandler((_contents, _permission, decide) => {
      decide(false);
    });
    signIn.setPermissionCheckHandler(() => false);
    this.guard(agent, agentPermissions);
    this.extensions = new Extensions(browsing, {
      createTab: (url, active) => {
        const window = this.mine() ?? this.open();
        return [window.openTab(opensInTab(url), active), window.window];
      },
      selectTab: (contents) => {
        this.holder(contents)?.showContents(contents);
      },
      removeTab: (contents) => {
        this.holder(contents)?.closeContents(contents);
      },
      createWindow: (url) => {
        const address = opensInTab(url);
        return this.open(address === undefined ? {} : { address }).window;
      },
      removeWindow: (window) => {
        void this.keela(window)?.close();
      },
      selectedTab: (toolbar) => this.windowOf(toolbar)?.state().activeContentsId,
      windowOf: (contents) => this.holder(contents)?.window,
    });
    library.onChange(() => {
      this.refresh();
    });
    handle('window:get-state', (event) => this.windowOf(event.sender)?.state());
    listen('window:command', (event, raw) => {
      const requested = command(raw);
      if (requested !== undefined) this.windowOf(event.sender)?.run(requested);
    });
  }

  // Resolves with the installed extensions that are not running, so the person decides whether to browse without them.
  async start(): Promise<string[]> {
    let timeout: NodeJS.Timeout | undefined;
    const slow = new Promise<string[]>((resolve) => {
      timeout = setTimeout(() => {
        resolve(['An installed extension has not finished starting after one minute.']);
      }, 60_000);
    });
    const starting = this.extensions.start();
    try {
      const unstarted = await Promise.race([starting, slow]);
      this.readyForWindows = true;
      return unstarted;
    } finally {
      clearTimeout(timeout);
    }
  }

  restore(): boolean {
    const saved = this.sessions.load();
    for (const window of saved) this.open({ saved: window });
    return saved.length > 0;
  }

  freeze(): void {
    if (this.frozen) return;
    clearTimeout(this.saving);
    this.save();
    this.frozen = true;
  }

  open(options: { agent?: boolean; address?: string; saved?: SavedWindow } = {}): KeelaWindow {
    if (!this.readyForWindows) throw new Error('keela is still loading your extensions.');
    const window = new KeelaWindow(
      {
        library: this.library,
        agentBrowser: () => this.agent?.state() ?? { running: false },
        trust,
        focused: (focused) => {
          this.front = focused;
        },
        touched: () => {
          this.touched();
        },
        closing: (closing) => {
          const mine = [...this.windows].filter((candidate) => !candidate.agent);
          if (process.platform !== 'darwin' && mine.length === 1 && mine[0] === closing) this.freeze();
        },
        tabAdded: (contents, owner) => {
          this.extensions.addTab(contents, owner.window);
        },
        tabSelected: (contents) => {
          this.extensions.selectTab(contents);
        },
        pageMenu: (contents, params) => this.extensions.menuItems(contents, params),
        opensInBackground: process.env.BROWSERCLAW_KEELA_TEST === '1',
        openAgents: () => {
          this.openAgents(window);
        },
        takeControl: () => {
          this.agent?.takeControl();
        },
        handBack: () => {
          this.agent?.handBack();
        },
      },
      options.agent === true,
    );
    this.windows.add(window);
    this.front = window;
    void window.closed.then(() => {
      this.windows.delete(window);
      if (this.front === window) this.front = [...this.windows].at(-1);
      this.touched();
    });
    const { saved } = options;
    if (saved === undefined) window.newTab(options.address, { keepFocus: options.agent === true });
    else {
      if (saved.bounds !== undefined && onScreen(saved.bounds)) window.window.setBounds(saved.bounds);
      window.restore(saved);
    }
    return window;
  }

  private touched(): void {
    if (this.frozen || this.saving !== undefined) return;
    this.saving = setTimeout(() => {
      this.saving = undefined;
      this.save();
    }, SAVE_DELAY_MS);
  }

  private save(): void {
    if (!this.frozen) this.sessions.save([...this.windows].flatMap((window) => window.snapshot() ?? []));
  }

  openLink(url: string): void {
    if (!/^(https?|file):/i.test(url)) return;
    this.openPersonalTab(url);
  }

  current(): KeelaWindow | undefined {
    return this.front;
  }

  count(): number {
    return this.windows.size;
  }

  refresh(): void {
    for (const window of this.windows) window.changed();
  }

  clearHistory(): void {
    for (const window of this.windows) window.forgetClosedTabs();
    if (!this.library.clearHistory())
      dialog.showErrorBox(
        'Could not clear saved history',
        'History was cleared in this session. The saved history file could not be updated.',
      );
  }

  openPersonalTab(url: string): void {
    const window = this.mine();
    if (window === undefined) this.open({ address: url }).focus();
    else {
      window.newTab(url);
      window.focus();
    }
  }

  openAgents(source = this.current()): void {
    const window = source !== undefined && !source.agent ? source : (this.mine() ?? this.open());
    window.openAgents(window === source);
    window.focus();
  }

  private guard(browsing: Session, permissions: Permissions): void {
    browsing.setPermissionRequestHandler((contents, permission, decide, details) => {
      if (!canRequestSystemAccess(contents)) {
        decide(false);
        return;
      }
      if (GRANTED_PERMISSIONS.has(permission)) {
        decide(browsing !== session.fromPartition(AGENT_PARTITION));
        return;
      }
      const devices = requested(permission, 'mediaTypes' in details ? details.mediaTypes : undefined);
      const origin = permissionOrigin(details.requestingUrl);
      if (devices === undefined || origin === undefined) {
        decide(false);
        return;
      }
      const owner = this.holder(contents);
      if (owner === undefined) {
        decide(false);
        return;
      }
      const ask = async (): Promise<boolean> => {
        const { response } = await dialog.showMessageBox(owner.window, {
          type: 'question',
          message: question(origin, devices),
          detail: 'keela remembers your answer. You can reset it in the Site Permissions menu.',
          buttons: ['Allow', 'Don’t Allow'],
          defaultId: 1,
          cancelId: 1,
        });
        return response === 0;
      };
      void permissions
        .request(origin, devices, ask, () => systemAllows(devices))
        .then(decide, () => {
          decide(false);
          dialog.showErrorBox(
            'Permission request failed',
            'keela could not apply the permission decision. Access was denied.',
          );
        });
    });
    browsing.setPermissionCheckHandler((contents, permission, origin, details) => {
      if (contents === null ? hiddenReaderOn(origin, details.embeddingOrigin) : !canRequestSystemAccess(contents))
        return false;
      if (GRANTED_PERMISSIONS.has(permission)) return browsing !== session.fromPartition(AGENT_PARTITION);
      const devices = requested(permission, details.mediaType === undefined ? undefined : [details.mediaType]);
      const webOrigin = permissionOrigin(origin);
      return devices !== undefined && webOrigin !== undefined && permissions.answer(webOrigin, devices) === true;
    });
  }

  async resetSitePermissions(profile: 'Personal' | 'Agent', origin: string): Promise<void> {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: `Reset saved permissions for ${origin}?`,
      detail: `The ${profile.toLowerCase()} profile will ask again for camera, microphone, location and notifications. Close any tabs using this site to end access already in progress.`,
      buttons: ['Cancel', 'Reset Permissions'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    const permissions = profile === 'Personal' ? this.permissions : this.agentPermissions;
    try {
      permissions.reset(origin);
    } catch {
      dialog.showErrorBox(
        'Could not reset site permissions',
        'The previous permissions are still saved. Check that keela can write to its app data folder, then try again.',
      );
    }
  }

  private mine(): KeelaWindow | undefined {
    return [this.front, ...this.windows].find((window) => window !== undefined && !window.agent);
  }

  private holder(contents: WebContents): KeelaWindow | undefined {
    return [...this.windows].find((window) => window.holds(contents));
  }

  private keela(window: Electron.BaseWindow): KeelaWindow | undefined {
    return [...this.windows].find((candidate) => candidate.window === window);
  }

  private windowOf(contents: WebContents): KeelaWindow | undefined {
    return [...this.windows].find((window) => window.toolbar.webContents === contents);
  }
}
