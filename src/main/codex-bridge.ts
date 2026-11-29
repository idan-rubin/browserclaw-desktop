import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { CLEANUP_TIMEOUT_MS, READ_TIMEOUT_MS } from './shared-page';

const RESPONSE_TIMEOUT_MS = READ_TIMEOUT_MS + CLEANUP_TIMEOUT_MS + 3_000;

export class CodexBridge {
  private readonly discoveryFile: string;
  private server: Server | undefined;
  private lifecycle = Promise.resolve();

  constructor(
    private readonly userData: string,
    private readonly read: () => Promise<{ title: string; text: string }>,
  ) {
    this.discoveryFile = join(userData, 'codex-bridge.json');
  }

  start(): Promise<void> {
    const operation = this.lifecycle.then(() => this.open());
    this.lifecycle = operation.catch(() => undefined);
    return operation;
  }

  stop(): Promise<void> {
    const operation = this.lifecycle.then(() => this.close());
    this.lifecycle = operation.catch(() => undefined);
    return operation;
  }

  private async open(): Promise<void> {
    if (this.server !== undefined) return;
    const token = randomBytes(32).toString('hex');
    const authorization = Buffer.from('Bearer ' + token);
    const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
      void this.serve(req, res, server, authorization);
    });
    server.maxConnections = 16;
    server.setTimeout(RESPONSE_TIMEOUT_MS + 2000, (socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const temporary = this.discoveryFile + '.' + randomBytes(12).toString('hex');
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Could not open the Codex connection.');
      mkdirSync(this.userData, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ port: address.port, token }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.discoveryFile);
      this.server = server;
    } catch (error) {
      server.close();
      rmSync(temporary, { force: true });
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

  private async serve(req: IncomingMessage, res: ServerResponse, server: Server, authorization: Buffer): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const address = server.address();
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (
      this.server !== server ||
      address === null ||
      typeof address === 'string' ||
      req.headers.host !== '127.0.0.1:' + String(address.port) ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      supplied.length !== authorization.length ||
      !timingSafeEqual(supplied, authorization)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'GET' || req.url !== '/read-shared-page') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(400).end();
      return;
    }
    const timeout = setTimeout(() => res.writeHead(504).end(), RESPONSE_TIMEOUT_MS);
    res.once('close', () => {
      clearTimeout(timeout);
    });
    try {
      const page = await this.read();
      if (this.server === server && !res.destroyed && !res.writableEnded) {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ title: page.title.slice(0, 512), text: page.text.slice(0, 32_768) }));
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) res.writeHead(409).end();
    } finally {
      clearTimeout(timeout);
    }
  }
}
