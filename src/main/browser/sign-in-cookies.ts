import type { Debugger } from 'electron';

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
  // Chromium computes this using its public suffix list, including private registries.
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

function expired(cookie: Cookie) {
  return {
    ...parameters(cookie, cookie.domain),
    ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
    value: '',
    expires: 1,
  };
}

// Reconcile the agent's cookies for the selected page while the gateway is locked.
// Expiration targets the precise stored domain, path and partition. Private cookies are only installed host-only.
export async function replaceSignInCookies(
  inspector: Inspector,
  address: string,
  approved: ApprovedCookies,
): Promise<void> {
  const url = new URL(address);
  const expected = new Map(approved.cookies.map((cookie) => [identity(cookie), cookie]));
  const current = async (): Promise<Cookie[]> => {
    const ordinary = (await applicable(inspector, address)).filter(unpartitioned);
    // A blank staging tab has a different partition key from the page about to be opened.
    const { cookies } = (await inspector.sendCommand('Network.getAllCookies')) as { cookies: Cookie[] };
    return ordinary.concat(cookies.filter((cookie) => partitionApplies(cookie, url, approved.topLevelSite)));
  };
  const stale = (await current()).filter(
    (cookie) => !unpartitioned(cookie) || cookie.domain !== url.hostname || !expected.has(identity(cookie)),
  );
  const cookies = [...stale.map(expired), ...approved.cookies.map((cookie) => parameters(cookie, url.hostname))];
  if (cookies.length > 0) await inspector.sendCommand('Network.setCookies', { cookies });
  const installed = await current();
  const differs =
    installed.length !== expected.size ||
    installed.some((cookie) => {
      const id = identity(cookie);
      const source = expected.get(id);
      expected.delete(id);
      return (
        !unpartitioned(cookie) ||
        cookie.domain !== url.hostname ||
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
  if (!differs) return;
  await inspector.sendCommand('Network.setCookies', { cookies: installed.map(expired) });
  throw new Error('The agent profile could not match the selected page’s cookies. Hand it back again to retry.');
}
