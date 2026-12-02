import type { Session } from 'electron';
import { isIconMime, isStoredIcon, MAX_ICON_BYTES } from '../../shared/favicon';

const MAX_ATTEMPTS = 4;
const PUBLIC_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?!local$)[a-z]{2,}$/i;

// Fetch while the site is open using its partition. Restoring a tab or showing
// a bookmark later must never make another request to the icon's publisher.
export async function pageIcon(
  browsing: Pick<Session, 'fetch'>,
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
    if (url === null || !fetchable(url, origin)) continue;
    if (signal.aborted || attempts === MAX_ATTEMPTS) return undefined;
    attempts++;
    const fetched = await fetchIcon(browsing, url.href, signal).catch(() => undefined);
    if (fetched !== undefined) return fetched;
  }
  return undefined;
}

function fetchable(icon: URL, page: URL): boolean {
  if (icon.username !== '' || icon.password !== '') return false;
  return icon.origin === page.origin || (icon.protocol === 'https:' && PUBLIC_NAME.test(icon.hostname));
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
