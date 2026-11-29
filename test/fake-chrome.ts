import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export const SOCKET_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

export interface FakeChrome {
  port: number;
  // What the gateway forwarded for each socket it opened.
  upgrades: { url: string | undefined; headers: IncomingHttpHeaders }[];
  // Replaces the reply to the next discovery request.
  discovery: { status: number; body: string; hold?: Promise<void> } | undefined;
  dropSockets(): void;
  close(): Promise<void>;
}

export async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return address.port;
}

// Stands in for Chrome's debugging port: discovery over HTTP, and sockets that echo.
export async function fakeChrome(): Promise<FakeChrome> {
  const sockets = new Set<Duplex>();
  const server = createServer((req, res) => {
    const origin = `127.0.0.1:${String(chrome.port)}`;
    const override = chrome.discovery;
    chrome.discovery = undefined;
    void (override?.hold ?? Promise.resolve()).then(() => {
      if (override !== undefined) {
        res.writeHead(override.status, { 'content-type': 'application/json' }).end(override.body);
      } else if (req.url === '/json/version' || req.url === '/json/version/') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            Browser: 'Chrome/153.0.0.0',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: `ws://${origin}/devtools/browser/8f1c-browser`,
          }),
        );
      } else if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify([
            {
              id: 'PAGE1',
              type: 'page',
              title: 'Example',
              url: 'https://example.org/',
              devtoolsFrontendUrl: `https://chrome-devtools-frontend.appspot.com/inspector.html?ws=${origin}/devtools/page/PAGE1`,
              webSocketDebuggerUrl: `ws://${origin}/devtools/page/PAGE1`,
            },
            { id: 'WORKER', type: 'service_worker', webSocketDebuggerUrl: `ws://${origin}/somewhere/else` },
            { id: 'BARE', type: 'other' },
          ]),
        );
      } else {
        res.writeHead(404).end();
      }
    });
  });
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    chrome.upgrades.push({ url: req.url, headers: req.headers });
    if (req.url?.endsWith('/GONE') === true) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: fixture\r\n\r\n',
    );
    const echo = (chunk: Buffer): boolean => socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    if (head.length > 0) echo(head);
    socket.on('data', echo);
  });
  const chrome: FakeChrome = {
    port: await listen(server),
    upgrades: [],
    discovery: undefined,
    dropSockets: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      if (!server.listening) return;
      chrome.dropSockets();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  return chrome;
}

export function request(
  endpoint: string,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<{ status: number | undefined; body: string }> {
  const { hostname, port } = new URL(endpoint);
  return new Promise((resolve, reject) => {
    httpRequest({ hostname, port, path, headers, method, agent: false }, (response) => {
      const parts: Buffer[] = [];
      response.on('data', (chunk: Buffer) => parts.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        resolve({ status: response.statusCode, body: Buffer.concat(parts).toString('utf8') });
      });
    })
      .once('error', reject)
      .end();
  });
}

export interface RawSocket {
  // The status line of the reply to the handshake.
  status: string;
  socket: Socket;
  // Resolves with everything received after the handshake, once at least `bytes` have arrived.
  read(bytes: number): Promise<string>;
  closed: Promise<void>;
}

// A WebSocket handshake over a plain socket: the gateway relays bytes, so tests need no framing.
export function openSocket(
  endpoint: string,
  path: string,
  headers: Record<string, string>,
  firstBytes = '',
): Promise<RawSocket> {
  const { hostname, port, host } = new URL(endpoint);
  const socket = connect({ host: hostname, port: Number(port) });
  const fields = { Host: host, Upgrade: 'websocket', Connection: 'Upgrade', ...headers };
  const lines = Object.entries(fields).map(([name, value]) => `${name}: ${value}`);
  socket.write([`GET ${path} HTTP/1.1`, ...lines, '', firstBytes].join('\r\n'));
  let received = Buffer.alloc(0);
  const waiting = new Set<() => void>();
  socket.on('data', (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    for (const check of waiting) check();
  });
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => {
      resolve();
    });
  });
  socket.on('error', () => undefined);
  const payload = (): Buffer | undefined => {
    const end = received.indexOf('\r\n\r\n');
    return end < 0 ? undefined : received.subarray(end + 4);
  };
  const until = <T>(ready: () => T | undefined): Promise<T> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const value = ready();
        if (value === undefined) return;
        waiting.delete(check);
        resolve(value);
      };
      waiting.add(check);
      void closed.then(() => {
        check();
        reject(new Error('The socket closed first.'));
      });
      check();
    });
  return until(() => (payload() === undefined ? undefined : received.toString('latin1').split('\r\n')[0])).then(
    (status) => ({
      status,
      socket,
      closed,
      read: (bytes) =>
        until(() => {
          const body = payload();
          return body !== undefined && body.length >= bytes ? body.toString('latin1') : undefined;
        }),
    }),
  );
}

export const handshake = (token: string): Record<string, string> => ({
  Authorization: 'Bearer ' + token,
  'Sec-WebSocket-Key': SOCKET_KEY,
  'Sec-WebSocket-Version': '13',
});
