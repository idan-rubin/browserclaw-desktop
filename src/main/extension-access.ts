const SITE_PATTERN = /^(?:\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)\//i;
const MESSAGE_NAME = /^__MSG_(\w+)__$/;
const SITES_SHOWN = 6;
const EVERY_SITE = '*';

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function site(pattern: string): string | undefined {
  if (pattern === '<all_urls>') return EVERY_SITE;
  const host = SITE_PATTERN.exec(pattern)?.[1];
  return host === '' ? undefined : host;
}

function listed(names: string[]): string {
  const shown = names.slice(0, SITES_SHOWN).join(', ');
  return names.length > SITES_SHOWN ? `${shown} and ${String(names.length - SITES_SHOWN)} more` : shown;
}

export function describeAccess(manifest: unknown): string {
  const { permissions, optional_permissions, host_permissions, optional_host_permissions, content_scripts } =
    fields(manifest);
  const named = [...strings(permissions), ...strings(optional_permissions)];
  const scripted = (Array.isArray(content_scripts) ? content_scripts : []).flatMap((script) =>
    strings(fields(script).matches),
  );
  const patterns = [...strings(host_permissions), ...strings(optional_host_permissions), ...scripted];
  const sites = new Set([
    ...named.flatMap((name) => site(name) ?? []),
    ...patterns.map((pattern) => site(pattern) ?? pattern),
  ]);
  const features = [...new Set(named.filter((name) => site(name) === undefined))];

  const reach = sites.has(EVERY_SITE)
    ? ['It can read and change your data on all websites.']
    : sites.size > 0
      ? [`It can read and change your data on: ${listed([...sites])}.`]
      : [];
  if (features.length === 0) {
    return reach[0] ?? 'It asks for no access to websites or browser features.';
  }
  return [...reach, `It ${reach.length > 0 ? 'also ' : ''}asks for: ${features.join(', ')}.`].join('\n');
}

export function messageName(text: unknown): string | undefined {
  return typeof text === 'string' ? MESSAGE_NAME.exec(text)?.[1] : undefined;
}

export function message(catalog: unknown, name: string): string | undefined {
  const entry = Object.entries(fields(catalog)).find(([key]) => key.toLowerCase() === name.toLowerCase());
  const text = fields(entry?.[1]).message;
  return typeof text === 'string' && text !== '' ? text : undefined;
}
