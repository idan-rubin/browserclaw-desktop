import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:tls';
import type { Socket } from 'node:net';
import type { ChromeSession, ChromeTransport } from '../src/main/chrome-transport';

export const gatewayCertificates = new Map<string, string>();

export interface FakeChrome {
  transport: ChromeTransport;
  active: Set<ChromeSession>;
  targets: (string | undefined)[];
  close(): Promise<void>;
}

// The pipe is isolated from the caller. Only a debugging session can send and receive CDP messages.
export function fakeChrome(): Promise<FakeChrome> {
  const active = new Set<ChromeSession>();
  const targets: (string | undefined)[] = [];
  const closed = new Map<ChromeSession, () => void>();
  let stopped = false;
  const chrome: FakeChrome = {
    active,
    targets,
    transport: {
      query(method) {
        if (stopped) return Promise.reject(new Error('Chrome closed.'));
        if (method === 'Browser.getVersion') {
          return Promise.resolve({
            product: 'Chrome/153.0.0.0',
            protocolVersion: '1.3',
            userAgent: 'Fixture',
            jsVersion: '15.3',
          });
        }
        return Promise.resolve({
          targetInfos: [
            { targetId: 'PAGE1', type: 'page', title: 'Example', url: 'https://example.org/' },
            { targetId: 'WORKER', type: 'service_worker', title: 'Worker', url: 'https://example.org/worker.js' },
          ],
        });
      },
      connect(onMessage, onClose, targetId) {
        if (stopped || targetId === 'GONE') return Promise.reject(new Error('Chrome target closed.'));
        const session: ChromeSession = {
          send(text) {
            const command = JSON.parse(text) as { id: number; method: string };
            assert.equal(typeof command.method, 'string');
            onMessage(JSON.stringify({ id: command.id, result: { command: command.method } }));
          },
          close() {
            active.delete(session);
            closed.delete(session);
          },
        };
        active.add(session);
        targets.push(targetId);
        closed.set(session, onClose);
        return Promise.resolve(session);
      },
    },
    close() {
      stopped = true;
      for (const [session, onClose] of [...closed]) {
        session.close();
        onClose();
      }
      return Promise.resolve();
    },
  };
  return Promise.resolve(chrome);
}

export function request(
  endpoint: string,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
  ca = gatewayCertificates.get(endpoint),
): Promise<{ status: number | undefined; body: string }> {
  const { hostname, port, protocol } = new URL(endpoint);
  const send = protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    send({ hostname, port, path, headers, method, agent: false, ca }, (response) => {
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
  status: string;
  socket: Socket;
  closed: Promise<void>;
}

// Use an HTTP upgrade directly for assertions about the status code and rejected handshakes.
export function openSocket(endpoint: string, path: string, headers: Record<string, string>): Promise<RawSocket> {
  const { hostname, port, host } = new URL(endpoint);
  const socket = connect({ host: hostname, port: Number(port), ca: gatewayCertificates.get(endpoint) });
  const fields = { Host: host, Upgrade: 'websocket', Connection: 'Upgrade', ...headers };
  const lines = Object.entries(fields).map(([name, value]) => name + ': ' + value);
  socket.write(['GET ' + path + ' HTTP/1.1', ...lines, '', ''].join('\r\n'));
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => {
      resolve();
    }),
  );
  return new Promise((resolve, reject) => {
    let response = '';
    const read = (chunk: Buffer): void => {
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      socket.off('data', read);
      resolve({ status: response.slice(0, response.indexOf('\r\n')), socket, closed });
    };
    socket.on('data', read);
    socket.on('error', reject);
    void closed.then(() => {
      reject(new Error('The socket closed before the handshake.'));
    });
  });
}

export const handshake = (token: string): Record<string, string> => ({
  Authorization: 'Bearer ' + token,
  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version': '13',
});
