const SITE_PATTERN = /^(?:\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)\//i;
const PORT = /:(?:\*|\d+)$/;
const MESSAGE_NAME = /^__MSG_(\w+)__$/;
const EVERY_SITE = '*';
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
  return summary(manifest).text;
}

function summary(manifest: unknown): { text: string; features: Set<string> } {
  const { sites, features } = access(manifest);
  const reach = sites.has(EVERY_SITE)
    ? ['It can read and change your data on all websites.']
    : sites.size > 0
      ? [`It can read and change your data on: ${listed([...sites])}.`]
      : [];
  for (const resource of resourceGrants(fields(manifest))) features.add(resource.label);
  const lines = [...reach];
  if (features.size > 0) lines.push(`It ${reach.length > 0 ? 'also ' : ''}asks for: ${[...features].join(', ')}.`);
  lines.push(...featureDetails(features), 'It can open, navigate, and close personal tabs and windows.');
  return { text: lines.join('\n'), features };
}

interface Grant {
  kind: 'feature' | 'host' | 'script' | 'style' | 'connection' | 'extension-sender' | 'resource' | 'manifest';
  permission: string;
  optional?: boolean;
  restrictions?: string;
  label: string;
  // The label's words before and after the permission, when other permissions can share them.
  wording?: [string, string];
}

const worded = (before: string, permission: string, after = ''): Pick<Grant, 'permission' | 'label' | 'wording'> => ({
  permission,
  label: before + permission + after,
  wording: [before, after],
});

// A resource declaration links files, their recipients, and whether their URLs are stable.
function resourceGrants(manifest: Fields): Grant[] {
  const result: Grant[] = [];
  for (const entry of Array.isArray(manifest.web_accessible_resources) ? manifest.web_accessible_resources : []) {
    const data = fields(entry);
    const recipients = [
      ...strings(data.matches).map((match) => `website ${match}`),
      ...strings(data.extension_ids).map((id) => `extension ${id}`),
    ];
    for (const recipient of recipients) {
      for (const resource of strings(data.resources)) {
        const dynamic = data.use_dynamic_url === true;
        result.push({
          kind: 'resource',
          permission: recipient,
          restrictions: JSON.stringify([resource, dynamic]),
          label: `expose ${resource} to ${recipient} at a ${dynamic ? 'temporary' : 'stable'} address`,
        });
      }
    }
  }
  return result;
}

// The short hostnames in the install summary are display labels. Update approval
// compares the original match patterns, the kind of authority, and its conditions.
function grants(manifest: unknown): Grant[] {
  const data = fields(manifest);
  const result = resourceGrants(data);
  for (const optional of [false, true]) {
    const prefix = optional ? 'optional_' : '';
    const hosts = strings(data[prefix + 'host_permissions']);
    for (const permission of strings(data[prefix + 'permissions'])) {
      if (permission === 'nativeMessaging') continue;
      if (permission === '<all_urls>' || SITE_PATTERN.test(permission)) hosts.push(permission);
      else result.push({ kind: 'feature', optional, ...worded(optional ? 'optional ' : '', permission) });
    }
    for (const permission of hosts) {
      result.push({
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
      result.push({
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
        result.push({ kind: 'connection', restrictions, ...worded('messages from websites at ', permission) });
      }
      for (const permission of strings(ids)) {
        result.push({ kind: 'extension-sender', ...worded('messages from the extension ', permission) });
      }
    } else {
      const restrictions = key === 'devtools_page' ? '' : JSON.stringify(value);
      result.push({
        kind: 'manifest',
        permission: key,
        restrictions,
        label: key === 'devtools_page' ? 'developer tools' : key,
      });
    }
  }
  // Omitting externally_connectable restores Chrome's default of accepting messages from all extensions.
  if (data.externally_connectable == null) {
    result.push({ kind: 'extension-sender', permission: '*', label: 'messages from all extensions' });
  }
  return result;
}

// The summary names every feature in full. The lines after it give the exact patterns it shortens and the
// conditions it leaves out, with the patterns that share a wording on one line.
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
  return [text, ...exact].join('\n');
}

function covers(approved: Grant, offered: Grant): boolean {
  if (
    approved.kind !== offered.kind ||
    (approved.optional === true && offered.optional !== true) ||
    approved.restrictions !== offered.restrictions
  )
    return false;
  if (approved.permission === offered.permission) return true;
  if (approved.kind === 'extension-sender') return approved.permission === '*';
  // Otherwise require approval unless the older pattern unambiguously covers it.
  return approved.permission === '<all_urls>' && /^(?:https?|wss?|ftp|file|\*):\/\//i.test(offered.permission);
}

export function describeIncrease(approved: unknown, offered: unknown): string {
  const had = grants(approved);
  const added = grants(offered).filter((grant) => !had.some((prior) => covers(prior, grant)));
  const labels = [...new Set(added.map((grant) => grant.label))];
  if (labels.length === 0) return '';
  const details = featureDetails(added.filter((grant) => grant.kind === 'feature').map((grant) => grant.permission));
  return [`It would also ask for: ${labels.join(', ')}.`, ...details].join('\n');
}

export const asksForMore = (approved: unknown, offered: unknown): boolean => describeIncrease(approved, offered) !== '';

export function extensionLabel(name: string): string {
  const plain = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  const short = /^.{0,72}/u.exec(plain)?.[0] ?? '';
  return JSON.stringify(short + (short.length < plain.length ? '…' : ''));
}

export function messageName(text: unknown): string | undefined {
  return typeof text === 'string' ? MESSAGE_NAME.exec(text)?.[1] : undefined;
}

export function message(catalog: unknown, name: string): string | undefined {
  const entry = Object.entries(fields(catalog)).find(([key]) => key.toLowerCase() === name.toLowerCase());
  const text = fields(entry?.[1]).message;
  return typeof text === 'string' && text !== '' ? text : undefined;
}
