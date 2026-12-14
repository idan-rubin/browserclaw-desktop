import type { Debugger } from 'electron';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { aborted } from 'node:util';
import { writePrivateFile } from '../private-file';

interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  session: boolean;
  expires: number;
  priority: string;
  sourceScheme: string;
  sourcePort: number;
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
  partitionKeyOpaque?: boolean;
}

interface ApprovedCookies {
  cookies: Cookie[];
  topLevelSite: string;
}

type Inspector = Pick<Debugger, 'sendCommand'>;

const identity = (cookie: Cookie): string => JSON.stringify([cookie.name, cookie.path]);
const unpartitioned = (cookie: Cookie): boolean =>
  cookie.partitionKey === undefined && cookie.partitionKeyOpaque !== true;

async function applicable(inspector: Inspector, address: string): Promise<Cookie[]> {
  // Electron's Cookies API omits the partition key from its return value.
  const { cookies } = (await inspector.sendCommand('Network.getCookies', { urls: [address] })) as { cookies: Cookie[] };
  return cookies;
}

export async function signInCookies(inspector: Inspector, address: string): Promise<ApprovedCookies> {
  const cookies = (await applicable(inspector, address)).filter(unpartitioned);
  if (new Set(cookies.map(identity)).size !== cookies.length)
    throw new Error(
      'This page has overlapping sign-in cookies. Sign out of the site and sign in again before handing it back.',
    );
  const { frameTree } = (await inspector.sendCommand('Page.getFrameTree')) as {
    frameTree: { frame: { domainAndRegistry: string } };
  };
  const url = new URL(address);
  const domain = frameTree.frame.domainAndRegistry || url.hostname;
  return { cookies, topLevelSite: url.protocol + '//' + domain };
}

function partitionApplies(cookie: Cookie, url: URL, topLevelSite: string): boolean {
  const key = cookie.partitionKey;
  if (key === undefined || cookie.partitionKeyOpaque === true || key.hasCrossSiteAncestor) return false;
  const domain = cookie.domain;
  if (
    domain !== url.hostname &&
    !(domain.startsWith('.') && (url.hostname === domain.slice(1) || url.hostname.endsWith(domain)))
  )
    return false;
  if (
    url.pathname !== cookie.path &&
    !url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/')
  )
    return false;
  return key.topLevelSite === topLevelSite;
}

function parameters(cookie: Cookie, domain: string) {
  const { name, value, path, httpOnly, secure, sameSite, priority, sourceScheme, sourcePort } = cookie;
  return {
    domain,
    name,
    value,
    path,
    httpOnly,
    secure,
    priority,
    sourceScheme,
    sourcePort,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(cookie.session ? {} : { expires: cookie.expires }),
  };
}

export async function copyPreviewCookies(source: Inspector, destination: Inspector, address: string): Promise<void> {
  const cookies = (await applicable(source, address))
    .filter(unpartitioned)
    .map((cookie) => parameters(cookie, cookie.domain));
  if (cookies.length > 0) await destination.sendCommand('Network.setCookies', { cookies });
}

function expired(cookie: Cookie) {
  return {
    ...parameters(cookie, cookie.domain),
    ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
    value: '',
    expires: 1,
  };
}

function verifyInstalled(installed: Cookie[], domain: string, expected: Map<string, Cookie>): void {
  const differs =
    installed.length !== expected.size ||
    installed.some((cookie) => {
      const id = identity(cookie);
      const source = expected.get(id);
      expected.delete(id);
      return (
        !unpartitioned(cookie) ||
        cookie.domain !== domain ||
        source?.value !== cookie.value ||
        source.secure !== cookie.secure ||
        source.httpOnly !== cookie.httpOnly ||
        source.sameSite !== cookie.sameSite ||
        source.session !== cookie.session ||
        (!source.session && Math.floor(source.expires) !== Math.floor(cookie.expires)) ||
        source.sourceScheme !== cookie.sourceScheme ||
        source.sourcePort !== cookie.sourcePort
      );
    });
  if (differs)
    throw new Error('The agent profile could not match the selected page’s cookies. Hand it back again to retry.');
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recoveryKey = (domain: string, cookie: Cookie): string =>
  digest([domain, cookie.name, cookie.path, cookie.value]);
const previousState = (cookie: Cookie): string => digest(parameters(cookie, cookie.domain));

function syncPath(path: string, flags: 'r' | 'r+'): void {
  const file = openSync(path, flags);
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

function syncDirectory(file: string): void {
  if (process.platform !== 'win32') syncPath(dirname(file), 'r');
}

function clearMarker(file: string): void {
  unlinkSync(file);
  try {
    syncDirectory(file);
  } catch {
    return;
  }
}

interface AgentCookieStore {
  inspector: Inspector;
  flush(): Promise<void>;
  signal?: AbortSignal;
}

export async function waitForHandback<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  await Promise.race([work, aborted(signal, work)]);
  signal.throwIfAborted();
  return work;
}

const pendingWrites = new Set<string>();

async function setCookies(
  store: AgentCookieStore,
  file: string,
  cookies: ReturnType<typeof parameters>[],
): Promise<void> {
  store.signal?.throwIfAborted();
  pendingWrites.add(file);
  try {
    await store.inspector.sendCommand('Network.setCookies', { cookies });
  } catch (error) {
    if (store.signal?.aborted !== true) pendingWrites.delete(file);
    throw error;
  }
  pendingWrites.delete(file);
}

async function recover(store: AgentCookieStore, file: string): Promise<void> {
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  const keys: unknown = JSON.parse(contents);
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    !keys.every((key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))
  )
    throw new Error('The interrupted sign-in could not be recovered. The agent is still disconnected.');
  const pending = new Set(keys);
  const matching = async (): Promise<Cookie[]> => {
    const { cookies } = (await store.inspector.sendCommand('Network.getAllCookies')) as { cookies: Cookie[] };
    return cookies.filter(
      (cookie) =>
        unpartitioned(cookie) && pending.has(recoveryKey(cookie.domain, cookie)) && !pending.has(previousState(cookie)),
    );
  };
  const installed = await matching();
  if (installed.length > 0) await setCookies(store, file, installed.map(expired));
  await store.flush();
  if ((await matching()).length > 0)
    throw new Error('The interrupted sign-in could not be removed. Hand back again to retry.');
  store.signal?.throwIfAborted();
  clearMarker(file);
}

export async function finishCookieHandback<T>(
  store: AgentCookieStore,
  file: string,
  selection: { address: string; approved: ApprovedCookies } | undefined,
  prepareAgentTab: () => T,
): Promise<T> {
  if (pendingWrites.has(file))
    throw new Error(
      'The previous sign-in transfer is still unconfirmed. Quit and reopen browserclaw desktop, then hand back again.',
    );
  await recover(store, file);
  store.signal?.throwIfAborted();
  if (selection === undefined) return prepareAgentTab();
  const { address, approved } = selection;
  const url = new URL(address);
  const expected = new Map(approved.cookies.map((cookie) => [identity(cookie), cookie]));
  const current = async (): Promise<Cookie[]> => {
    const ordinary = (await applicable(store.inspector, address)).filter(unpartitioned);
    const { cookies } = (await store.inspector.sendCommand('Network.getAllCookies')) as { cookies: Cookie[] };
    return ordinary.concat(cookies.filter((cookie) => partitionApplies(cookie, url, approved.topLevelSite)));
  };
  const previous = await current();
  store.signal?.throwIfAborted();
  const stale = previous.filter(
    (cookie) => !unpartitioned(cookie) || cookie.domain !== url.hostname || !expected.has(identity(cookie)),
  );
  const cookies = [...stale.map(expired), ...approved.cookies.map((cookie) => parameters(cookie, url.hostname))];
  const keys = new Set(approved.cookies.map((cookie) => recoveryKey(url.hostname, cookie)));
  if (keys.size > 0) {
    const unchanged = previous.filter(
      (cookie) => unpartitioned(cookie) && keys.has(recoveryKey(cookie.domain, cookie)),
    );
    writePrivateFile(file, JSON.stringify([...keys, ...unchanged.map(previousState)]));
    syncPath(file, 'r+');
    syncDirectory(file);
  }
  try {
    if (cookies.length > 0) await setCookies(store, file, cookies);
    verifyInstalled(await current(), url.hostname, expected);
    await store.flush();
    store.signal?.throwIfAborted();
    const tab = prepareAgentTab();
    if (keys.size > 0) clearMarker(file);
    return tab;
  } catch (error) {
    store.signal?.throwIfAborted();
    if (keys.size > 0) await recover(store, file);
    throw error;
  }
}
