const SEARCH = 'https://www.google.com/search?q=';
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const HOST_WITH_PORT = /^[^\s/:]+:\d{1,5}(?:[/?#]|$)/;
const NUMERIC_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d{1,5})?(?:[/?#]|$)/i;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i;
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

// Titles and error details can contain a complete URL in otherwise ordinary text.
export function redactUrlText(text: string): string {
  return text.replace(/(:[/\\]{2})[^/\\?#\s]*@/g, '$1');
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

// "TypeError: x is undefined" and "site:example.com shoes" are questions that happen to start like a URI.
function isUri(text: string, scheme: string): boolean {
  const rest = text.slice(scheme.length + 1);
  if (rest.startsWith('//')) return true;
  if (DATA_SCHEMES.has(scheme)) return !/^\s/.test(rest);
  // user:password@host
  return !/\s/.test(text) && rest.includes('@');
}

export function resolveAddress(input: string): string | undefined {
  const text = input.trim();
  if (text === '') return undefined;
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined && TYPED_SCHEMES.has(scheme)) return parsed(text);
  if (!/\s/.test(text)) {
    if (LOOPBACK.test(text)) return parsed('http://' + text);
    if (HOST_WITH_PORT.test(text) || DOMAIN.test(text) || NUMERIC_HOST.test(text)) return parsed('https://' + text);
  }
  // Unsupported URIs and their embedded data must stay local.
  if (scheme !== undefined && isUri(text, scheme)) return undefined;
  return searchAddress(text);
}
