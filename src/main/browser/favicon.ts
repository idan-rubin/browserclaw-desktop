import type { Session } from 'electron';
import { isIconMime, isStoredIcon, MAX_ICON_BYTES, MAX_ICON_CHARS } from '../../shared/favicon';

const MAX_ATTEMPTS = 4;
const MAX_CANDIDATES = 32;

function candidates(icons: readonly string[]): string[] {
  return icons.slice(0, MAX_CANDIDATES).filter((icon) => icon.length <= MAX_ICON_CHARS);
}

export async function pageIcon(
  browsing: Pick<Session, 'fetch'>,
  page: string,
  icons: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const origin = URL.parse(page);
  if (!origin || !['https:', 'http:'].includes(origin.protocol)) return undefined;
  let attempts = 0;
  for (const icon of new Set([...candidates(icons), new URL('/favicon.ico', origin).href])) {
    if (isStoredIcon(icon)) return icon;
    const url = URL.parse(icon);
    if (url?.origin !== origin.origin || url.username !== '' || url.password !== '') continue;
    if (signal.aborted || attempts === MAX_ATTEMPTS) return undefined;
    attempts++;
    const fetched = await fetchIcon(browsing, url.href, signal).catch(() => undefined);
    if (fetched !== undefined) return fetched;
  }
  return undefined;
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
  return bytes > 0 ? `data:${type};base64,${Buffer.concat(chunks).toString('base64')}` : undefined;
}

export class IconRequests {
  private current: AbortController | undefined;
  private later: string[] | undefined;

  constructor(private readonly request: (icons: string[], signal: AbortSignal) => Promise<void>) {}

  announce(icons: string[]): void {
    if (icons.length === 0) return;
    const selected = candidates(icons);
    if (this.current !== undefined) {
      this.later = selected;
      return;
    }
    const current = new AbortController();
    this.current = current;
    void this.request(selected, current.signal)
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
