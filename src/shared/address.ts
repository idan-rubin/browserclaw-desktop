const SEARCH = 'https://www.google.com/search?q=';
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const HOST_WITH_PORT = /^[^\s/:]+:\d{1,5}(?:[/?#]|$)/;
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d{1,5})?(?:[/?#]|$)/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]|$)/i;
const TYPED_SCHEMES = new Set(['http', 'https', 'file', 'about']);

function parsed(candidate: string): string | undefined {
  try {
    return new URL(candidate).toString();
  } catch {
    return undefined;
  }
}

// Agent targets are inspectable. Only ordinary web documents and an empty tab belong there.
export function isAgentAddress(input: string): boolean {
  const url = URL.parse(input);
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:' || url.href === 'about:blank');
}

export function resolveAddress(input: string): string | undefined {
  const text = input.trim();
  if (text === '') return undefined;
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined && TYPED_SCHEMES.has(scheme)) return parsed(text);
  const search = SEARCH + encodeURIComponent(text);
  if (/\s/.test(text)) return search;
  if (LOCAL_HOST.test(text)) return parsed('http://' + text) ?? search;
  if (HOST_WITH_PORT.test(text) || DOMAIN.test(text)) return parsed('https://' + text) ?? search;
  return search;
}
