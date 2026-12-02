import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ConnectionAdmission } from './connection-admission';
import { writePrivateFile } from './private-file';

export interface BridgeRoute {
  timeoutMs: number;
  // Resolves with the JSON reply, or undefined when there is nothing to serve.
  handle(signal: AbortSignal): Promise<unknown>;
}

export class CodexBridge {
  private readonly discoveryFile: string;
  private readonly routes = new Map<string, BridgeRoute>();
  private readonly holders = new Set<string>();
  private server: Server | undefined;
  private lifecycle = Promise.resolve();

  constructor(userData: string, capability: 'page' | 'agent' = 'agent') {
    this.discoveryFile = join(userData, capability === 'page' ? 'codex-page-bridge.json' : 'codex-bridge.json');
  }

  route(path: string, route: BridgeRoute): void {
    this.routes.set(path, route);
  }

  hold(holder: string): Promise<void> {
    return this.change(async () => {
      this.holders.add(holder);
      try {
        await this.open();
      } catch (error) {
        this.holders.delete(holder);
        throw error;
      }
    });
  }

  release(holder: string): Promise<void> {
    return this.change(async () => {
      this.holders.delete(holder);
      if (this.holders.size === 0) await this.close();
    });
  }

  private change(step: () => Promise<void>): Promise<void> {
    const operation = this.lifecycle.then(step);
    this.lifecycle = operation.catch(() => undefined);
    return operation;
  }

  private async open(): Promise<void> {
    if (this.server !== undefined) return;
    const token = randomBytes(32).toString('hex');
    const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
      void this.serve(req, res, server, token, admission);
    });
    const admission = new ConnectionAdmission(server, 16);
    const longest = Math.max(0, ...[...this.routes.values()].map((route) => route.timeoutMs));
    server.setTimeout(longest + 2000, (socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Could not open the Codex connection.');
      writePrivateFile(this.discoveryFile, JSON.stringify({ port: address.port, token }));
      this.server = server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  private async close(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    this.server = undefined;
    const closed = new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    server.closeAllConnections();
    try {
      rmSync(this.discoveryFile, { force: true });
    } finally {
      await closed;
    }
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    server: Server,
    token: string,
    admission: ConnectionAdmission,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const address = server.address();
    const nonce = req.headers['x-browserclaw-challenge'];
    if (
      this.server !== server ||
      address === null ||
      typeof address === 'string' ||
      req.headers.host !== '127.0.0.1:' + String(address.port) ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      typeof nonce !== 'string' ||
      !/^[a-f0-9]{64}$/.test(nonce)
    ) {
      res.writeHead(403).end();
      return;
    }
    const path = req.url ?? '';
    const supplied = Buffer.from(req.headers.authorization ?? '');
    const authorization = Buffer.from(
      'Browserclaw ' + createHmac('sha256', token).update(`request\0${nonce}${path}`).digest('hex'),
    );
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      res.writeHead(403).end();
      return;
    }
    const route = req.method === 'GET' ? this.routes.get(path) : undefined;
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(400).end();
      return;
    }
    if (!admission.admit(req.socket)) {
      res.writeHead(429).end();
      return;
    }
    const abandoned = new AbortController();
    const timeout = setTimeout(() => res.writeHead(504).end(), route.timeoutMs);
    res.once('close', () => {
      clearTimeout(timeout);
      abandoned.abort();
    });
    const answered = (): boolean => res.destroyed || res.writableEnded;
    try {
      const reply = await route.handle(abandoned.signal);
      if (this.server !== server || answered()) return;
      if (reply === undefined) res.writeHead(404).end();
      else {
        const body = JSON.stringify(reply);
        const proof = createHmac('sha256', token).update(`response\0${nonce}${path}\0${body}`).digest('hex');
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Browserclaw-Proof': proof }).end(body);
      }
    } catch {
      if (!answered()) res.writeHead(409).end();
    } finally {
      clearTimeout(timeout);
    }
  }
}
