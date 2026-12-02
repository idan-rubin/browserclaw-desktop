const SEARCH = 'https://www.google.com/search?q=';
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const HOST_WITH_PORT = /^[^\s/:]+:\d{1,5}(?:[/?#]|$)/;
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d{1,5})?(?:[/?#]|$)/i;
const LOCAL_NETWORK_HOST =
  /^(?:localhost|(?:127|10)(?:\.\d+){3}|192\.168(?:\.\d+){2}|169\.254(?:\.\d+){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}|\[(?:::1|f[cd][0-9a-f]{0,2}:[0-9a-f:]*|fe[89ab][0-9a-f]:[0-9a-f:]*)\])$/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]|$)/i;
const TYPED_SCHEMES = new Set(['http', 'https', 'file', 'about']);
const DATA_SCHEMES = new Set([
  'bitcoin',
  'blob',
  'data',
  'filesystem',
  'geo',
  'javascript',
  'magnet',
  'mailto',
  'sms',
  'tel',
  'urn',
  'view-source',
]);

function parsed(candidate: string): string | undefined {
  try {
    return new URL(candidate).toString();
  } catch {
    return undefined;
  }
}

export function redactUrlText(text: string): string {
  if (!text.includes('@')) return text;
  return text.replace(
    /((?<=\bhttps?:)[/\\]*|(?<=:)[/\\]{2})([^/\\?#\s]+)/gi,
    (_match: string, slashes: string, authority: string) => slashes + authority.slice(authority.lastIndexOf('@') + 1),
  );
}

export function displayAddress(address: string): string {
  if (!address.includes('@')) return address;
  const parsed = URL.parse(address);
  if (parsed !== null && (parsed.username !== '' || parsed.password !== '')) {
    parsed.username = '';
    parsed.password = '';
    return redactUrlText(parsed.href);
  }
  return redactUrlText(address);
}

// Agent targets are inspectable. Only ordinary web documents and an empty tab belong there.
export function isAgentAddress(input: string): boolean {
  const url = URL.parse(input);
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:' || url.href === 'about:blank');
}

export const searchAddress = (text: string): string => SEARCH + encodeURIComponent(text);

function isUri(text: string, scheme: string): boolean {
  const rest = text.slice(scheme.length + 1);
  if (rest.startsWith('//')) return true;
  if (DATA_SCHEMES.has(scheme)) return !/^\s/.test(rest);
  return !/\s/.test(text) && rest.includes('@');
}

export function resolveAddress(input: string): string | undefined {
  const text = input.trim();
  if (text === '') return undefined;
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined && TYPED_SCHEMES.has(scheme)) return parsed(text);
  if (!/\s/.test(text) && [LOCAL_HOST, HOST_WITH_PORT, DOMAIN].some((host) => host.test(text))) {
    const host = URL.parse('http://' + text)?.hostname ?? '';
    return parsed((LOCAL_NETWORK_HOST.test(host) ? 'http://' : 'https://') + text);
  }
  if (scheme !== undefined && isUri(text, scheme)) return undefined;
  return searchAddress(text);
}
