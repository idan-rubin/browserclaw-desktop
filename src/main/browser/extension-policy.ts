import { menuKey, prepareMenuItem, removeMenuChildren, type MenuRegistry } from './extension-menus';
import { wildcard } from './extension-pattern';
import { extensionLabel } from '../extension-access';
import { isWeb } from '../../shared/address';
import type {
  Session,
  IpcMainInvokeEvent,
  IpcMainServiceWorkerInvokeEvent,
  IpcMainServiceWorkerEvent,
  ServiceWorkerMain,
  WebContents,
} from 'electron';

type Fields = Record<string, unknown>;
type InvokeEvent = IpcMainInvokeEvent | IpcMainServiceWorkerInvokeEvent;

function fields(value: unknown): Fields {
  return value !== null && typeof value === 'object' ? (value as Fields) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function url(value: unknown): URL | undefined {
  return typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;
}

const HOST_PATTERN = /^(https?|\*):\/\/(\*|(?:\*\.)?[\w.-]+|\[[\da-f:]+\])(?::(\d+|\*))?\/.*$/i;

function hostGranted(origins: string[], address: unknown, allPorts = false): boolean {
  const target = url(address);
  if (target === undefined || !['http:', 'https:'].includes(target.protocol)) return false;
  return origins.some((pattern) => {
    if (pattern === '<all_urls>') return true;
    const match = HOST_PATTERN.exec(pattern);
    if (match === null) return false;
    const [, scheme, host, port] = match;
    if (scheme !== '*' && scheme !== target.protocol.slice(0, -1)) return false;
    const actualPort = target.port || (target.protocol === 'https:' ? '443' : '80');
    if (port !== undefined && port !== '*' && (allPorts || port !== actualPort)) return false;
    const domain = host?.toLowerCase();
    if (domain?.startsWith('*.') === true) {
      return target.hostname === domain.slice(2) || target.hostname.endsWith(domain.slice(1));
    }
    return domain === '*' || domain === target.hostname;
  });
}

interface Grants {
  permissions: string[];
  origins: string[];
}

// The SDK doesn't track Chrome's temporary activeTab grant. Keep it on the
// clicked tab until a main-frame navigation leaves that origin or the tab closes.
const activeTabs = new WeakMap<Grants, Map<number, string>>();

function grantActiveTab(grants: Grants, contents: WebContents): void {
  const address = url(contents.getURL());
  if (
    !grants.permissions.includes('activeTab') ||
    address === undefined ||
    !['http:', 'https:'].includes(address.protocol)
  )
    return;
  const tabs = activeTabs.get(grants) ?? new Map<number, string>();
  if (tabs.has(contents.id)) return;
  activeTabs.set(grants, tabs);
  const id = contents.id;
  tabs.set(id, address.origin);
  const revoke = (): void => {
    tabs.delete(id);
    contents.off('did-start-navigation', navigation);
    contents.off('did-redirect-navigation', navigation);
    contents.off('did-navigate', committed);
    contents.off('destroyed', revoke);
  };
  const navigation = (event: { isMainFrame: boolean; url: string }): void => {
    if (event.isMainFrame && url(event.url)?.origin !== address.origin) revoke();
  };
  const committed = (_event: unknown, address: string): void => {
    if (url(address)?.origin !== tabs.get(id)) revoke();
  };
  contents.on('did-start-navigation', navigation);
  contents.on('did-redirect-navigation', navigation);
  contents.on('did-navigate', committed);
  contents.once('destroyed', revoke);
}

function tabHost(grants: Grants, tab: Fields): boolean {
  if (hostGranted(grants.origins, tab.url)) return true;
  const active = typeof tab.id === 'number' ? activeTabs.get(grants)?.get(tab.id) : undefined;
  return grants.permissions.includes('activeTab') && active !== undefined && active === url(tab.url)?.origin;
}

function readTab(id: string, grants: Grants, tab: Fields): boolean {
  return (
    visibleDocument(id, tab.url) &&
    (tab.pendingUrl === undefined || visibleDocument(id, tab.pendingUrl)) &&
    (grants.permissions.includes('tabs') || tabHost(grants, tab))
  );
}

function tabFields(id: string, grants: Grants, tab: Fields, values: Fields = tab): Fields {
  if (readTab(id, grants, tab)) return values;
  const copy = { ...values };
  delete copy.url;
  delete copy.pendingUrl;
  delete copy.title;
  delete copy.favIconUrl;
  return copy;
}

const MAX_REQUEST_ITEMS = 128;

function checkLists(...lists: unknown[]): void {
  let count = 0;
  let length = 0;
  for (const list of lists) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || (count += list.length) > MAX_REQUEST_ITEMS) denied();
    for (const value of list as unknown[]) {
      if (typeof value !== 'string' || (length += value.length) > 16_384) denied();
    }
  }
}

// Match tab-query wildcards without passing private title/URL selectors into the SDK,
// which otherwise rewrites cached tab indexes based on its unredacted matches.
function tabQuery(details: Fields): (tab: Fields) => boolean {
  const urls = typeof details.url === 'string' ? [details.url] : details.url;
  checkLists(details.title === undefined ? undefined : [details.title], urls);
  const title = typeof details.title === 'string' ? wildcard(details.title) : undefined;
  const patterns =
    urls === undefined ? undefined : strings(urls).map((pattern) => wildcard(pattern === '<all_urls>' ? '*' : pattern));
  return ({ url, title: text }) =>
    (title === undefined || (typeof text === 'string' && title(text))) &&
    (patterns === undefined || (typeof url === 'string' && patterns.some((matches) => matches(url))));
}

function resultFields(id: string, grants: Grants, result: unknown): unknown {
  if (Array.isArray(result)) return result.map((entry: unknown) => resultFields(id, grants, entry));
  if (result === null || typeof result !== 'object') return result;
  const data = fields(result);
  if (Array.isArray(data.tabs)) return { ...data, tabs: resultFields(id, grants, data.tabs) };
  return tabFields(id, grants, data);
}

// A domain cookie covers its subdomains. Only a grant for its own domain can authorize
// an unscoped enumeration or change event. Secure cookies always require HTTPS access.
function cookieAllowed(grants: Grants, cookie: Fields): boolean {
  const host = typeof cookie.domain === 'string' ? cookie.domain.replace(/^\./, '') : '';
  return (
    host !== '' &&
    (hostGranted(grants.origins, 'https://' + host, true) ||
      (cookie.secure !== true && hostGranted(grants.origins, 'http://' + host, true)))
  );
}

function cookieDomains(grants: Grants, filter: unknown): (string | undefined)[] {
  if (filter !== undefined && typeof filter !== 'string') denied();
  const requested = filter === '' ? undefined : filter?.replace(/^\./, '').toLowerCase();
  const domains = new Set<string>();
  for (const pattern of grants.origins) {
    if (pattern === '<all_urls>') return [requested];
    const match = HOST_PATTERN.exec(pattern);
    const host = match?.[2]?.toLowerCase();
    if (host === undefined || (match?.[3] !== undefined && match[3] !== '*')) continue;
    if (host === '*') return [requested];
    const domain = host.replace(/^\*\./, '');
    if (requested === undefined || domain === requested || domain.endsWith('.' + requested)) domains.add(domain);
    else if (host.startsWith('*.') && requested.endsWith('.' + domain)) domains.add(requested);
  }
  const scopes = [...domains].filter((domain) => {
    for (let dot = domain.indexOf('.'); dot >= 0; dot = domain.indexOf('.', dot + 1)) {
      if (domains.has(domain.slice(dot + 1))) return false;
    }
    return true;
  });
  if (scopes.length > MAX_REQUEST_ITEMS) throw new Error('Specify a URL or domain for this cookie query.');
  return scopes;
}

// Chromium lets HTTP loopback origins overwrite Secure cookies.
function trustworthyHttp(target: URL): boolean {
  const host = target.hostname.replace(/\.$/, '');
  return (
    target.protocol === 'http:' &&
    (host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '[::1]')
  );
}

function cookieMutationAllowed(grants: Grants, address: unknown, cookie: Fields): boolean {
  const target = url(address);
  if (target === undefined || !hostGranted(grants.origins, address, true)) return false;
  const needsSecure = trustworthyHttp(target) || cookie.secure === true || cookie.sameSite === 'no_restriction';
  if (needsSecure && !hostGranted(grants.origins, 'https://' + target.host, true)) return false;
  return cookieAllowed(grants, {
    domain: cookie.domain ?? target.hostname,
    secure: needsSecure || target.protocol === 'https:',
  });
}

function denied(): never {
  throw new Error('This extension does not have access.');
}

const UI_METHODS = new Set([
  'browserAction.getState',
  'browserAction.activate',
  'browserAction.addObserver',
  'browserAction.removeObserver',
]);
const NAMED_APIS = ['cookies', 'webNavigation', 'notifications', 'contextMenus'];

const NATIVE_METHODS = new Set(['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative']);

function menuSelection(id: string, key: unknown): string | number | undefined {
  if (typeof key !== 'string' || !key.startsWith(id + '/')) return;
  try {
    const result: unknown = JSON.parse(key.slice(id.length + 1));
    if (typeof result === 'string' || (typeof result === 'number' && Number.isSafeInteger(result))) return result;
  } catch {
    /* The SDK can synthesize container menu items without a public command. */
  }
  return undefined;
}

function authorizedAPI(grants: Grants, name: string): boolean {
  if (NATIVE_METHODS.has(name)) return false;
  const api = name.split('.')[0] ?? '';
  return !NAMED_APIS.includes(api) || grants.permissions.includes(api);
}

function extensionOrigin(address: unknown, id: string): boolean {
  const actual = url(address);
  return actual?.protocol === 'chrome-extension:' && actual.hostname === id;
}

function visibleDocument(id: string, address: unknown): boolean {
  return isWeb(address) || extensionOrigin(address, id);
}

export function extensionPage(id: string, path: unknown): string | undefined {
  const base = 'chrome-extension://' + id + '/';
  if (typeof path !== 'string' || path === '' || !URL.canParse(path, base)) return undefined;
  const target = new URL(path, base);
  return extensionOrigin(target.href, id) ? target.href : undefined;
}

function toolbarMenuAddresses(id: string, manifest: Fields): boolean {
  const unset = (value: unknown): boolean => value === undefined || value === null || value === '';
  const options = [manifest.options_page, fields(manifest.options_ui).page].filter((page) => !unset(page));
  const home = manifest.homepage_url;
  return options.every((page) => extensionPage(id, page) !== undefined) && (unset(home) || isWeb(home));
}

function extensionNavigation(id: string, address: unknown): boolean {
  const target = url(address);
  return (
    target?.protocol === 'https:' ||
    target?.protocol === 'http:' ||
    target?.href === 'about:blank' ||
    extensionPage(id, address) !== undefined
  );
}

function senderOrigin(event: InvokeEvent): string | undefined {
  return event.type === 'service-worker' ? event.serviceWorker.scope : event.senderFrame?.origin;
}

type Listener =
  { type: 'frame'; host: WebContents; extensionId: string } | { type: 'service-worker'; extensionId: string };

type WorkerListener = (event: IpcMainServiceWorkerEvent, extensionId: string, eventName: string) => void;

interface Router {
  delegate: { onAddListener: WorkerListener; onRemoveListener: WorkerListener };
  onExtensionMessage(event: InvokeEvent, id: string | undefined, method: string, ...args: unknown[]): Promise<unknown>;
  addListener(listener: Listener, id: string, name: string): void;
  sendEvent(id: string | undefined, name: string, ...args: unknown[]): void;
  listeners: Map<string, Listener[]>;
  filterListeners(keep: (listener: Listener) => boolean): void;
}

// This is the subset of the pinned SDK's internal interface used by this adapter.
interface ExtensionSDK {
  ctx: {
    router: Router;
    session: Session;
    store: { getTabById(id: number): WebContents | undefined };
  };
  api: {
    contextMenus: MenuRegistry;
    permissions: { permissionMap: Map<string, Grants> };
    browserAction: { getPopupUrl(id: string, tabId: number): string | undefined };
  };
}

/** electron-chrome-extensions 4.10.0 delegates extension IPC to this router. Apply the
 * user's grants in the main process before invoking handlers and before delivering data. */
export function enforceExtensionAccess(
  instance: unknown,
  toolbarSession: Session,
  selectedTab: (toolbar: WebContents) => number | undefined,
): void {
  const sdk = instance as ExtensionSDK;
  const { router, store, session } = sdk.ctx;
  const visibleTab = (id: string, tabId: unknown): boolean =>
    typeof tabId === 'number' && visibleDocument(id, store.getTabById(tabId)?.getURL());
  const invoke = router.onExtensionMessage.bind(router);
  const add = router.addListener.bind(router);
  const permissions = sdk.api.permissions.permissionMap;
  const action = sdk.api.browserAction;
  const popup = action.getPopupUrl.bind(action);
  // Includes popups read directly from an installed manifest and the toolbar menu.
  action.getPopupUrl = (id, tabId) => extensionPage(id, popup(id, tabId));

  // The SDK drops the worker identity before addListener/removeListener. Bind its two
  // worker IPC handlers to the actual scope before accepting a subscription change.
  const secured = new WeakSet<ServiceWorkerMain>();
  session.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
    if (runningStatus !== 'starting') return;
    const worker = session.serviceWorkers.getWorkerFromVersionID(versionId);
    if (worker === undefined || secured.has(worker) || url(worker.scope)?.protocol !== 'chrome-extension:') return;
    secured.add(worker);
    const bind = (channel: string, handle: WorkerListener): void => {
      worker.ipc.removeListener(channel, handle);
      worker.ipc.on(channel, (event, id: unknown, name: unknown) => {
        if (typeof id === 'string' && typeof name === 'string' && extensionOrigin(event.serviceWorker.scope, id)) {
          handle(event, id, name);
        }
      });
    };
    bind('crx-add-listener', router.delegate.onAddListener);
    bind('crx-remove-listener', router.delegate.onRemoveListener);
  });

  router.onExtensionMessage = async (event, id, method, ...args: unknown[]): Promise<unknown> => {
    if (UI_METHODS.has(method)) {
      if (
        event.type !== 'frame' ||
        event.sender.session !== toolbarSession ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== 'browserclaw://app/renderer/browser/index.html'
      )
        denied();
      const click = fields(args[0]);
      if (method === 'browserAction.activate' && click.eventType === 'click' && typeof click.extensionId === 'string') {
        const active = selectedTab(event.sender);
        if (active === undefined || active < 0 || click.tabId !== active) denied();
        const target = store.getTabById(active);
        if (target === undefined) denied();
        const grants = permissions.get(click.extensionId);
        if (grants !== undefined) grantActiveTab(grants, target);
      }
      if (method === 'browserAction.activate' && click.eventType === 'contextmenu') {
        const id = click.extensionId;
        const extension = typeof id === 'string' ? session.extensions.getExtension(id) : null;
        if (extension === null || !toolbarMenuAddresses(extension.id, fields(extension.manifest))) denied();
      }
      return invoke(event, undefined, method, ...args);
    }
    if (typeof id !== 'string' || !extensionOrigin(senderOrigin(event), id)) denied();
    const extension = session.extensions.getExtension(id);
    if (extension === null) denied();
    const grants = permissions.get(id);
    if (grants === undefined) denied();
    if (!authorizedAPI(grants, method)) denied();
    const details = fields(args[0]);
    if (method.startsWith('browserAction.') && details.tabId !== undefined) {
      const tab = details.tabId;
      if (typeof tab !== 'number' || store.getTabById(tab) === undefined) denied();
    }
    if (method === 'notifications.create') {
      const index = typeof args[0] === 'string' ? 1 : 0;
      const options = fields(args[index]);
      if (
        typeof options.title !== 'string' ||
        options.title === '' ||
        typeof options.message !== 'string' ||
        options.message === ''
      )
        denied();
      const name = extensionLabel(extension.name);
      args[index] = {
        ...options,
        title: `Extension ${id}`,
        message: `${name} — ${options.title}\n${options.message}`,
        ...(options.type === 'list' && Array.isArray(options.items)
          ? { items: [{ title: name, message: options.title }, ...(options.items as unknown[])] }
          : {}),
      };
    }
    if (method === 'notifications.update') {
      const { priority, silent } = fields(args[1]);
      args[1] = { priority, silent };
    }
    if (method === 'contextMenus.create') args[0] = prepareMenuItem(sdk.api.contextMenus, id, details);
    if (method === 'contextMenus.remove') {
      const key = menuKey(id, args[0]);
      removeMenuChildren(sdk.api.contextMenus, id, key);
      args[0] = key;
    }
    if (method === 'tabs.create' || method === 'tabs.update' || method === 'windows.create') {
      const target = method === 'tabs.update' && typeof args[0] !== 'object' ? fields(args[1]).url : details.url;
      const addresses = Array.isArray(target) && method === 'windows.create' ? target : [target];
      if (target !== undefined) {
        checkLists(addresses);
        if (!addresses.every((address: unknown) => extensionNavigation(id, address))) denied();
      }
    }
    if (
      method === 'browserAction.setPopup' &&
      details.popup != null &&
      details.popup !== '' &&
      extensionPage(id, details.popup) === undefined
    )
      denied();
    if (method === 'runtime.openOptionsPage') {
      const manifest = fields(extension.manifest);
      if (extensionPage(id, fields(manifest.options_ui).page ?? manifest.options_page) === undefined) denied();
    }

    if (method.startsWith('permissions.')) checkLists(details.permissions, details.origins);
    if (method === 'permissions.request' || method === 'permissions.remove') {
      const manifest = fields(extension.manifest);
      const optional = strings(manifest.optional_permissions);
      const optionalHosts = strings(manifest.optional_host_permissions);
      const names = strings(details.permissions);
      const hosts = strings(details.origins);
      if (method === 'permissions.request' && names.includes('nativeMessaging')) return false;
      if (method === 'permissions.remove') {
        if (names.some((p) => !optional.includes(p)) || hosts.some((p) => !optionalHosts.includes(p))) return false;
        if (names.includes('activeTab')) activeTabs.delete(grants);
        grants.permissions = grants.permissions.filter((p) => !names.includes(p));
        grants.origins = grants.origins.filter((p) => !hosts.includes(p));
        return true;
      }
      // Optional permissions were included in browserclaw's installation approval.
      if (
        names.some((p) => !optional.includes(p) && !grants.permissions.includes(p)) ||
        hosts.some((p) => !optionalHosts.includes(p) && !grants.origins.includes(p))
      )
        return false;
      grants.permissions = [...new Set([...grants.permissions, ...names])];
      grants.origins = [...new Set([...grants.origins, ...hosts])];
      return true;
    }

    if (method.startsWith('cookies.') && method !== 'cookies.getAllCookieStores') {
      if ((method !== 'cookies.getAll' || details.url !== undefined) && !hostGranted(grants.origins, details.url, true))
        denied();
      if (method === 'cookies.set' && !cookieMutationAllowed(grants, details.url, details)) denied();
    }
    if (method === 'cookies.remove') {
      if (typeof details.url !== 'string' || typeof details.name !== 'string') denied();
      const [cookie] = await session.cookies.get({ url: details.url, name: details.name });
      if (
        permissions.get(id) !== grants ||
        !authorizedAPI(grants, method) ||
        !hostGranted(grants.origins, details.url, true)
      )
        denied();
      if (cookie === undefined || !cookieMutationAllowed(grants, details.url, fields(cookie))) return null;
      // Electron's remove(url, name) can select a parent-domain cookie at deletion time.
      // Expiring the authorized cookie by its precise domain, path and name avoids that race.
      await session.cookies.set({
        url: details.url,
        name: cookie.name,
        value: '',
        path: cookie.path ?? '/',
        expirationDate: 1,
        secure: cookie.secure === true,
        httpOnly: cookie.httpOnly === true,
        sameSite: cookie.sameSite,
        ...(cookie.hostOnly === false && cookie.domain !== undefined ? { domain: cookie.domain } : {}),
      });
      return { url: details.url, name: details.name };
    }
    // This legacy SDK method applies CSS to WebContents, which can change documents
    // after authorization. MV3 extensions can use Chromium's permission-checked scripting API.
    if (method === 'tabs.insertCSS') denied();
    const filterTabs =
      method === 'tabs.query' && (details.url !== undefined || details.title !== undefined)
        ? tabQuery(details)
        : undefined;
    if (filterTabs !== undefined) {
      const publicQuery = { ...details };
      delete publicQuery.url;
      delete publicQuery.title;
      args[0] = publicQuery;
    }
    let result: unknown;
    if (method === 'cookies.getAll' && details.url === undefined) {
      const cookies: unknown[] = [];
      const origins = grants.origins;
      for (const domain of cookieDomains(grants, details.domain)) {
        if (permissions.get(id) !== grants || grants.origins !== origins || !authorizedAPI(grants, method)) denied();
        const scoped = await invoke(event, id, method, { ...details, domain });
        if (Array.isArray(scoped)) for (const cookie of scoped) cookies.push(cookie);
      }
      result = cookies;
    } else {
      result = await invoke(event, id, method, ...args);
    }
    // Recheck grants if the extension was unloaded or optional access was revoked mid-call.
    if (permissions.get(id) !== grants || !authorizedAPI(grants, method)) denied();
    if (method === 'cookies.getAll') {
      return Array.isArray(result) ? result.filter((cookie: unknown) => cookieAllowed(grants, fields(cookie))) : [];
    }
    if (method === 'cookies.get' || method === 'cookies.set') {
      return cookieAllowed(grants, fields(result)) ? result : null;
    }
    if (method.startsWith('webNavigation.')) {
      const visible = visibleTab(id, details.tabId);
      if (Array.isArray(result))
        return visible ? result.filter((frame: unknown) => visibleDocument(id, fields(frame).url)) : [];
      return visible && visibleDocument(id, fields(result).url) ? result : null;
    }
    if (method.startsWith('tabs.') || method.startsWith('windows.')) {
      if (filterTabs !== undefined && Array.isArray(result)) {
        return result.filter((value: unknown) => {
          const tab = fields(value);
          return readTab(id, grants, tab) && filterTabs(tab);
        });
      }
      return resultFields(id, grants, result);
    }
    return result;
  };
  const validRecipient = (listener: Listener): boolean =>
    listener.type === 'service-worker' ||
    (!listener.host.isDestroyed() && extensionOrigin(listener.host.mainFrame.origin, listener.extensionId));
  router.addListener = (listener, id, name) => {
    const grants = permissions.get(id);
    if (grants !== undefined && authorizedAPI(grants, name) && validRecipient(listener)) add(listener, id, name);
  };
  router.sendEvent = (targetId, name, ...args: unknown[]) => {
    if (!router.listeners.has(name)) return;
    const navigation = name.startsWith('webNavigation.') ? fields(args[0]) : undefined;
    if (name === 'contextMenus.onClicked') {
      if (targetId === undefined) return;
      const info = fields(args[0]);
      const selected = menuSelection(targetId, info.menuItemId);
      if (selected === undefined) return;
      const { parentMenuItemId, ...clicked } = info;
      const parent = menuSelection(targetId, parentMenuItemId);
      args[0] = { ...clicked, menuItemId: selected, ...(parent === undefined ? {} : { parentMenuItemId: parent }) };
    }
    // The SDK stores a WebContents for frame listeners. It may have navigated since registration.
    router.filterListeners(validRecipient);
    for (const listener of router.listeners.get(name) ?? []) {
      const id = listener.extensionId;
      if (targetId !== undefined && id !== targetId) continue;
      const grants = permissions.get(id);
      if (grants === undefined) continue;
      const allowed = (): boolean =>
        permissions.get(id) === grants &&
        authorizedAPI(grants, name) &&
        (navigation === undefined ||
          (visibleDocument(id, navigation.url) && (navigation.frameId === 0 || visibleTab(id, navigation.tabId)))) &&
        (name !== 'cookies.onChanged' || cookieAllowed(grants, fields(fields(args[0]).cookie)));
      if (!allowed()) continue;
      const deliver = (recipient: Pick<WebContents, 'send'>): void => {
        if (!allowed()) return;
        if (router.listeners.get(name)?.includes(listener) !== true) return;
        let visible = args;
        if (name === 'tabs.onUpdated') {
          const tab = fields(args[2]);
          const change = tabFields(id, grants, tab, fields(args[1]));
          if (Object.keys(change).length === 0) return;
          visible = [args[0], change, tabFields(id, grants, tab)];
        } else if (name === 'tabs.onCreated' || name === 'browserAction.onClicked' || name.startsWith('windows.')) {
          visible = args.map((value) => resultFields(id, grants, value));
        } else if (name === 'contextMenus.onClicked') {
          visible = [args[0], resultFields(id, grants, args[1])];
        }
        recipient.send('crx-' + name, ...visible);
      };
      if (listener.type === 'frame') deliver(listener.host.mainFrame);
      else {
        // Worker startup is asynchronous. Check the current grant just before delivery.
        void session.serviceWorkers
          .startWorkerForScope('chrome-extension://' + id + '/')
          .then(deliver)
          .catch(() => undefined);
      }
    }
  };
}
