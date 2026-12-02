import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { Duplex } from 'node:stream';
import { generate } from 'selfsigned';
import { WebSocket, WebSocketServer } from 'ws';
import { discoveryTarget, MAX_CDP_MESSAGE_BYTES, MAX_CDP_REPLY_BYTES } from './chrome-transport';
import type { ChromeSession, ChromeTransport } from './chrome-transport';
import { ConnectionAdmission } from './connection-admission';

const BROWSER_PATH = '/devtools/browser/browserclaw';
const PAGE_PATH = /^\/devtools\/page\/([\w-]+)$/;
const MAX_DISCOVERY_BYTES = 1024 * 1024;
const MAX_UNSENT_BYTES = 2 * MAX_CDP_REPLY_BYTES;

export const USER_HAS_CONTROL = 'The person took control of the browser. Wait until they hand it back.';

export interface AgentEndpoint {
  endpoint: string;
  token: string;
}

interface Peer {
  socket: Duplex;
  websocket?: WebSocket;
  session?: ChromeSession;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class AgentGateway {
  private server: Server | undefined;
  private host = '';
  private authorization = Buffer.alloc(0);
  private locked = false;
  private discoveries = 0;
  private attaching = 0;
  private readonly sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: MAX_CDP_MESSAGE_BYTES,
  });
  private readonly peers = new Set<Peer>();

  constructor(
    private readonly chrome: ChromeTransport,
    private readonly onChange: () => void,
  ) {}

  get connected(): boolean {
    for (const peer of this.peers) if (peer.websocket !== undefined) return true;
    return false;
  }

  async start(): Promise<AgentEndpoint & { certificate: string }> {
    if (this.server !== undefined) throw new Error('The agent connection is already open.');
    const { cert, private: key } = await generate([{ name: 'commonName', value: '127.0.0.1' }], {
      keyType: 'ec',
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
      ],
    });
    const server = createServer(
      { cert, key, handshakeTimeout: 5000, maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 },
      (req, res) => {
        void this.serve(req, res, admission);
      },
    );
    const admission = new ConnectionAdmission(server, 32);
    server.on('upgrade', (req, socket, head) => {
      void this.upgrade(req, socket, head, admission);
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
    this.server = server;
    this.locked = false;
    const endpoint = this.nextEndpoint();
    this.authorization = Buffer.from('Bearer ' + endpoint.token);
    return { ...endpoint, certificate: cert };
  }

  nextEndpoint(): AgentEndpoint {
    return { endpoint: 'https://' + this.host, token: randomBytes(32).toString('hex') };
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

  unlock(endpoint: AgentEndpoint): void {
    if (!this.locked) return;
    this.authorization = Buffer.from('Bearer ' + endpoint.token);
    this.locked = false;
  }

  private disconnect(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    peer.socket.destroy();
    peer.session?.close();
    if (peer.websocket !== undefined) this.onChange();
  }

  private drop(): void {
    for (const peer of this.peers) this.disconnect(peer);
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

  private async serve(req: IncomingMessage, res: ServerResponse, admission: ConnectionAdmission): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const permitted = (): boolean => {
      if (!this.authorized(req)) {
        res.writeHead(403).end();
        return false;
      }
      if (this.locked) {
        res.writeHead(423, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: USER_HAS_CONTROL }));
        return false;
      }
      return true;
    };
    if (!permitted()) return;
    const path = req.url;
    if (req.method !== 'GET' || (path !== '/json/list' && path !== '/json/version' && path !== '/json/version/')) {
      res.writeHead(404).end();
      return;
    }
    if (this.discoveries >= 8 || !admission.admit(req.socket)) {
      res.writeHead(429).end();
      return;
    }
    this.discoveries++;
    try {
      const body = JSON.stringify(await (path === '/json/list' ? this.targets() : this.version()));
      if (Buffer.byteLength(body) > MAX_DISCOVERY_BYTES) throw new Error('Chrome sent too much.');
      // Chrome can answer after the person has taken control and handed it back with a new credential.
      if (permitted()) res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      res.writeHead(502).end();
    } finally {
      this.discoveries--;
    }
  }

  private async version(): Promise<Record<string, unknown>> {
    const info = await this.chrome.query('Browser.getVersion');
    return {
      Browser: info.product,
      'Protocol-Version': info.protocolVersion,
      'User-Agent': info.userAgent,
      'V8-Version': info.jsVersion,
      webSocketDebuggerUrl: 'wss://' + this.host + BROWSER_PATH,
    };
  }

  private async targets(): Promise<Record<string, unknown>[]> {
    const { targetInfos } = await this.chrome.query('Target.getTargets');
    if (!Array.isArray(targetInfos)) throw new Error('Chrome did not return its targets.');
    let remaining = MAX_DISCOVERY_BYTES - 2;
    return targetInfos.flatMap((target: unknown) => {
      if (!isRecord(target) || typeof target.targetId !== 'string')
        throw new Error('Chrome returned an invalid target.');
      const summary = discoveryTarget(target);
      if (summary === undefined) return [];
      const item = {
        id: target.targetId,
        type: target.type,
        title: summary.title,
        url: target.url,
        webSocketDebuggerUrl: 'wss://' + this.host + '/devtools/page/' + target.targetId,
      };
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > remaining) return [];
      remaining -= bytes;
      return [item];
    });
  }

  private async upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    admission: ConnectionAdmission,
  ): Promise<void> {
    socket.on('error', () => socket.destroy());
    const refuse = (status: string): void => {
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
    };
    if (!this.authorized(req)) {
      refuse('403 Forbidden');
      return;
    }
    if (this.locked) {
      refuse('423 Locked');
      return;
    }
    const target = PAGE_PATH.exec(req.url ?? '')?.[1];
    if (req.method !== 'GET' || (req.url !== BROWSER_PATH && target === undefined)) {
      refuse('404 Not Found');
      return;
    }

    if (this.attaching >= 8 || !admission.admit(req.socket)) {
      refuse('429 Too Many Requests');
      return;
    }
    this.attaching++;
    const peer: Peer = { socket };
    this.peers.add(peer);
    const disconnect = (): void => {
      this.disconnect(peer);
    };
    socket.once('error', disconnect);
    socket.once('close', disconnect);
    // Attach before acknowledging the upgrade, so the first WebSocket message can go straight to Chrome.
    try {
      const session = await this.chrome.connect(
        (text) => {
          const ws = peer.websocket;
          if (ws?.readyState !== WebSocket.OPEN) return;
          if (ws.bufferedAmount + Buffer.byteLength(text) > MAX_UNSENT_BYTES) disconnect();
          else ws.send(text);
        },
        disconnect,
        target,
      );
      if (!this.peers.has(peer)) {
        session.close();
        return;
      }
      peer.session = session;
      this.sockets.handleUpgrade(req, socket, head, (ws) => {
        peer.websocket = ws;
        ws.on('error', disconnect);
        ws.once('close', disconnect);
        ws.on('message', (data, binary) => {
          if (!this.peers.has(peer)) return;
          try {
            if (binary || !Buffer.isBuffer(data)) throw new Error('Expected a text command.');
            session.send(data.toString('utf8'));
          } catch {
            disconnect();
          }
        });
        this.onChange();
      });
    } catch {
      if (this.peers.has(peer)) refuse('502 Bad Gateway');
    } finally {
      this.attaching--;
    }
  }
}
