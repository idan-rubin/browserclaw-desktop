import { net, protocol } from 'electron';
import type { Session } from 'electron';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEME = 'browserclaw';
const ROOT_URL = `${SCHEME}://app/`;
const ROOT_FILES = pathToFileURL(join(__dirname, '..', '..', 'web') + sep).href;
const NOT_FOUND = { status: 404 };

export function registerOwnPages(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

export function ownPage(path: string, query: Record<string, string> = {}): string {
  const url = new URL(path, ROOT_URL);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url.href;
}

export const isOwnPage = (url: string): boolean => url.startsWith(`${SCHEME}:`);

export function serveOwnPages(session: Session, answers: Record<string, () => unknown> = {}): void {
  const answered = new Map(Object.entries(answers).map(([path, answer]) => [ownPage(path), answer]));
  session.protocol.handle(SCHEME, async (request) => {
    const answer = answered.get(request.url);
    if (answer !== undefined) {
      return Response.json(answer(), { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    const file = new URL(`.${new URL(request.url).pathname}`, ROOT_FILES).href;
    if (!request.url.startsWith(ROOT_URL) || !file.startsWith(ROOT_FILES)) return new Response(null, NOT_FOUND);
    const served = await net.fetch(file).catch(() => undefined);
    if (served === undefined) return new Response(null, NOT_FOUND);
    const headers = new Headers(served.headers);
    headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(served.body, { status: served.status, headers });
  });
}
