import type { ContextMenuParams, MenuItem, MenuItemConstructorOptions, WebContents } from 'electron';
import { isWeb } from '../../shared/address';
import { extensionName } from '../extension-access';
import { wildcard } from './extension-pattern';

type Fields = Record<string, unknown>;
const TYPES = new Set(['normal', 'checkbox', 'radio', 'separator']);
const CONTEXTS = new Set([
  'all',
  'page',
  'frame',
  'selection',
  'link',
  'editable',
  'image',
  'video',
  'audio',
  'launcher',
  'browser_action',
  'page_action',
  'action',
]);
const MAX_ITEMS_PER_EXTENSION = 64;
const MAX_ITEMS = 256;
const MAX_FILTERS_PER_EXTENSION = 128;
const MAX_FILTERS = 512;
const MAX_MENU_DEPTH = 8;
const MAX_ADDRESS = 8192;
const filters = Symbol('menu filters');
const invalid = (): never => {
  throw new Error('Invalid extension menu item or menu limit reached.');
};

interface Pattern {
  scheme: string;
  host: string;
  port: string;
  path: (value: string) => boolean;
}

interface Item extends Fields {
  id: string;
  parentId?: string;
  title?: string;
  [filters]: { document: Pattern[]; target: Pattern[] };
}

export interface MenuRegistry {
  menus: Map<string, Map<string, Item>>;
}

interface BuildOptions {
  props: { title?: string; checked?: boolean };
  params?: ContextMenuParams;
}

interface NativeMenus extends MenuRegistry {
  buildMenuItem(opts: BuildOptions): MenuItemConstructorOptions;
  buildMenuItemsForExtension: (this: NativeMenus, id: string, kind: string) => MenuItem[];
  buildMenuItemsForParams: (this: NativeMenus, contents: WebContents, params: ContextMenuParams) => MenuItem[];
}

interface MenuStore {
  getActiveTabOfCurrentWindow(): WebContents | undefined;
  buildMenuItems(id: string, kind: string): MenuItem[];
}

export function menuKey(id: string, value: unknown): string {
  if (typeof value === 'string' ? value.length === 0 || value.length > 128 : !Number.isSafeInteger(value)) invalid();
  return id + '/' + JSON.stringify(value);
}

function parsePatterns(value: unknown): Pattern[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return invalid();
  return value.map((pattern: unknown) => {
    if (typeof pattern !== 'string' || pattern.length > 1024) return invalid();
    if (pattern === '<all_urls>') return { scheme: 'all', host: '*', port: '', path: wildcard('*') };
    const match = /^(https?|wss?|ftp|file|\*):\/\/(\*|(?:\*\.)?[\w.-]+|\[[\da-f:]+\]|)(?::(\*|\d{1,5}))?(\/.*)$/i.exec(
      pattern,
    );
    if (match === null) return invalid();
    const [, rawScheme = '', rawHost = '', port = '', path = ''] = match;
    const scheme = rawScheme.toLowerCase();
    if ((!rawHost && scheme !== 'file') || (port !== '*' && Number(port) > 65535)) return invalid();
    return { scheme, host: rawHost.toLowerCase(), port, path: wildcard(path) };
  });
}

function matches(pattern: Pattern, address: URL): boolean {
  const scheme = address.protocol.slice(0, -1);
  if (pattern.scheme === 'all') return ['http', 'https', 'ws', 'wss', 'ftp', 'file'].includes(scheme);
  if (pattern.scheme === '*' ? scheme !== 'https' && scheme !== 'http' : scheme !== pattern.scheme) return false;
  if (pattern.port !== '' && pattern.port !== '*') {
    const defaults: Record<string, string> = { https: '443', http: '80', wss: '443', ws: '80', ftp: '21' };
    if ((address.port || defaults[scheme]) !== pattern.port) return false;
  }
  const host = pattern.host;
  if (host.startsWith('*.')) {
    if (address.hostname !== host.slice(2) && !address.hostname.endsWith(host.slice(1))) return false;
  } else if (host !== '*' && host !== address.hostname) return false;
  return pattern.path(address.pathname + address.search);
}

const allowed = (patterns: Pattern[], address: URL | null): boolean =>
  patterns.length === 0 || (address !== null && patterns.some((pattern) => matches(pattern, address)));

function menuAddress(raw: string | undefined): URL | null {
  return raw !== undefined && raw.length <= MAX_ADDRESS ? URL.parse(raw) : null;
}

export function prepareMenuItem(registry: MenuRegistry, owner: string, details: Fields): Item {
  const id = menuKey(owner, details.id);
  const parentId = details.parentId === undefined ? undefined : menuKey(owner, details.parentId);
  const held = registry.menus.get(owner);
  if (held?.has(id) === true || (held?.size ?? 0) >= MAX_ITEMS_PER_EXTENSION) invalid();
  let parent = parentId;
  for (let depth = 1; parent !== undefined; depth++) {
    const item = held?.get(parent);
    if (item === undefined || depth >= MAX_MENU_DEPTH) return invalid();
    parent = item.parentId;
  }
  const type = details.type ?? 'normal';
  if (typeof type !== 'string' || !TYPES.has(type)) invalid();
  const title = details.title ?? '';
  if (typeof title !== 'string' || title.length > 256 || (!title && type !== 'separator')) return invalid();
  const contexts = typeof details.contexts === 'string' ? [details.contexts] : (details.contexts ?? ['page']);
  if (
    !Array.isArray(contexts) ||
    contexts.length > CONTEXTS.size ||
    !contexts.every((context: unknown) => typeof context === 'string' && CONTEXTS.has(context))
  )
    return invalid();
  const document = parsePatterns(details.documentUrlPatterns);
  const target = parsePatterns(details.targetUrlPatterns);
  let count = 0;
  const added = document.length + target.length;
  let patterns = added;
  for (const [id, items] of registry.menus) {
    count += items.size;
    let held = 0;
    for (const item of items.values()) held += item[filters].document.length + item[filters].target.length;
    if (id === owner && held + added > MAX_FILTERS_PER_EXTENSION) invalid();
    patterns += held;
  }
  if (count >= MAX_ITEMS || patterns > MAX_FILTERS) invalid();
  const item: Item = {
    id,
    type,
    title,
    contexts: contexts.map((context: string) => (context === 'action' ? 'browser_action' : context)),
    [filters]: { document, target },
  };
  if (parentId !== undefined) item.parentId = parentId;
  for (const key of ['enabled', 'visible', 'checked']) {
    if (details[key] !== undefined) {
      if (typeof details[key] !== 'boolean') invalid();
      item[key] = details[key];
    }
  }
  return item;
}

export function removeMenuChildren(registry: MenuRegistry, owner: string, parent: string): void {
  const items = registry.menus.get(owner);
  if (items?.has(parent) !== true) return;
  const removed = new Set([parent]);
  for (const [key, item] of items) {
    if (item.parentId !== undefined && removed.has(item.parentId)) {
      items.delete(key);
      removed.add(key);
    }
  }
}

export function protectMenuRendering(instance: unknown): void {
  const adapter = instance as { api: { contextMenus: NativeMenus }; ctx: { store: MenuStore } };
  const sdk = adapter.api.contextMenus;
  const scoped = (id: string, document: URL | null, target?: URL | null): NativeMenus => {
    const visible = new Map<string, Item>();
    for (const [key, item] of sdk.menus.get(id) ?? []) {
      const rule = item[filters];
      if (allowed(rule.document, document) && (target === undefined || allowed(rule.target, target)))
        visible.set(key, item);
    }
    // The SDK reads this.menus synchronously from the receiver.
    const view = Object.create(sdk) as NativeMenus;
    view.menus = new Map([[id, visible]]);
    return view;
  };
  const buildItem = sdk.buildMenuItem.bind(sdk);
  sdk.buildMenuItem = (options) => {
    const title = options.props.title ?? '';
    const selection = options.params?.selectionText.slice(0, 128);
    const item = buildItem({ ...options, props: { ...options.props, title: '' } });
    if (options.props.checked !== undefined) item.checked = options.props.checked;
    item.label = (selection === undefined || selection === '' ? title : title.replaceAll('%s', () => selection)).slice(
      0,
      256,
    );
    return item;
  };
  const build = sdk.buildMenuItemsForParams;
  sdk.buildMenuItemsForParams = (contents, params) => {
    let document = menuAddress(params.frameURL || params.pageURL);
    let owners: Iterable<string> = sdk.menus.keys();
    if (!isWeb(params.pageURL)) {
      const frame = params.frame;
      if (
        document?.protocol !== 'chrome-extension:' ||
        !frame ||
        frame.isDestroyed() ||
        frame !== contents.mainFrame ||
        frame.origin !== `chrome-extension://${document.hostname}` ||
        frame.url !== params.pageURL ||
        contents.getURL() !== params.pageURL ||
        document.href !== params.pageURL
      )
        return [];
      owners = [document.hostname];
    } else if (!isWeb(document?.href)) {
      const frame = params.frame;
      if (
        document?.protocol !== 'about:' ||
        (document.pathname !== 'blank' && document.pathname !== 'srcdoc') ||
        !frame ||
        frame.isDestroyed() ||
        frame.top !== contents.mainFrame ||
        contents.getURL() !== params.pageURL ||
        frame.url !== params.frameURL ||
        !isWeb(frame.origin)
      )
        return [];
      let parent = frame.parent;
      while (parent !== null && parent.origin === frame.origin && !isWeb(parent.url)) parent = parent.parent;
      if (parent?.origin !== frame.origin || !isWeb(parent.url)) return [];
      document = menuAddress(parent.url);
    }
    const targetUrl = params.srcURL || params.linkURL;
    const target = targetUrl ? menuAddress(targetUrl) : undefined;
    const result: MenuItem[] = [];
    for (const id of owners) {
      try {
        result.push(...build.call(scoped(id, document, target), contents, params));
      } catch (error) {
        console.warn('browserclaw desktop could not display an extension menu.', error);
      }
    }
    return result;
  };
  const store = adapter.ctx.store;
  store.buildMenuItems = (id, kind) => {
    try {
      const active = store.getActiveTabOfCurrentWindow();
      const view = scoped(id, menuAddress(active?.getURL()));
      const items = view.buildMenuItemsForExtension(id, kind);
      for (const item of items) {
        if (item.type !== 'separator') item.label = `Extension command — ${extensionName(item.label)}`;
      }
      return items;
    } catch (error) {
      console.warn('browserclaw desktop could not display an extension action menu.', error);
      return [];
    }
  };
}
