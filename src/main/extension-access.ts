const SITE_PATTERN = /^(?:\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)\//i;
const PORT = /:(?:\*|\d+)$/;
const MESSAGE_NAME = /^__MSG_(\w+)__$/;
const SITES_SHOWN = 6;
const EVERY_SITE = '*';
const ACCESS_KEYS = new Set([
  'permissions',
  'optional_permissions',
  'host_permissions',
  'optional_host_permissions',
  'content_scripts',
]);
const PLAIN_KEYS = new Set([
  'action',
  'author',
  'background',
  'commands',
  'content_security_policy',
  'cross_origin_embedder_policy',
  'cross_origin_opener_policy',
  'declarative_net_request',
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
  'web_accessible_resources',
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
  const shown = [...broad, ...exact.slice(0, SITES_SHOWN)].join(', ');
  return exact.length > SITES_SHOWN ? `${shown} and ${String(exact.length - SITES_SHOWN)} more` : shown;
}

export function describeAccess(manifest: unknown): string {
  const { sites, features } = access(manifest);
  const reach = sites.has(EVERY_SITE)
    ? ['It can read and change your data on all websites.']
    : sites.size > 0
      ? [`It can read and change your data on: ${listed([...sites])}.`]
      : [];
  if (features.size === 0) {
    return reach[0] ?? 'It asks for no access to websites or browser features.';
  }
  return [...reach, `It ${reach.length > 0 ? 'also ' : ''}asks for: ${[...features].join(', ')}.`].join('\n');
}

export function describeIncrease(approved: unknown, offered: unknown): string {
  const had = access(approved);
  const wants = access(offered);
  const sites = had.sites.has(EVERY_SITE) ? [] : [...wants.sites].filter((name) => !had.sites.has(name));
  const features = [...wants.features].filter((name) => !had.features.has(name));
  const reach = sites.includes(EVERY_SITE)
    ? ['It would read and change your data on all websites.']
    : sites.length > 0
      ? [`It would also read and change your data on: ${listed(sites)}.`]
      : [];
  return [...reach, ...(features.length > 0 ? [`It would also ask for: ${features.join(', ')}.`] : [])].join('\n');
}

export const asksForMore = (approved: unknown, offered: unknown): boolean => describeIncrease(approved, offered) !== '';

export function messageName(text: unknown): string | undefined {
  return typeof text === 'string' ? MESSAGE_NAME.exec(text)?.[1] : undefined;
}

export function message(catalog: unknown, name: string): string | undefined {
  const entry = Object.entries(fields(catalog)).find(([key]) => key.toLowerCase() === name.toLowerCase());
  const text = fields(entry?.[1]).message;
  return typeof text === 'string' && text !== '' ? text : undefined;
}
