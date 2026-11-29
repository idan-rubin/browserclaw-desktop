import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { AgentGateway, USER_HAS_CONTROL } from '../src/main/agent-gateway';
import { eventually } from './eventually';
import { fakeChrome, handshake, openSocket, request, SOCKET_KEY } from './fake-chrome';
import type { FakeChrome } from './fake-chrome';

interface Fixture {
  chrome: FakeChrome;
  gateway: AgentGateway;
  endpoint: string;
  token: string;
  authorized: Record<string, string>;
  // Every value of `gateway.connected` reported through the change callback.
  changes: boolean[];
}

async function fixture(t: TestContext): Promise<Fixture> {
  const chrome = await fakeChrome();
  const changes: boolean[] = [];
  const gateway = new AgentGateway(chrome.port, () => changes.push(gateway.connected));
  t.after(async () => {
    await gateway.stop();
    await chrome.close();
  });
  const { endpoint, token } = await gateway.start();
  return { chrome, gateway, endpoint, token, authorized: { authorization: 'Bearer ' + token }, changes };
}

void test('discovery answers only the token holder on the local address', async (t) => {
  const { endpoint, token, authorized } = await fixture(t);
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal((await request(endpoint, '/json/version', {})).status, 403);
  assert.equal((await request(endpoint, '/json/version', { authorization: 'Bearer ' + '0'.repeat(64) })).status, 403);
  assert.equal((await request(endpoint, '/json/version', { authorization: token })).status, 403);
  assert.equal((await request(endpoint, '/json/version', { ...authorized, host: 'localhost' })).status, 403);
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

void test('discovery advertises sockets on the gateway and hides Chrome', async (t) => {
  const { chrome, endpoint, authorized } = await fixture(t);
  const gatewayHost = new URL(endpoint).host;
  for (const path of ['/json/version', '/json/version/']) {
    const version = await request(endpoint, path, authorized);
    assert.deepEqual(JSON.parse(version.body), {
      Browser: 'Chrome/153.0.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://${gatewayHost}/devtools/browser/8f1c-browser`,
    });
  }
  const list = await request(endpoint, '/json/list', authorized);
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body), [
    {
      id: 'PAGE1',
      type: 'page',
      title: 'Example',
      url: 'https://example.org/',
      webSocketDebuggerUrl: `ws://${gatewayHost}/devtools/page/PAGE1`,
    },
    { id: 'WORKER', type: 'service_worker' },
    { id: 'BARE', type: 'other' },
  ]);
  assert.ok(!list.body.includes(String(chrome.port)), 'Discovery must not reveal the port Chrome listens on.');
});

void test('discovery reports a gateway error when Chrome misbehaves', async (t) => {
  const { chrome, endpoint, authorized } = await fixture(t);
  for (const reply of [
    { status: 500, body: '{}' },
    { status: 200, body: 'not json' },
    { status: 200, body: '"text"' },
    { status: 200, body: '[1]' },
    { status: 200, body: JSON.stringify({ padding: 'x'.repeat(1024 * 1024) }) },
  ]) {
    chrome.discovery = reply;
    assert.equal((await request(endpoint, '/json/version', authorized)).status, 502);
  }
  await chrome.close();
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 502);
});

void test('a socket relays bytes both ways and forwards only the handshake', async (t) => {
  const { chrome, gateway, endpoint, token, changes } = await fixture(t);
  assert.equal(gateway.connected, false);
  const agent = await openSocket(
    endpoint,
    '/devtools/browser/8f1c-browser',
    { ...handshake(token), Cookie: 'session=1', 'Sec-WebSocket-Extensions': 'permessage-deflate' },
    'first',
  );
  assert.equal(agent.status, 'HTTP/1.1 101 Switching Protocols');
  assert.equal(await agent.read(10), 'echo:first');
  agent.socket.write('second');
  assert.equal(await agent.read(21), 'echo:firstecho:second');
  assert.equal(gateway.connected, true);
  assert.deepEqual(changes, [true]);
  assert.deepEqual(chrome.upgrades, [
    {
      url: '/devtools/browser/8f1c-browser',
      headers: {
        host: `127.0.0.1:${String(chrome.port)}`,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': SOCKET_KEY,
        'sec-websocket-version': '13',
      },
    },
  ]);

  agent.socket.destroy();
  await eventually(() => !gateway.connected, 'the gateway notices the agent left');
  assert.deepEqual(changes, [true, false]);
});

void test('a socket closes when Chrome closes it', async (t) => {
  const { chrome, gateway, endpoint, token, changes } = await fixture(t);
  const agent = await openSocket(endpoint, '/devtools/page/PAGE1', handshake(token));
  assert.equal(gateway.connected, true);
  chrome.dropSockets();
  await agent.closed;
  await eventually(() => !gateway.connected, 'the gateway notices Chrome left');
  assert.deepEqual(changes, [true, false]);
});

void test('a socket Chrome refuses never counts as connected', async (t) => {
  const { gateway, endpoint, token, changes } = await fixture(t);
  const agent = await openSocket(endpoint, '/devtools/page/GONE', handshake(token));
  assert.equal(agent.status, 'HTTP/1.1 404 Not Found');
  await agent.closed;
  assert.equal(gateway.connected, false);
  assert.deepEqual(changes, []);
});

void test('a socket is refused without the token, a known path or a valid handshake', async (t) => {
  const { chrome, endpoint, token } = await fixture(t);
  const path = '/devtools/browser/8f1c-browser';
  const valid = handshake(token);
  const refusals: [string, string, Record<string, string>][] = [
    ['HTTP/1.1 403 Forbidden', path, { ...valid, Authorization: 'Bearer wrong' }],
    ['HTTP/1.1 403 Forbidden', path, { ...valid, Origin: 'https://example.org' }],
    ['HTTP/1.1 403 Forbidden', path, { ...valid, Host: 'localhost' }],
    ['HTTP/1.1 404 Not Found', '/devtools/inspector.html', valid],
    ['HTTP/1.1 404 Not Found', path + '/../x', valid],
    ['HTTP/1.1 400 Bad Request', path, { ...valid, 'Sec-WebSocket-Key': 'short' }],
    ['HTTP/1.1 400 Bad Request', path, { ...valid, 'Sec-WebSocket-Version': '8' }],
    ['HTTP/1.1 400 Bad Request', path, { Authorization: valid.Authorization ?? '' }],
  ];
  for (const [status, target, headers] of refusals) {
    const refused = await openSocket(endpoint, target, headers);
    assert.equal(refused.status, status);
    await refused.closed;
  }
  assert.deepEqual(chrome.upgrades, []);
});

void test('taking control drops the agent and refuses it until control returns', async (t) => {
  const { chrome, gateway, endpoint, token, authorized, changes } = await fixture(t);
  const path = '/devtools/browser/8f1c-browser';
  const first = await openSocket(endpoint, path, handshake(token));
  const second = await openSocket(endpoint, '/devtools/page/PAGE1', handshake(token));
  assert.equal(gateway.connected, true);

  gateway.lock();
  assert.equal(gateway.connected, false);
  await Promise.all([first.closed, second.closed]);
  assert.deepEqual(changes, [true, true, false]);
  const refused = await request(endpoint, '/json/version', authorized);
  assert.equal(refused.status, 423);
  assert.deepEqual(JSON.parse(refused.body), { error: USER_HAS_CONTROL });
  const refusedSocket = await openSocket(endpoint, path, handshake(token));
  assert.equal(refusedSocket.status, 'HTTP/1.1 423 Locked');
  await refusedSocket.closed;
  assert.equal(chrome.upgrades.length, 2);
  assert.equal((await request(endpoint, '/json/version', {})).status, 403);

  gateway.lock();
  gateway.unlock();
  assert.equal((await request(endpoint, '/json/version', authorized)).status, 200);
  const resumed = await openSocket(endpoint, path, handshake(token), 'again');
  assert.equal(await resumed.read(10), 'echo:again');
  assert.equal(gateway.connected, true);
  resumed.socket.destroy();
});

void test('taking control refuses a discovery request that is already waiting on Chrome', async (t) => {
  const { chrome, gateway, endpoint, authorized } = await fixture(t);
  let release = (): void => undefined;
  chrome.discovery = {
    status: 200,
    body: '{}',
    hold: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  const pending = request(endpoint, '/json/version', authorized);
  await eventually(() => chrome.discovery === undefined, 'Chrome receives the request');
  gateway.lock();
  release();
  assert.equal((await pending).status, 423);
});

void test('stopping closes every socket and the listener', async (t) => {
  const { gateway, endpoint, token, authorized, changes } = await fixture(t);
  await assert.rejects(gateway.start(), /already open/);
  const agent = await openSocket(endpoint, '/devtools/browser/8f1c-browser', handshake(token));
  const stopping = gateway.stop();
  assert.equal(gateway.connected, false);
  await Promise.all([stopping, gateway.stop(), agent.closed]);
  assert.deepEqual(changes, [true, false]);
  await assert.rejects(request(endpoint, '/json/version', authorized), { code: 'ECONNREFUSED' });
});

void test('a socket opened while Chrome is gone closes quietly', async (t) => {
  const { chrome, gateway, endpoint, token, changes } = await fixture(t);
  await chrome.close();
  await assert.rejects(openSocket(endpoint, '/devtools/browser/8f1c-browser', handshake(token)), /closed first/);
  assert.equal(gateway.connected, false);
  assert.deepEqual(changes, []);
});
