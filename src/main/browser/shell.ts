import { app, dialog, screen, session, systemPreferences } from 'electron';
import type { Certificate, MessageBoxOptions, Session, WebContents } from 'electron';
import { isAgentAddress } from '../../shared/address';
import { waitForPopupGuard } from '../popup-guard';
import type { AgentBrowserState, WindowCommand } from '../../shared/api';
import { saveDownloads } from '../downloads';
import { hiddenReaderOn } from '../hidden-readers';
import type { Library } from '../library';
import { permissionOrigin, permissionSite, question, requested } from '../permissions';
import type { Device, Permissions } from '../permissions';
import type { Frame, SavedWindow, SessionStore } from '../session-store';
import { handle, listen, trust } from '../trusted-ipc';
import { startedWithin } from '../unstarted-extensions';
import { canRequestSystemAccess } from './background-pages';
import { Extensions } from './extensions';
import { serveOwnPages } from './own-pages';
import { AGENT_PARTITION, BrowserclawWindow, PARTITION, SIGN_IN_PARTITION } from './window';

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
const GRANTED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write']);
const DOCUMENT_TYPES = new Set(['mainFrame', 'subFrame', 'object']);
const SAVE_DELAY_MS = 1000;
const CERTIFICATES_SHOWN = 4;
const REMEMBERED = 'browserclaw remembers your answer. You can reset it in the Site Permissions menu.';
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

function downloadFinished(path: string): void {
  app.dock?.downloadFinished(path);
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

function certificateLabel({ subject, subjectName, issuer, issuerName, validExpiry }: Certificate): string {
  const expiry = new Date(validExpiry * 1000);
  const date = expiry.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const state = expiry.getTime() < Date.now() ? 'expired' : 'expires';
  return `${subject.commonName || subjectName} — issued by ${issuer.commonName || issuerName}, ${state} ${date}`;
}

type Visibility = (shown: boolean) => void;
type CertificateAnswer = { certificate: Certificate | undefined } | undefined;

export class BrowserShell {
  agent: AgentControls | undefined;
  readonly extensions: Extensions;
  private readonly windows = new Set<BrowserclawWindow>();
  private front: BrowserclawWindow | undefined;
  private saving: NodeJS.Timeout | undefined;
  private frozen = false;
  private readyForWindows = false;
  private readonly visibility = new Map<WebContents, Set<Visibility>>();
  private readonly certificateChoices = new Map<string, Promise<CertificateAnswer>>();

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
    saveDownloads(browsing, {
      folder: () => app.getPath('downloads'),
      clicked: 'save',
      unclicked: 'ask',
      allowed: canRequestSystemAccess,
      finished: downloadFinished,
    });
    this.guard(browsing, permissions);
    if (!localFilesAllowed)
      browsing.protocol.handle(
        'file',
        () => new Response('Use npm start to open local files safely.', { status: 403 }),
      );
    const agent = session.fromPartition(AGENT_PARTITION);
    agent.protocol.handle('file', () => new Response(null, { status: 403 }));
    agent.webRequest.onBeforeRequest((details, decide) => {
      if (!DOCUMENT_TYPES.has(details.resourceType)) {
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
    saveDownloads(agent, {
      folder: () => app.getPath('downloads'),
      clicked: 'ask',
      unclicked: 'refuse',
      allowed: canRequestSystemAccess,
      finished: downloadFinished,
    });
    const signIn = session.fromPartition(SIGN_IN_PARTITION);
    signIn.protocol.handle('file', () => new Response(null, { status: 403 }));
    signIn.webRequest.onBeforeRequest((details, decide) => {
      const document = DOCUMENT_TYPES.has(details.resourceType);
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
        void this.appWindow(window)?.close();
      },
      selectedTab: (toolbar) => this.windowOf(toolbar)?.state().activeContentsId,
      windowOf: (contents) => this.holder(contents)?.window,
    });
    library.onChange(() => {
      this.refresh();
    });
    app.on('select-client-certificate', (event, contents, hostAndPort, certificates, callback) => {
      event.preventDefault();
      void this.chooseCertificate(contents, hostAndPort, certificates).then(
        (answer) => {
          if (answer !== undefined) callback(answer.certificate);
        },
        () => {
          callback();
        },
      );
    });
    handle('window:get-state', (event) => this.windowOf(event.sender)?.state());
    listen('window:command', (event, raw) => {
      const requested = command(raw);
      if (requested !== undefined) this.windowOf(event.sender)?.run(requested);
    });
  }

  start(): Promise<string[]> {
    return startedWithin(this.extensions.start(), 60_000);
  }

  allowWindows(): void {
    this.readyForWindows = true;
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
    this.library.flush();
    this.frozen = true;
  }

  open(options: { agent?: boolean; address?: string; saved?: SavedWindow } = {}): BrowserclawWindow {
    if (!this.readyForWindows) throw new Error('browserclaw is still loading your extensions.');
    const agent = options.agent === true;
    const touched = (): void => {
      if (!agent) this.touched();
    };
    const window = new BrowserclawWindow(
      {
        library: this.library,
        agentBrowser: () => this.agent?.state() ?? { running: false },
        trust,
        focused: (focused) => {
          this.front = focused;
        },
        touched,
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
        tabVisibility: (contents, shown) => {
          for (const listener of [...(this.visibility.get(contents) ?? [])]) listener(shown);
        },
        pageMenu: (contents, params) => this.extensions.menuItems(contents, params),
        opensInBackground: process.env.BROWSERCLAW_TEST === '1',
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
      agent,
    );
    this.windows.add(window);
    this.front = window;
    void window.closed.then(() => {
      this.windows.delete(window);
      if (this.front === window) this.front = [...this.windows].at(-1);
      touched();
    });
    const { saved } = options;
    if (saved === undefined) window.newTab(options.address, { keepFocus: agent });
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

  current(): BrowserclawWindow | undefined {
    return this.front;
  }

  count(): number {
    return this.windows.size;
  }

  refresh(): void {
    for (const window of this.windows) window.changed();
  }

  clearHistory(): void {
    for (const window of this.windows) window.clearHistory();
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
    const agentProfile = browsing === session.fromPartition(AGENT_PARTITION);
    browsing.setPermissionRequestHandler((contents, permission, decide, details) => {
      if (!canRequestSystemAccess(contents)) {
        decide(false);
        return;
      }
      if (GRANTED_PERMISSIONS.has(permission)) {
        decide(!agentProfile);
        return;
      }
      const devices = requested(permission, 'mediaTypes' in details ? details.mediaTypes : undefined);
      const site =
        devices === undefined ? undefined : permissionSite(contents.mainFrame.url, details.requestingUrl, devices);
      if (devices === undefined || site === undefined || (agentProfile && devices.includes('pointer'))) {
        decide(false);
        return;
      }
      const ask = async (): Promise<boolean | undefined> => {
        const response = await this.askWhileShown(
          contents,
          {
            type: 'question',
            message: question(site, devices),
            detail: devices.includes('pointer') ? 'Press Esc to get your pointer back. ' + REMEMBERED : REMEMBERED,
            buttons: ['Allow', 'Don’t Allow'],
            defaultId: 1,
            cancelId: 1,
          },
          agentProfile,
        );
        return response === undefined ? undefined : response === 0;
      };
      const answer = async (): Promise<boolean> => {
        if (this.holder(contents) === undefined) return false;
        if (
          !agentProfile &&
          permissions.answer(site, devices) === undefined &&
          (await this.whenShown(contents)) === undefined
        )
          return false;
        return permissions.request(site, devices, ask, () => systemAllows(devices));
      };
      void answer().then(decide, () => {
        decide(false);
        dialog.showErrorBox(
          'Permission request failed',
          'browserclaw could not apply the permission decision. Access was denied.',
        );
      });
    });
    browsing.setPermissionCheckHandler((contents, permission, origin, details) => {
      if (
        contents === null
          ? hiddenReaderOn(browsing, origin, details.embeddingOrigin)
          : !canRequestSystemAccess(contents)
      )
        return false;
      if (GRANTED_PERMISSIONS.has(permission)) return !agentProfile;
      const devices = requested(permission, details.mediaType === undefined ? undefined : [details.mediaType]);
      if (devices === undefined) return false;
      const embedding = contents?.mainFrame.url ?? details.embeddingOrigin ?? origin;
      const site = permissionSite(embedding, origin, devices);
      return site !== undefined && permissions.answer(site, devices) === true;
    });
  }

  private async chooseCertificate(
    contents: WebContents | null,
    hostAndPort: string,
    certificates: Certificate[],
  ): Promise<CertificateAnswer> {
    // Electron passes net::HostPortPair::ToString() for this TLS request.
    const site = permissionOrigin(`https://${hostAndPort}`);
    if (
      contents === null ||
      site === undefined ||
      certificates.length === 0 ||
      contents.session !== session.fromPartition(PARTITION) ||
      !canRequestSystemAccess(contents)
    )
      return { certificate: undefined };
    for (let pending = this.certificateChoices.get(hostAndPort); pending !== undefined;) {
      const chosen = await pending;
      if (chosen !== undefined) {
        const fingerprint = chosen.certificate?.fingerprint;
        return { certificate: certificates.find((certificate) => certificate.fingerprint === fingerprint) };
      }
      pending = this.certificateChoices.get(hostAndPort);
    }
    const choice = this.askForCertificate(contents, site, certificates);
    this.certificateChoices.set(hostAndPort, choice);
    try {
      return await choice;
    } finally {
      if (this.certificateChoices.get(hostAndPort) === choice) this.certificateChoices.delete(hostAndPort);
    }
  }

  private async askForCertificate(
    contents: WebContents,
    site: string,
    certificates: Certificate[],
  ): Promise<CertificateAnswer> {
    let offset = 0;
    for (;;) {
      const offered = certificates.slice(offset, offset + CERTIFICATES_SHOWN);
      const buttons = offered.map(certificateLabel);
      const cancelId = buttons.push('Don’t Send') - 1;
      if (certificates.length > CERTIFICATES_SHOWN) buttons.push('More Certificates…');
      const response = await this.askWhileShown(contents, {
        type: 'question',
        message: `Send a certificate to ${site}?`,
        detail: 'The site can see the name, email address and organization in the certificate you choose.',
        buttons,
        defaultId: cancelId,
        cancelId,
      });
      if (response === undefined) return undefined;
      if (response === cancelId) return { certificate: undefined };
      if (response < offered.length) return { certificate: offered[response] };
      offset += offered.length;
      if (offset === certificates.length) offset = 0;
    }
  }

  private watch(contents: WebContents, visibility: Visibility, gone: () => void): () => void {
    const listeners = this.visibility.get(contents) ?? new Set<Visibility>();
    this.visibility.set(contents, listeners.add(visibility));
    contents.once('destroyed', gone);
    contents.on('did-navigate', gone);
    return () => {
      listeners.delete(visibility);
      if (listeners.size === 0) this.visibility.delete(contents);
      contents.off('destroyed', gone);
      contents.off('did-navigate', gone);
    };
  }

  private async whenShown(contents: WebContents): Promise<BrowserclawWindow | undefined> {
    const owner = (): BrowserclawWindow | undefined => (contents.isDestroyed() ? undefined : this.holder(contents));
    const current = owner();
    if (current === undefined || current.showing(contents)) return current;
    let finish: (window: BrowserclawWindow | undefined) => void = () => undefined;
    const shown = new Promise<BrowserclawWindow | undefined>((resolve) => {
      finish = resolve;
    });
    const unwatch = this.watch(
      contents,
      (visible) => {
        if (visible) finish(owner());
      },
      () => {
        finish(undefined);
      },
    );
    try {
      return await shown;
    } finally {
      unwatch();
    }
  }

  private async askWhileShown(
    contents: WebContents,
    options: MessageBoxOptions,
    bringForward = false,
  ): Promise<number | undefined> {
    for (;;) {
      if (bringForward) this.holder(contents)?.showContents(contents);
      const owner = await this.whenShown(contents);
      if (owner === undefined) return undefined;
      const response = await this.prompt(owner, contents, options, !bringForward);
      if (response !== 'hidden') return response;
    }
  }

  private async prompt(
    owner: BrowserclawWindow,
    contents: WebContents,
    options: MessageBoxOptions,
    closeWhenHidden: boolean,
  ): Promise<number | 'hidden' | undefined> {
    const controller = new AbortController();
    const ended = { gone: false };
    const unwatch = this.watch(
      contents,
      (visible) => {
        if (!visible && closeWhenHidden) controller.abort('hidden');
      },
      () => {
        ended.gone = true;
        controller.abort();
      },
    );
    try {
      if (!owner.showing(contents)) return 'hidden';
      const { response } = await dialog.showMessageBox(owner.window, { ...options, signal: controller.signal });
      if (!controller.signal.aborted) return response;
      return controller.signal.reason === 'hidden' && !ended.gone ? 'hidden' : undefined;
    } finally {
      unwatch();
    }
  }

  async resetSitePermissions(profile: 'Personal' | 'Agent', origin: string): Promise<void> {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: `Reset saved permissions for ${origin}?`,
      detail: `The ${profile.toLowerCase()} profile will ask again for camera, microphone, location, notifications and pointer lock. Close any tabs using this site to end access already in progress.`,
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
        'The previous permissions are still saved. Check that browserclaw can write to its app data folder, then try again.',
      );
    }
  }

  private mine(): BrowserclawWindow | undefined {
    return [this.front, ...this.windows].find((window) => window !== undefined && !window.agent);
  }

  private holder(contents: WebContents): BrowserclawWindow | undefined {
    return [...this.windows].find((window) => window.holds(contents));
  }

  private appWindow(window: Electron.BaseWindow): BrowserclawWindow | undefined {
    return [...this.windows].find((candidate) => candidate.window === window);
  }

  private windowOf(contents: WebContents): BrowserclawWindow | undefined {
    return [...this.windows].find((window) => window.toolbar.webContents === contents);
  }
}
