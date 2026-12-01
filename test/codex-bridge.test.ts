import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { CodexBridge } from '../src/main/codex-bridge';
import { request } from './fake-chrome';

interface Discovery {
  endpoint: string;
  token: string;
  authorized: (path?: string) => Record<string, string>;
}

function discovery(file: string): Discovery {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(typeof value === 'object' && value !== null && 'port' in value && typeof value.port === 'number');
  assert.ok('token' in value && typeof value.token === 'string');
  const token = value.token;
  return {
    endpoint: `http://127.0.0.1:${String(value.port)}`,
    token: value.token,
    authorized: (path = '/read') => {
      const nonce = randomBytes(32).toString('hex');
      return {
        authorization:
          'Keela ' + createHmac('sha256', token).update('request\0').update(nonce).update(path).digest('hex'),
        'x-keela-challenge': nonce,
      };
    },
  };
}

function fixture(t: TestContext): { dir: string; file: string; bridge: CodexBridge } {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-bridge-'));
  const bridge = new CodexBridge(dir);
  t.after(async () => {
    await Promise.all([bridge.release('first'), bridge.release('second')]);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file: join(dir, 'codex-bridge.json'), bridge };
}

async function status(endpoint: string, headers: Record<string, string>, path = '/read'): Promise<number | undefined> {
  return (await request(endpoint, path, headers)).status;
}

void test('the connection restricts local access, rotates credentials, and revokes a pending request', async (t) => {
  const { file, bridge } = fixture(t);
  const events = new EventEmitter();
  bridge.route('/read', {
    timeoutMs: 5_000,
    handle: async () => {
      events.emit('reading');
      await once(events, 'release');
      return { title: 'Fixture' };
    },
  });

  await Promise.all([bridge.hold('first'), bridge.hold('first')]);
  const first = discovery(file);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await status(first.endpoint, {}), 403);
  assert.equal(await status(first.endpoint, { authorization: first.token }), 403);
  assert.equal(await status(first.endpoint, { ...first.authorized(), origin: 'https://example.org' }), 403);
  assert.equal(await status(first.endpoint, { ...first.authorized(), 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await status(first.endpoint, { ...first.authorized(), host: 'example.org' }), 403);
  assert.equal(await status(first.endpoint, first.authorized('/read?tab=other'), '/read?tab=other'), 404);
  assert.equal(await status(first.endpoint, first.authorized('/elsewhere')), 403);
  assert.equal(await status(first.endpoint, first.authorized('/elsewhere'), '/elsewhere'), 404);
  assert.equal((await request(first.endpoint, '/read', first.authorized(), 'POST')).status, 404);
  assert.equal(await status(first.endpoint, { ...first.authorized(), 'content-length': '2' }), 400);

  const reading = once(events, 'reading');
  const pending = assert.rejects(status(first.endpoint, first.authorized()));
  await reading;
  await Promise.all([bridge.release('first'), bridge.release('first')]);
  events.emit('release');
  await pending;
  assert.equal(existsSync(file), false);
  await bridge.hold('first');
  const second = discovery(file);
  assert.notEqual(second.token, first.token);
  assert.equal(await status(second.endpoint, first.authorized()), 403);
});

void test('the connection keeps its credentials until every holder has released it', async (t) => {
  const { file, bridge } = fixture(t);
  bridge.route('/read', { timeoutMs: 5_000, handle: () => Promise.resolve({ ok: true }) });
  await bridge.hold('first');
  const opened = discovery(file);
  await bridge.hold('second');
  assert.equal(discovery(file).token, opened.token);
  assert.equal(discovery(file).endpoint, opened.endpoint);
  await bridge.release('first');
  assert.deepEqual(await request(opened.endpoint, '/read', opened.authorized()), { status: 200, body: '{"ok":true}' });
  await bridge.release('second');
  assert.equal(existsSync(file), false);
  await assert.rejects(status(opened.endpoint, opened.authorized()), { code: 'ECONNREFUSED' });
});

void test('ending and reapproving a page changes its credential while the agent connection remains open', async (t) => {
  const { dir, file, bridge: agent } = fixture(t);
  const page = new CodexBridge(dir, 'page');
  t.after(() => page.release('page'));
  agent.route('/status', { timeoutMs: 1000, handle: () => Promise.resolve({ running: true }) });
  page.route('/read', { timeoutMs: 1000, handle: () => Promise.resolve({ text: 'approved' }) });
  await agent.hold('first');
  await page.hold('page');
  const agentGrant = discovery(file);
  const pageFile = join(dir, 'codex-page-bridge.json');
  const oldGrant = discovery(pageFile);
  assert.equal(await status(oldGrant.endpoint, agentGrant.authorized()), 403);
  await page.release('page');
  assert.equal(existsSync(pageFile), false);
  await page.hold('page');
  const freshGrant = discovery(pageFile);
  assert.equal(await status(freshGrant.endpoint, oldGrant.authorized()), 403);
  assert.equal(await status(freshGrant.endpoint, freshGrant.authorized()), 200);
  assert.equal(await status(agentGrant.endpoint, agentGrant.authorized('/status'), '/status'), 200);
});

void test('a route answers with its reply, nothing to serve, a failure, or a timeout', async (t) => {
  const { file, bridge } = fixture(t);
  const abandoned = new EventEmitter();
  bridge.route('/reply', { timeoutMs: 5_000, handle: () => Promise.resolve({ title: 'Report', count: 2 }) });
  bridge.route('/nothing', { timeoutMs: 5_000, handle: () => Promise.resolve(undefined) });
  bridge.route('/failure', { timeoutMs: 5_000, handle: () => Promise.reject(new Error('Chrome went away')) });
  bridge.route('/slow', {
    timeoutMs: 50,
    handle: (signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          abandoned.emit('abandoned');
          resolve({ late: true });
        });
      }),
  });
  await bridge.hold('first');
  const { endpoint, authorized } = discovery(file);
  assert.deepEqual(await request(endpoint, '/reply', authorized('/reply')), {
    status: 200,
    body: '{"title":"Report","count":2}',
  });
  assert.equal(await status(endpoint, authorized('/nothing'), '/nothing'), 404);
  assert.equal(await status(endpoint, authorized('/failure'), '/failure'), 409);
  const gaveUp = once(abandoned, 'abandoned');
  assert.equal(await status(endpoint, authorized('/slow'), '/slow'), 504);
  await gaveUp;
});

void test('a failed start leaves the connection closed and can be retried', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browserclaw-bridge-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const blocked = join(dir, 'not-a-directory');
  writeFileSync(blocked, '');
  const bridge = new CodexBridge(join(blocked, 'data'));
  await assert.rejects(bridge.hold('first'));
  await assert.rejects(bridge.hold('first'));
  await bridge.release('first');
});
