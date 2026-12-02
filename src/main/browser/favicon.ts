import type { Session } from 'electron';
import { BlockList, isIP } from 'node:net';
import { isIconMime, isStoredIcon, MAX_ICON_BYTES } from '../../shared/favicon';

const MAX_ATTEMPTS = 4;
const LOCAL_NETWORKS = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['::', 127, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
] as const;
const LOCAL_NETWORK = new BlockList();
for (const [network, prefix, family] of LOCAL_NETWORKS) LOCAL_NETWORK.addSubnet(network, prefix, family);

// Fetch while the site is open using its partition. Restoring a tab or showing
// a bookmark later must never make another request to the icon's publisher.
export async function pageIcon(
  browsing: Pick<Session, 'fetch' | 'resolveHost'>,
  page: string,
  icons: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const origin = URL.parse(page);
  if (!origin || !['https:', 'http:'].includes(origin.protocol)) return undefined;
  let attempts = 0;
  for (const icon of new Set([...icons, new URL('/favicon.ico', origin).href])) {
    if (isStoredIcon(icon)) return icon;
    const url = URL.parse(icon);
    if (url?.username !== '' || url.password !== '') continue;
    const sameOrigin = url.origin === origin.origin;
    if (!sameOrigin && url.protocol !== 'https:') continue;
    if (signal.aborted || attempts === MAX_ATTEMPTS) return undefined;
    attempts++;
    if (!sameOrigin && !(await onPublicNetwork(browsing, url.hostname))) continue;
    const fetched = await fetchIcon(browsing, url.href, signal).catch(() => undefined);
    if (fetched !== undefined) return fetched;
  }
  return undefined;
}

async function onPublicNetwork(browsing: Pick<Session, 'resolveHost'>, hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  const endpoints = (await browsing.resolveHost(host).catch(() => undefined))?.endpoints ?? [];
  return (
    endpoints.length > 0 &&
    endpoints.every(({ address }) => !LOCAL_NETWORK.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'))
  );
}

async function fetchIcon(
  browsing: Pick<Session, 'fetch'>,
  icon: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const reply = await browsing.fetch(icon, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  const type = reply.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (!reply.ok || type === undefined || !isIconMime(type)) {
    await reply.body?.cancel();
    return;
  }
  const reader = reply.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_ICON_BYTES) {
      await reader.cancel();
      return;
    }
    chunks.push(chunk.value);
  }
  if (bytes) return `data:${type};base64,${Buffer.concat(chunks).toString('base64')}`;
  return undefined;
}

export class IconRequests {
  private current: AbortController | undefined;
  private later: string[] | undefined;

  constructor(private readonly request: (icons: string[], signal: AbortSignal) => Promise<void>) {}

  announce(icons: string[]): void {
    if (icons.length === 0) return;
    if (this.current !== undefined) {
      this.later = icons;
      return;
    }
    const current = new AbortController();
    this.current = current;
    void this.request(icons, current.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.current !== current) return;
        this.current = undefined;
        const later = this.later;
        this.later = undefined;
        if (later !== undefined) this.announce(later);
      });
  }

  cancel(): void {
    this.current?.abort();
    this.current = undefined;
    this.later = undefined;
  }
}
