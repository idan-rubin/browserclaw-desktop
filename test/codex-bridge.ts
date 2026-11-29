import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { CodexBridge } from '../src/main/codex-bridge';

function discovery(file: string): { port: number; token: string } {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(typeof value === 'object' && value !== null && 'port' in value && typeof value.port === 'number');
  assert.ok('token' in value && typeof value.token === 'string');
  return { port: value.port, token: value.token };
}

function status(
  port: number,
  headers: Record<string, string>,
  path = '/read-shared-page',
): Promise<number | undefined> {
  return new Promise((done, fail) => {
    get({ hostname: '127.0.0.1', port, path, headers, agent: false }, (response) => {
      response.resume();
      done(response.statusCode);
    }).once('error', fail);
  });
}

void test('sharing restricts local access, rotates credentials, and revokes a pending read', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-bridge-'));
  const file = join(dir, 'codex-bridge.json');
  const events = new EventEmitter();
  const bridge = new CodexBridge(dir, async () => {
    events.emit('reading');
    await once(events, 'release');
    return { title: 'Fixture', text: 'Shared' };
  });
  t.after(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  await Promise.all([bridge.start(), bridge.start()]);
  const first = discovery(file);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const authorized = { authorization: 'Bearer ' + first.token };
  assert.equal(await status(first.port, {}), 403);
  assert.equal(await status(first.port, { ...authorized, origin: 'https://example.org' }), 403);
  assert.equal(await status(first.port, { ...authorized, host: 'example.org' }), 403);
  assert.equal(await status(first.port, authorized, '/read-shared-page?tab=other'), 404);

  const reading = once(events, 'reading');
  const pending = assert.rejects(status(first.port, authorized));
  await reading;
  await Promise.all([bridge.stop(), bridge.stop()]);
  events.emit('release');
  await pending;
  assert.equal(existsSync(file), false);
  await bridge.start();
  const second = discovery(file);
  assert.notEqual(second.token, first.token);
  assert.equal(await status(second.port, authorized), 403);
});

void test('stdio lists one read-only tool, rejects tab selectors, and reads the shared page', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-mcp-'));
  let reads = 0;
  const bridge = new CodexBridge(dir, () => {
    reads++;
    return Promise.resolve({ title: 'Test report', text: 'Fixture total 42' });
  });
  t.after(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await bridge.start();
  const client = spawn(process.execPath, [resolve('dist/tools/scripts/codex-mcp.cjs'), '--user-data', dir]);
  const closed = once(client, 'close');
  const frames = [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'read_shared_page', arguments: { tab: 'other' } } },
    { id: 4, method: 'tools/call', params: { name: 'read_shared_page', arguments: {} } },
  ];
  client.stdin.end(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n');
  let output = '';
  for await (const chunk of client.stdout as AsyncIterable<Buffer>) output += chunk.toString('utf8');
  assert.equal((await closed)[0], 0);
  const replies: unknown[] = output
    .trim()
    .split('\n')
    .map((line: string): unknown => JSON.parse(line));
  assert.equal(replies.length, 4);
  assert.match(JSON.stringify(replies[0]), /2025-06-18/);
  assert.match(JSON.stringify(replies[1]), /"readOnlyHint":true/);
  assert.deepEqual(replies[2], {
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32602, message: 'This tool accepts no arguments' },
  });
  assert.deepEqual(replies[3], {
    jsonrpc: '2.0',
    id: 4,
    result: { content: [{ type: 'text', text: JSON.stringify({ title: 'Test report', text: 'Fixture total 42' }) }] },
  });
  assert.equal(reads, 1);
});
