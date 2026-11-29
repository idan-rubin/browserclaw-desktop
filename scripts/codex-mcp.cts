import { once } from 'node:events';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { get } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { isAbsolute, join } from 'node:path';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const TOOL = {
  name: 'read_shared_page',
  description: 'Read the title and visible text of the page explicitly shared in BrowserClaw Desktop.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
class SharedPageError extends Error {}

const NOT_SHARED = 'Open BrowserClaw Desktop and share the page with Codex, then try again.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDiscovery(dir: string): { port: number; token: string } {
  const fd = openSync(join(dir, 'codex-bridge.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) throw new Error(NOT_SHARED);
    if (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error(NOT_SHARED);
    }
    const data = Buffer.alloc(1025);
    const length = readSync(fd, data, 0, data.length, 0);
    if (length > 1024) throw new Error(NOT_SHARED);
    const value: unknown = JSON.parse(data.toString('utf8', 0, length));
    if (
      !isRecord(value) ||
      typeof value.port !== 'number' ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65535 ||
      typeof value.token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.token)
    )
      throw new Error(NOT_SHARED);
    return { port: value.port, token: value.token };
  } finally {
    closeSync(fd);
  }
}

async function readSharedPage(dir: string): Promise<string> {
  const { port, token } = readDiscovery(dir);
  // A direct socket keeps the local bearer credential out of configured HTTP proxies and redirects.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/read-shared-page',
        agent: false,
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(30_000),
      },
      resolve,
    );
    request.once('error', reject);
  });
  try {
    if (response.statusCode === 409)
      throw new SharedPageError(
        'Chrome could not read the shared page. Check the page in Chrome and share its final address.',
      );
    if (response.statusCode === 504) throw new SharedPageError('The shared page took too long to load. Try again.');
    if (response.statusCode !== 200) throw new Error(NOT_SHARED);
    const parts: Buffer[] = [];
    let total = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) throw new Error(NOT_SHARED);
      parts.push(chunk);
    }
    const page: unknown = JSON.parse(Buffer.concat(parts, total).toString('utf8'));
    if (!isRecord(page) || typeof page.title !== 'string' || typeof page.text !== 'string') throw new Error(NOT_SHARED);
    return JSON.stringify({ title: page.title, text: page.text });
  } finally {
    response.destroy();
  }
}

type Id = string | number | null;
const rpcError = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const result = (id: Id, value: unknown) => ({ jsonrpc: '2.0', id, result: value });

async function main(dir: string): Promise<void> {
  let initialized = false;
  async function dispatch(line: Buffer): Promise<unknown> {
    let request: unknown;
    try {
      request = JSON.parse(line.toString('utf8'));
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return rpcError(null, -32600, 'Invalid request');
    }
    if (request.id === undefined) return; // Notifications have no JSON-RPC response.
    const id = request.id;
    if (typeof id !== 'string' && typeof id !== 'number') return rpcError(null, -32600, 'Invalid request id');
    if (request.method === 'ping') return result(id, {});
    const params = request.params;
    if (request.method === 'initialize') {
      if (initialized) return rpcError(id, -32600, 'Already initialized');
      if (!isRecord(params) || typeof params.protocolVersion !== 'string')
        return rpcError(id, -32602, 'Invalid initialization');
      initialized = true;
      const protocolVersion = PROTOCOL_VERSIONS.includes(params.protocolVersion)
        ? params.protocolVersion
        : PROTOCOL_VERSIONS[0];
      return result(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'browserclaw-desktop', version: '0.1.0' },
      });
    }
    // Newer clients may probe server/discover before falling back to the initialize handshake.
    if (request.method !== 'tools/list' && request.method !== 'tools/call')
      return rpcError(id, -32601, 'Method not found');
    if (!initialized) return rpcError(id, -32002, 'Initialize first');
    if (request.method === 'tools/list') return result(id, { tools: [TOOL] });
    if (!isRecord(params) || params.name !== TOOL.name) return rpcError(id, -32602, 'Unknown tool');
    const args = params.arguments;
    if (args !== undefined && (!isRecord(args) || Object.keys(args).length > 0))
      return rpcError(id, -32602, 'This tool accepts no arguments');
    try {
      return result(id, { content: [{ type: 'text', text: await readSharedPage(dir) }] });
    } catch (error) {
      const text = error instanceof SharedPageError ? error.message : NOT_SHARED;
      return result(id, { isError: true, content: [{ type: 'text', text }] });
    }
  }

  // Accumulate at most one bounded newline-delimited frame, even if the sender omits newlines.
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      size += end - offset;
      if (size <= MAX_FRAME_BYTES) parts.push(chunk.subarray(offset, end));
      offset = end + 1;
      if (newline < 0) break;
      const reply =
        size > MAX_FRAME_BYTES
          ? rpcError(null, -32600, 'Message too large')
          : await dispatch(Buffer.concat(parts, size));
      parts = [];
      size = 0;
      if (reply !== undefined && !process.stdout.write(JSON.stringify(reply) + '\n'))
        await once(process.stdout, 'drain');
    }
  }
}

const [flag, dataDir, ...extra] = process.argv.slice(2);
if (flag !== '--user-data' || typeof dataDir !== 'string' || !isAbsolute(dataDir) || extra.length > 0) {
  process.stderr.write('Usage: codex-mcp --user-data <absolute-directory>\n');
  process.exitCode = 1;
} else {
  void main(dataDir).catch(() => {
    process.exitCode = 1;
  });
}
