const SITE_PATTERN = /^(?:\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)\//i;
const PORT = /:(?:\*|\d+)$/;
const MESSAGE_NAME = /^__MSG_(\w+)__$/;
const EVERY_SITE = '*';
const MAX_REVIEW_TEXT = 16_384;
const MAX_GRANT_DATA = 256 * 1024;
const MAX_RESOURCE_CHECKS = 65_536;

class PermissionReviewLimit extends Error {}

function tooLarge(): never {
  throw new PermissionReviewLimit(
    'The requested extension permissions are too large to review. The extension cannot be approved.',
  );
}

function reviewText(text: string): string {
  return text.length <= MAX_REVIEW_TEXT ? text : tooLarge();
}
const ACCESS_KEYS = new Set([
  'permissions',
  'optional_permissions',
  'host_permissions',
  'optional_host_permissions',
  'content_scripts',
  'web_accessible_resources',
]);
const PLAIN_KEYS = new Set([
  'action',
  'author',
  'background',
  'commands',
  'content_security_policy',
  'cross_origin_embedder_policy',
  'cross_origin_opener_policy',
  'default_locale',
  'description',
  'differential_fingerprint',
  'homepage_url',
  'icons',
  'incognito',
  'key',
  'manifest_version',
  'minimum_chrome_version',
  'name',
  'offline_enabled',
  'options_page',
  'options_ui',
  'sandbox',
  'short_name',
  'side_panel',
  'storage',
  'update_url',
  'version',
  'version_name',
]);

type Fields = Record<string, unknown>;

interface Access {
  sites: Set<string>;
  features: Set<string>;
}

function fields(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function site(pattern: string): string | undefined {
  if (pattern === '<all_urls>') return EVERY_SITE;
  const host = SITE_PATTERN.exec(pattern)?.[1]?.replace(PORT, '');
  return host === '' ? undefined : host;
}

function abilities(manifest: Fields): string[] {
  return Object.entries(manifest).flatMap(([key, value]) => {
    if (ACCESS_KEYS.has(key) || PLAIN_KEYS.has(key) || value === null || value === '' || value === false) return [];
    if (key === 'devtools_page') return ['developer tools'];
    if (key !== 'externally_connectable') return [key];
    const { matches, ids } = fields(value);
    const senders = [
      ...strings(matches).map((pattern) => `messages from websites at ${site(pattern) ?? pattern}`),
      ...strings(ids).map((id) => `messages from the extension ${id}`),
    ];
    return senders.length > 0 ? senders : [key];
  });
}

function access(manifest: unknown): Access {
  const { permissions, optional_permissions, host_permissions, optional_host_permissions, content_scripts } =
    fields(manifest);
  const named = [...strings(permissions), ...strings(optional_permissions)];
  const scripted = (Array.isArray(content_scripts) ? content_scripts : []).flatMap((script) =>
    strings(fields(script).matches),
  );
  const patterns = [...strings(host_permissions), ...strings(optional_host_permissions), ...scripted];
  return {
    sites: new Set([
      ...named.flatMap((name) => site(name) ?? []),
      ...patterns.map((pattern) => site(pattern) ?? pattern),
    ]),
    features: new Set([...named.filter((name) => site(name) === undefined), ...abilities(fields(manifest))]),
  };
}

function listed(sites: string[]): string {
  const broad = sites.filter((name) => name.includes('*'));
  const exact = sites.filter((name) => !name.includes('*'));
  return [...broad, ...exact].join(', ');
}

const FEATURE_DETAILS = new Map<string, string>([
  ['tabs', 'Tab access reveals full addresses, titles, and icon URLs across all personal web tabs.'],
  [
    'webNavigation',
    'Navigation access reveals page and embedded-frame addresses as you browse across all personal web tabs.',
  ],
  ['activeTab', 'Clicking the extension temporarily gives it access to the current site in that personal tab.'],
  [
    'cookies',
    'Cookie access can read and change cookies, including sign-in cookies, on sites the extension can access.',
  ],
  [
    'contextMenus',
    'Choosing its context menu item can share the page address, selected text, and selected link on any personal web tab.',
  ],
  [
    'nativeMessaging',
    'keela disables native messaging. Features that depend on a separate desktop program may be unavailable.',
  ],
  ['scripting', 'Scripting can run code on sites the extension can access.'],
]);

function featureDetails(permissions: Iterable<string>): string[] {
  return [...new Set(permissions)].flatMap((name) => FEATURE_DETAILS.get(name) ?? []);
}

export function describeAccess(manifest: unknown): string {
  return reviewText(summary(manifest).text);
}

function summary(manifest: unknown): { text: string; features: Set<string> } {
  const { sites, features } = access(manifest);
  const reach = sites.has(EVERY_SITE)
    ? ['It can read and change your data on all websites.']
    : sites.size > 0
      ? [`It can read and change your data on: ${listed([...sites])}.`]
      : [];
  for (const group of resourceGroups(manifest)) features.add(resourceLabel(group));
  const lines = [...reach];
  if (features.size > 0) lines.push(`It ${reach.length > 0 ? 'also ' : ''}asks for: ${[...features].join(', ')}.`);
  lines.push(...featureDetails(features), 'It can open, navigate, and close personal tabs and windows.');
  return { text: lines.join('\n'), features };
}

interface Grant {
  kind: 'feature' | 'host' | 'script' | 'style' | 'connection' | 'extension-sender' | 'manifest';
  permission: string;
  optional?: boolean;
  restrictions?: string;
  label: string;
  wording?: [string, string];
}

const worded = (before: string, permission: string, after = ''): Pick<Grant, 'permission' | 'label' | 'wording'> => ({
  permission,
  label: before + permission + after,
  wording: [before, after],
});

// Keep each declaration as two sets. Every listed file is exposed to every
// listed recipient without allocating an entry or label for each pair.
interface ResourceGroup {
  files: Set<string>;
  recipients: Set<string>;
  dynamic: boolean;
}

function resourceGroups(manifest: unknown): ResourceGroup[] {
  const declarations = fields(manifest).web_accessible_resources;
  const groups: ResourceGroup[] = [];
  for (const entry of Array.isArray(declarations) ? declarations : []) {
    const data = fields(entry);
    const files = new Set(strings(data.resources));
    const recipients = new Set([
      ...strings(data.matches).map((site) => 'website ' + site),
      ...strings(data.extension_ids).map((id) => 'extension ' + id),
    ]);
    if (files.size > 0 && recipients.size > 0)
      groups.push({ files, recipients, dynamic: data.use_dynamic_url === true });
  }
  return groups;
}

function resourceLabel(group: ResourceGroup): string {
  const files = [...group.files].join(', ');
  const recipients = [...group.recipients].join(', ');
  return `expose ${files} to ${recipients} at a ${group.dynamic ? 'temporary' : 'stable'} address`;
}

// An existing declaration can cover all requested files for many recipients.
// Cache that answer once per file set. Split older declarations can also
// cover the files jointly. If proving coverage costs too much, ask for approval.
function addedResources(approved: unknown, offered: unknown): ResourceGroup[] {
  const key = (group: ResourceGroup): string =>
    JSON.stringify([group.dynamic, [...group.files].sort(), [...group.recipients].sort()]);
  const unchanged = new Set<string>();
  const stable = new Map<string, Set<string>[]>();
  const dynamic = new Map<string, Set<string>[]>();
  for (const group of resourceGroups(approved)) {
    unchanged.add(key(group));
    const index = group.dynamic ? dynamic : stable;
    for (const recipient of group.recipients) {
      const sets = index.get(recipient) ?? [];
      sets.push(group.files);
      index.set(recipient, sets);
    }
  }
  let remaining = MAX_RESOURCE_CHECKS;
  return resourceGroups(offered).filter((group) => {
    if (unchanged.has(key(group))) return false;
    const index = group.dynamic ? dynamic : stable;
    const full = new Map<Set<string>, boolean>();
    const files = [...group.files];
    for (const recipient of group.recipients) {
      const sets = index.get(recipient);
      if (sets === undefined || sets.length > remaining) return true;
      remaining -= sets.length;
      let covered = false;
      for (const set of sets) {
        if (!full.has(set)) {
          if (files.length > remaining) return true;
          remaining -= files.length;
          full.set(
            set,
            files.every((file) => set.has(file)),
          );
        }
        if (full.get(set) === true) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      const checks = files.length * sets.length;
      if (checks > remaining) return true;
      remaining -= checks;
      if (!files.every((file) => sets.some((set) => set.has(file)))) return true;
    }
    return false;
  });
}

// The short hostnames in the install summary are display labels. Update approval
// compares the original match patterns, the kind of authority, and its conditions.
function grants(manifest: unknown): Grant[] {
  const data = fields(manifest);
  const result: Grant[] = [];
  let size = 0;
  const add = (grant: Grant): void => {
    // In particular, frame settings can be shared by many content-script patterns.
    size += grant.label.length + (grant.restrictions?.length ?? 0) + 1;
    if (size > MAX_GRANT_DATA) tooLarge();
    result.push(grant);
  };
  for (const optional of [false, true]) {
    const prefix = optional ? 'optional_' : '';
    const hosts = strings(data[prefix + 'host_permissions']);
    for (const permission of strings(data[prefix + 'permissions'])) {
      if (permission === 'nativeMessaging') continue;
      if (permission === '<all_urls>' || SITE_PATTERN.test(permission)) hosts.push(permission);
      else add({ kind: 'feature', optional, ...worded(optional ? 'optional ' : '', permission) });
    }
    for (const permission of hosts) {
      add({
        kind: 'host',
        optional,
        ...worded(`${optional ? 'optional' : 'required'} site access to `, permission),
      });
    }
  }
  for (const script of Array.isArray(data.content_scripts) ? data.content_scripts : []) {
    // Keep selectors and frame/execution settings together for each registration.
    // Script and stylesheet filenames can change without extending its authority.
    const { matches, js, css, ...settings } = fields(script);
    const stylesOnly = strings(js).length === 0 && strings(css).length > 0;
    const rules = Object.entries(settings)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, Array.isArray(value) ? [...(value as unknown[])].sort() : value]);
    const restrictions = JSON.stringify(rules);
    const scope =
      rules.length === 0
        ? 'all matching pages with default frame settings'
        : rules.map(([key, value]) => `${String(key)} = ${JSON.stringify(value)}`).join(', ');
    for (const permission of strings(matches)) {
      add({
        kind: stylesOnly ? 'style' : 'script',
        restrictions,
        ...worded(`${stylesOnly ? 'stylesheets' : 'content scripts'} on `, permission, ` (${scope})`),
      });
    }
  }
  for (const [key, value] of Object.entries(data)) {
    if (ACCESS_KEYS.has(key) || PLAIN_KEYS.has(key) || value === null || value === '' || value === false) continue;
    if (key === 'externally_connectable') {
      const { matches, ids, ...settings } = fields(value);
      const restrictions = JSON.stringify(settings);
      for (const permission of strings(matches)) {
        add({ kind: 'connection', restrictions, ...worded('messages from websites at ', permission) });
      }
      for (const permission of strings(ids)) {
        add({ kind: 'extension-sender', ...worded('messages from the extension ', permission) });
      }
    } else {
      const restrictions = key === 'devtools_page' ? '' : JSON.stringify(value);
      add({
        kind: 'manifest',
        permission: key,
        restrictions,
        label: key === 'devtools_page' ? 'developer tools' : key,
      });
    }
  }
  // Omitting externally_connectable restores Chrome's default of accepting messages from all extensions.
  if (data.externally_connectable == null) {
    add({ kind: 'extension-sender', permission: '*', label: 'messages from all extensions' });
  }
  return result;
}

export function installAccessDetails(manifest: unknown): string {
  const { text, features } = summary(manifest);
  const lines = new Map<string, { before: string; after: string; permissions: Set<string> }>();
  for (const { label, permission, wording } of grants(manifest)) {
    if (features.has(label)) continue;
    const [before, after] = wording ?? [label, ''];
    const line = lines.get(before + '\n' + after) ?? { before, after, permissions: new Set<string>() };
    if (wording !== undefined) line.permissions.add(permission);
    lines.set(before + '\n' + after, line);
  }
  const exact = [...lines.values()].map(
    ({ before, after, permissions }) => before + [...permissions].join(', ') + after,
  );
  return reviewText([text, ...exact].join('\n'));
}

function addedGrants(approved: unknown, offered: unknown): Grant[] {
  const held = new Map<string, { required: Set<string>; optional: Set<string> }>();
  const scope = (grant: Grant): string => grant.kind + '/' + (grant.restrictions ?? '');
  let prior: Grant[];
  try {
    prior = grants(approved);
  } catch (error) {
    // A saved installation may predate these bounds. Review the offered grants
    // in full when the old list cannot establish what was previously approved.
    if (error instanceof PermissionReviewLimit) return grants(offered);
    throw error;
  }
  for (const grant of prior) {
    const key = scope(grant);
    const entries = held.get(key) ?? { required: new Set<string>(), optional: new Set<string>() };
    (grant.optional === true ? entries.optional : entries.required).add(grant.permission);
    held.set(key, entries);
  }
  return grants(offered).filter((grant) => {
    const entries = held.get(scope(grant));
    if (entries === undefined) return true;
    const has = (name: string): boolean =>
      entries.required.has(name) || (grant.optional === true && entries.optional.has(name));
    if (has(grant.permission)) return false;
    if (grant.kind === 'extension-sender') return !has('*');
    return !has('<all_urls>') || !/^(?:https?|wss?|ftp|file|\*):\/\//i.test(grant.permission);
  });
}

export function describeIncrease(approved: unknown, offered: unknown): string {
  const added = addedGrants(approved, offered);
  const labels = new Set([
    ...addedResources(approved, offered).map(resourceLabel),
    ...added.map((grant) => grant.label),
  ]);
  if (labels.size === 0) return '';
  const details = featureDetails(added.filter((grant) => grant.kind === 'feature').map((grant) => grant.permission));
  return reviewText([`It would also ask for: ${[...labels].join(', ')}.`, ...details].join('\n'));
}

export function asksForMore(approved: unknown, offered: unknown): boolean {
  try {
    return addedGrants(approved, offered).length > 0 || addedResources(approved, offered).length > 0;
  } catch (error) {
    if (error instanceof PermissionReviewLimit) return true;
    throw error;
  }
}

export function extensionName(name: string): string {
  const plain = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  const short = /^.{0,72}/u.exec(plain)?.[0] ?? '';
  return short + (short.length < plain.length ? '…' : '');
}

export const extensionLabel = (name: string): string => JSON.stringify(extensionName(name));

export function menuOwnerNames(extensions: Iterable<{ id: string; name: string }>): Map<string, string> {
  const named = [...extensions].map(({ id, name }) => ({ id, name: extensionName(name) || id }));
  const shared = (name: string): boolean => named.filter((other) => other.name === name).length > 1;
  return new Map(named.map(({ id, name }) => [id, shared(name) ? `${name} (${id})` : name]));
}

export function messageName(text: unknown): string | undefined {
  return typeof text === 'string' ? MESSAGE_NAME.exec(text)?.[1] : undefined;
}

export function message(catalog: unknown, name: string): string | undefined {
  const entry = Object.entries(fields(catalog)).find(([key]) => key.toLowerCase() === name.toLowerCase());
  const text = fields(entry?.[1]).message;
  return typeof text === 'string' && text !== '' ? text : undefined;
}
