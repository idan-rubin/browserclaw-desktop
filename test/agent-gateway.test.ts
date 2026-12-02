import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { AgentGateway, USER_HAS_CONTROL } from '../src/main/agent-gateway';
import type { AgentEndpoint } from '../src/main/agent-gateway';
import { ConnectionAdmission } from '../src/main/connection-admission';
import { eventually } from './eventually';
import { fakeChrome, gatewayCertificates, handshake, openSocket, request } from './fake-chrome';
import type { FakeChrome } from './fake-chrome';

const BROWSER_PATH = '/devtools/browser/browserclaw';

interface Fixture extends AgentEndpoint {
  chrome: FakeChrome;
  gateway: AgentGateway;
  authorized: Record<string, string>;
  changes: boolean[];
}

async function fixture(t: TestContext): Promise<Fixture> {
  const chrome = await fakeChrome();
  const changes: boolean[] = [];
  const gateway = new AgentGateway(chrome.transport, () => changes.push(gateway.connected));
  const { endpoint, token, certificate } = await gateway.start();
  gatewayCertificates.set(endpoint, certificate);
  t.after(async () => {
    gatewayCertificates.delete(endpoint);
    await gateway.stop();
    await chrome.close();
  });
  return { chrome, gateway, endpoint, token, authorized: { authorization: 'Bearer ' + token }, changes };
}

function restore(gateway: AgentGateway): AgentEndpoint {
  const fresh = gateway.nextEndpoint();
  gateway.unlock(fresh);
  return fresh;
}

function eventGate(): { wait: Promise<void>; release(): void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

async function connect(endpoint: string, path: string, token: string): Promise<WebSocket> {
  const socket = new WebSocket(endpoint.replace('https:', 'wss:') + path, {
    headers: { Authorization: 'Bearer ' + token },
    ca: gatewayCertificates.get(endpoint),
  });
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  return socket;
}

async function sendCommand(socket: WebSocket, id: number, method: string): Promise<unknown> {
  const replied = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ id, method }));
  const [reply] = (await replied) as [Buffer];
  return JSON.parse(reply.toString('utf8')) as unknown;
}

void test('discovery answers only the token holder on the local address', async (t) => {
  const { endpoint, token, authorized } = await fixture(t);
  assert.match(endpoint, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal((await request(endpoint, '/json/version', {})).status, 403);
  assert.equal((await request(endpoint, '/json/version', { authorization: 'Bearer ' + '0'.repeat(64) })).status, 403);
  assert.equal((await request(endpoint, '/json/version', { authorization: token })).status, 403);
  assert.equal((await request(endpoint, '/json/version', { ...authorized, host: '127.0.0.1:1' })).status, 403);
  assert.equal(
    (await request(endpoint, '/json/version', { ...authorized, origin: 'https://example.org' })).status,
    403,
  );
  assert.equal(
    (await request(endpoint, '/json/version', { ...authorized, 'sec-fetch-site': 'same-origin' })).status,
    403,
  );
  assert.equal((await request(endpoint, '/json/protocol', authorized)).status, 404);
  assert.equal((await request(endpoint, '/json/version?x=1', authorized)).status, 404);
  assert.equal((await request(endpoint, '/json/version', authorized, 'PUT')).status, 404);
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 200);
});

void test('a fresh gateway requires its own TLS certificate for discovery and WebSocket connections', async (t) => {
  const first = await fixture(t);
  const second = await fixture(t);
  const certificate = gatewayCertificates.get(first.endpoint);
  assert.ok(certificate !== undefined);
  const leaf = new X509Certificate(certificate);
  assert.equal(leaf.ca, false);
  assert.equal(leaf.checkIP('127.0.0.1'), '127.0.0.1');
  await assert.rejects(request(second.endpoint, '/json/version', second.authorized, 'GET', certificate), {
    code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
  });
  const socket = new WebSocket(second.endpoint.replace('https:', 'wss:') + BROWSER_PATH, { ca: certificate });
  await assert.rejects(once(socket, 'open'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(second.chrome.active.size, 0);
});

void test('discovery advertises the private Chrome through the gateway', async (t) => {
  const { endpoint, authorized } = await fixture(t);
  const socketBase = endpoint.replace('https:', 'wss:');
  for (const path of ['/json/version', '/json/version/']) {
    const version = await request(endpoint, path, authorized);
    assert.equal(version.status, 200);
    const metadata = JSON.parse(version.body) as Record<string, unknown>;
    assert.equal(metadata.Browser, 'Chrome/153.0.0.0');
    assert.equal(metadata['Protocol-Version'], '1.3');
    assert.equal(metadata.webSocketDebuggerUrl, socketBase + BROWSER_PATH);
  }
  const list = await request(endpoint, '/json/list', authorized);
  assert.equal(list.status, 200);
  const entries = JSON.parse(list.body) as Record<string, unknown>[];
  assert.ok(
    entries.some(
      (entry) =>
        entry.id === 'PAGE1' &&
        entry.type === 'page' &&
        entry.title === 'Example' &&
        entry.url === 'https://example.org/' &&
        entry.webSocketDebuggerUrl === socketBase + '/devtools/page/PAGE1',
    ),
  );
});

void test('discovery reports a gateway error when Chrome cannot answer', async (t) => {
  const { chrome, endpoint, authorized } = await fixture(t);
  await chrome.close();
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 502);
});

void test('discovery refuses malformed target lists and oversized replies', async (t) => {
  const { chrome, endpoint, authorized } = await fixture(t);
  for (const reply of [{}, { targetInfos: [null] }, { targetInfos: [{ type: 'page' }] }]) {
    const query = t.mock.method(chrome.transport, 'query', () => Promise.resolve(reply));
    assert.equal((await request(endpoint, '/json/list', authorized)).status, 502);
    query.mock.restore();
  }
  t.mock.method(chrome.transport, 'query', () => Promise.resolve({ product: 't'.repeat(1024 * 1024) }));
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 502);
});

void test('discovery bounds each page title and preserves complete URLs for healthy tabs', async (t) => {
  const { chrome, endpoint, authorized } = await fixture(t);
  const pages = [
    { targetId: 'A', url: 'https://example.org', title: 'large'.repeat(1000) },
    { targetId: 'B', url: 'https://example.org/' + 'x'.repeat(16_384) },
    { targetId: 'C', url: 'https://example.org/next', title: 'Next' },
  ];
  t.mock.method(chrome.transport, 'query', () => Promise.resolve({ targetInfos: pages }));
  const { status, body } = await request(endpoint, '/json/list', authorized);
  assert.equal(status, 200);
  const found = JSON.parse(body) as { id: string; title: string; url: string }[];
  assert.deepEqual(
    found.map((target) => target.id),
    ['A', 'C'],
  );
  assert.equal(found[0]?.title.length, 512);
  assert.equal(found[1]?.url, 'https://example.org/next');
  pages.push(
    ...Array.from({ length: 75 }, (_, i) => ({
      targetId: String(i),
      url: 'https://example.org/' + 'x'.repeat(16_000),
    })),
  );
  const crowded = await request(endpoint, '/json/list', authorized);
  assert.equal(crowded.status, 200);
  assert.ok(Buffer.byteLength(crowded.body) <= 1024 * 1024);
  assert.ok((JSON.parse(crowded.body) as unknown[]).length > 2);
});

void test('a target that closed before attachment returns a gateway error', async (t) => {
  const { chrome, endpoint, token, gateway } = await fixture(t);
  const gone = await openSocket(endpoint, '/devtools/page/GONE', handshake(token));
  assert.equal(gone.status, 'HTTP/1.1 502 Bad Gateway');
  await gone.closed;
  assert.equal(chrome.active.size, 0);
  assert.equal(gateway.connected, false);
});

void test('an unusable command ends only that client session', async (t) => {
  const { chrome, endpoint, token } = await fixture(t);
  const other = await connect(endpoint, BROWSER_PATH, token);
  for (const command of [Buffer.from('binary'), 'incomplete JSON']) {
    const client = await connect(endpoint, BROWSER_PATH, token);
    const closed = once(client, 'close', { signal: AbortSignal.timeout(5000) });
    client.send(command);
    await closed;
    assert.equal(chrome.active.size, 1);
  }
  assert.deepEqual(await sendCommand(other, 3, 'Page.enable'), { id: 3, result: { command: 'Page.enable' } });
  other.close();
});

void test('browser and page clients can send their first command immediately after the handshake', async (t) => {
  const { chrome, gateway, endpoint, token, changes } = await fixture(t);
  for (const [path, target] of [
    [BROWSER_PATH, undefined],
    ['/devtools/page/PAGE1', 'PAGE1'],
  ] as const) {
    const client = await connect(endpoint, path, token);
    assert.deepEqual(await sendCommand(client, 1, 'Runtime.enable'), { id: 1, result: { command: 'Runtime.enable' } });
    assert.deepEqual(await sendCommand(client, 2, 'Runtime.disable'), {
      id: 2,
      result: { command: 'Runtime.disable' },
    });
    assert.equal(gateway.connected, true);
    assert.equal(chrome.targets.at(-1), target);
    client.close();
    await eventually(() => !gateway.connected && chrome.active.size === 0, 'disconnecting detaches the session');
  }
  assert.deepEqual(changes, [true, false, true, false]);
});

void test('Chrome shutdown closes its WebSocket clients', async (t) => {
  const { chrome, gateway, endpoint, token } = await fixture(t);
  const client = await connect(endpoint, BROWSER_PATH, token);
  const ended = once(client, 'close');
  await chrome.close();
  await ended;
  await eventually(() => !gateway.connected, 'Chrome left');
});

void test('a socket requires the token, a supported path and a valid handshake', async (t) => {
  const { chrome, endpoint, token } = await fixture(t);
  const headers = handshake(token);
  for (const [code, path, fields] of [
    [403, BROWSER_PATH, { ...headers, Authorization: 'Bearer wrong' }],
    [403, BROWSER_PATH, { ...headers, Origin: 'https://example.org' }],
    [403, BROWSER_PATH, { ...headers, Host: 'localhost' }],
    [404, '/devtools/inspector.html', headers],
    [404, BROWSER_PATH + '/../x', headers],
    [400, BROWSER_PATH, { ...headers, 'Sec-WebSocket-Key': 'short' }],
    [400, BROWSER_PATH, { ...headers, 'Sec-WebSocket-Version': '7' }],
  ] as const) {
    const refused = await openSocket(endpoint, path, fields);
    assert.ok(refused.status.startsWith('HTTP/1.1 ' + String(code)), refused.status);
    await refused.closed;
  }
  await eventually(() => chrome.active.size === 0, 'rejected handshakes release all sessions');
});

void test('taking control drops every session and handback grants only the newly published token', async (t) => {
  const { chrome, gateway, endpoint, token, authorized } = await fixture(t);
  gateway.unlock(gateway.nextEndpoint());
  const clients = await Promise.all([
    connect(endpoint, BROWSER_PATH, token),
    connect(endpoint, '/devtools/page/PAGE1', token),
  ]);
  const ended = clients.map((client) => once(client, 'close'));
  gateway.lock();
  assert.equal(gateway.connected, false);
  await Promise.all(ended);
  assert.equal(chrome.active.size, 0);
  const refused = await request(endpoint, '/json/version', authorized);
  assert.equal(refused.status, 423);
  assert.deepEqual(JSON.parse(refused.body), { error: USER_HAS_CONTROL });
  const refusedSocket = await openSocket(endpoint, BROWSER_PATH, handshake(token));
  assert.equal(refusedSocket.status, 'HTTP/1.1 423 Locked');
  await refusedSocket.closed;
  assert.equal((await request(endpoint, '/json/version', {})).status, 403);

  const unpublished = gateway.nextEndpoint();
  const early = { authorization: 'Bearer ' + unpublished.token };
  assert.equal((await request(endpoint, '/json/version', early)).status, 403);
  assert.notEqual((await request(endpoint, '/json/version', authorized)).status, 200);
  const fresh = restore(gateway);
  assert.equal(fresh.endpoint, endpoint);
  assert.notEqual(fresh.token, token);
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 403);
  const old = await openSocket(endpoint, BROWSER_PATH, handshake(token));
  assert.equal(old.status, 'HTTP/1.1 403 Forbidden');
  await old.closed;
  const client = await connect(endpoint, BROWSER_PATH, fresh.token);
  assert.deepEqual(await sendCommand(client, 1, 'Page.enable'), { id: 1, result: { command: 'Page.enable' } });
  client.close();
});

void test('limits pending discoveries and attachments until Chrome answers', async (t) => {
  const { chrome, endpoint, token, authorized } = await fixture(t);
  const wait = eventGate();
  const query = chrome.transport.query.bind(chrome.transport);
  const attach = chrome.transport.connect.bind(chrome.transport);
  const queries = t.mock.method(chrome.transport, 'query', async (...args: Parameters<typeof query>) => {
    await wait.wait;
    return query(...args);
  });
  const attaches = t.mock.method(chrome.transport, 'connect', async (...args: Parameters<typeof attach>) => {
    await wait.wait;
    return attach(...args);
  });
  const reads = Array.from({ length: 8 }, () => request(endpoint, '/json/version', authorized));
  const sockets = Array.from({ length: 8 }, () => openSocket(endpoint, BROWSER_PATH, handshake(token)));
  try {
    await eventually(() => queries.mock.callCount() === 8 && attaches.mock.callCount() === 8, 'both pools are busy');
    assert.equal((await request(endpoint, '/json/version', authorized)).status, 429);
    assert.match((await openSocket(endpoint, BROWSER_PATH, handshake(token))).status, /429/);
  } finally {
    wait.release();
  }
  assert.ok((await Promise.all(reads)).every((response) => response.status === 200));
  for (const connected of await Promise.all(sockets)) connected.socket.destroy();
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 200);
});

void test('a pending discovery cannot return data across a takeover or handback', async (t) => {
  const { chrome, gateway, endpoint, token } = await fixture(t);
  let current = token;
  for (const handBackBeforeReply of [false, true]) {
    const queried = eventGate();
    const resume = eventGate();
    const query = chrome.transport.query.bind(chrome.transport);
    const mock = t.mock.method(chrome.transport, 'query', async (method: 'Target.getTargets') => {
      queried.release();
      await resume.wait;
      return query(method);
    });
    const pending = request(endpoint, '/json/list', { authorization: 'Bearer ' + current });
    await queried.wait;
    gateway.lock();
    if (handBackBeforeReply) current = restore(gateway).token;
    resume.release();
    const reply = await pending;
    assert.ok(reply.status === 423 || reply.status === 403);
    assert.ok(!reply.body.includes('PAGE1'));
    mock.mock.restore();
    if (!handBackBeforeReply) current = restore(gateway).token;
  }
});

void test('attachments completing after takeover cannot join the next session', async (t) => {
  const { chrome, gateway, endpoint, token } = await fixture(t);
  const attaching = eventGate();
  const resume = eventGate();
  const attached = eventGate();
  const connectPipe = chrome.transport.connect.bind(chrome.transport);
  t.mock.method(chrome.transport, 'connect', async (...args: Parameters<typeof connectPipe>) => {
    attaching.release();
    await resume.wait;
    const session = await connectPipe(...args);
    attached.release();
    return session;
  });
  const stale = openSocket(endpoint, BROWSER_PATH, handshake(token)).then(
    async (socket) => {
      await socket.closed;
    },
    () => undefined,
  );
  await attaching.wait;
  gateway.lock();
  const fresh = restore(gateway);
  resume.release();
  await Promise.all([attached.wait, stale]);
  await eventually(() => !gateway.connected && chrome.active.size === 0, 'the superseded session is detached');
  const current = await connect(endpoint, BROWSER_PATH, fresh.token);
  assert.deepEqual(await sendCommand(current, 1, 'Page.enable'), { id: 1, result: { command: 'Page.enable' } });
  current.close();
});

void test('a delayed event from the detached session cannot reach the new agent', async (t) => {
  const { chrome, gateway, endpoint, token } = await fixture(t);
  let emitOld: ((text: string) => void) | undefined;
  const connectPipe = chrome.transport.connect.bind(chrome.transport);
  const hook = t.mock.method(chrome.transport, 'connect', (...args: Parameters<typeof connectPipe>) => {
    [emitOld] = args;
    return connectPipe(...args);
  });
  const original = await connect(endpoint, BROWSER_PATH, token);
  const ended = once(original, 'close');
  gateway.lock();
  await ended;
  hook.mock.restore();
  const fresh = restore(gateway);
  const resumed = await connect(endpoint, BROWSER_PATH, fresh.token);
  assert.ok(emitOld);
  emitOld(JSON.stringify({ method: 'Page.loadEventFired' }));
  assert.deepEqual(await sendCommand(resumed, 1, 'Page.enable'), { id: 1, result: { command: 'Page.enable' } });
  resumed.close();
});

void test('closing the gateway while a target attachment fails leaves no session or listener', async (t) => {
  const { chrome, gateway, endpoint, token } = await fixture(t);
  const attaching = eventGate();
  const finish = eventGate();
  t.mock.method(chrome.transport, 'connect', async () => {
    attaching.release();
    await finish.wait;
    throw new Error('Chrome closed during attach.');
  });
  const interrupted = openSocket(endpoint, BROWSER_PATH, handshake(token));
  const ended = assert.rejects(interrupted, /closed before the handshake/);
  await attaching.wait;
  await gateway.stop();
  finish.release();
  await ended;
  assert.equal(gateway.connected, false);
  assert.equal(chrome.active.size, 0);
});

void test('stopping closes every socket and the listener', async (t) => {
  const { gateway, endpoint, token, authorized } = await fixture(t);
  await assert.rejects(gateway.start(), /already open/);
  const agent = await connect(endpoint, BROWSER_PATH, token);
  const ended = once(agent, 'close');
  const stopping = gateway.stop();
  assert.equal(gateway.connected, false);
  await Promise.all([stopping, gateway.stop(), ended]);
  await assert.rejects(request(endpoint, '/json/version', authorized), { code: 'ECONNREFUSED' });
});

void test('a full authenticated gateway refuses both discovery and new sessions', async (t) => {
  const { endpoint, token, authorized } = await fixture(t);
  t.mock.method(ConnectionAdmission.prototype, 'admit', () => false);
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 429);
  assert.match((await openSocket(endpoint, BROWSER_PATH, handshake(token))).status, /429/);
});
