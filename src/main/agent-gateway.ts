import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, get } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

const DISCOVERY_PATHS = new Set(['/json/version', '/json/version/', '/json/list']);
const SOCKET_PATH = /^\/devtools\/(?:browser|page)\/[\w-]+$/;
const SOCKET_URL = /^ws:\/\/[^/]+(\/devtools\/(?:browser|page)\/[\w-]+)$/;
const SOCKET_KEY = /^[A-Za-z0-9+/]{22}==$/;
const MAX_DISCOVERY_BYTES = 1024 * 1024;
const CHROME_TIMEOUT_MS = 5_000;

export const USER_HAS_CONTROL = 'The person took control of the browser. Wait until they hand it back.';

export interface AgentEndpoint {
  endpoint: string;
  token: string;
}

interface Tunnel {
  client: Duplex;
  chrome: Socket;
  open: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class AgentGateway {
  private server: Server | undefined;
  private host = '';
  private authorization = Buffer.alloc(0);
  private locked = false;
  private readonly tunnels = new Set<Tunnel>();

  constructor(
    private readonly chromePort: number,
    private readonly onChange: () => void,
  ) {}

  get connected(): boolean {
    for (const tunnel of this.tunnels) if (tunnel.open) return true;
    return false;
  }

  async start(): Promise<AgentEndpoint> {
    if (this.server !== undefined) throw new Error('The agent connection is already open.');
    const token = randomBytes(32).toString('hex');
    const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
      void this.serve(req, res);
    });
    server.maxConnections = 32;
    server.on('upgrade', (req, client, head) => {
      this.upgrade(req, client, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('Could not open the agent connection.');
    }
    this.host = '127.0.0.1:' + String(address.port);
    this.authorization = Buffer.from('Bearer ' + token);
    this.server = server;
    return { endpoint: 'http://' + this.host, token };
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    this.server = undefined;
    const closed = new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    this.drop();
    server.closeAllConnections();
    await closed;
  }

  lock(): void {
    this.locked = true;
    this.drop();
  }

  unlock(): void {
    this.locked = false;
  }

  private drop(): void {
    const wasConnected = this.connected;
    for (const tunnel of this.tunnels) {
      tunnel.client.destroy();
      tunnel.chrome.destroy();
    }
    this.tunnels.clear();
    if (wasConnected) this.onChange();
  }

  private authorized(req: IncomingMessage): boolean {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    return (
      this.server !== undefined &&
      req.headers.host === this.host &&
      req.headers.origin === undefined &&
      req.headers['sec-fetch-site'] === undefined &&
      supplied.length === this.authorization.length &&
      timingSafeEqual(supplied, this.authorization)
    );
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const refusedWhileLocked = (): boolean => {
      if (!this.locked) return false;
      res.writeHead(423, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: USER_HAS_CONTROL }));
      return true;
    };
    if (!this.authorized(req)) {
      res.writeHead(403).end();
      return;
    }
    if (refusedWhileLocked()) return;
    if (req.method !== 'GET' || req.url === undefined || !DISCOVERY_PATHS.has(req.url)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await this.discover(req.url);
      if (!refusedWhileLocked()) res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      res.writeHead(502).end();
    }
  }

  private async discover(path: string): Promise<string> {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(
        {
          hostname: '127.0.0.1',
          port: this.chromePort,
          path,
          agent: false,
          signal: AbortSignal.timeout(CHROME_TIMEOUT_MS),
        },
        resolve,
      ).once('error', reject);
    });
    try {
      if (response.statusCode !== 200) throw new Error('Chrome refused the request.');
      const parts: Buffer[] = [];
      let total = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > MAX_DISCOVERY_BYTES) throw new Error('Chrome sent too much.');
        parts.push(chunk);
      }
      const reply: unknown = JSON.parse(Buffer.concat(parts, total).toString('utf8'));
      return JSON.stringify(Array.isArray(reply) ? reply.map((entry) => this.advertise(entry)) : this.advertise(reply));
    } finally {
      response.destroy();
    }
  }

  private advertise(entry: unknown): Record<string, unknown> {
    if (!isRecord(entry)) throw new Error('Chrome sent an unexpected reply.');
    const advertised = Object.fromEntries(
      Object.entries(entry).filter(([key]) => key !== 'webSocketDebuggerUrl' && key !== 'devtoolsFrontendUrl'),
    );
    const path =
      typeof entry.webSocketDebuggerUrl === 'string' ? SOCKET_URL.exec(entry.webSocketDebuggerUrl)?.[1] : undefined;
    if (path !== undefined) advertised.webSocketDebuggerUrl = 'ws://' + this.host + path;
    return advertised;
  }

  private upgrade(req: IncomingMessage, client: Duplex, head: Buffer): void {
    const refuse = (status: string): void => {
      client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => client.destroy());
    };
    if (!this.authorized(req)) {
      refuse('403 Forbidden');
      return;
    }
    if (this.locked) {
      refuse('423 Locked');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (req.method !== 'GET' || req.url === undefined || !SOCKET_PATH.test(req.url)) {
      refuse('404 Not Found');
      return;
    }
    if (key === undefined || !SOCKET_KEY.test(key) || req.headers['sec-websocket-version'] !== '13') {
      refuse('400 Bad Request');
      return;
    }
    const chrome = connect({ host: '127.0.0.1', port: this.chromePort });
    const tunnel: Tunnel = { client, chrome, open: false };
    const close = (): void => {
      client.destroy();
      chrome.destroy();
      if (this.tunnels.delete(tunnel) && tunnel.open) this.onChange();
    };
    // The listener keeps its sockets half open, so one side ending has to end the other.
    const endAfter = (ended: Duplex, other: Duplex): void => {
      ended.once('end', () => other.end(() => other.destroy()));
    };
    endAfter(client, chrome);
    endAfter(chrome, client);
    for (const socket of [client, chrome]) {
      socket.once('error', close);
      socket.once('close', close);
    }
    chrome.setNoDelay(true);
    chrome.once('connect', () => {
      // Only the handshake fields Chrome needs are forwarded: no credentials, origin or extensions.
      chrome.write(
        [
          `GET ${req.url ?? ''} HTTP/1.1`,
          `Host: 127.0.0.1:${String(this.chromePort)}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      if (head.length > 0) chrome.write(head);
      client.pipe(chrome);
      chrome.pipe(client);
    });
    chrome.once('data', (reply: Buffer) => {
      if (!this.tunnels.has(tunnel) || !reply.subarray(0, 12).equals(Buffer.from('HTTP/1.1 101'))) return;
      tunnel.open = true;
      this.onChange();
    });
    this.tunnels.add(tunnel);
  }
}
