import { strict as assert } from 'node:assert';
import { once, EventEmitter } from 'node:events';
import { test } from 'node:test';
import { RunManager } from '../src/main/runs';
import type { RunUpdate } from '../src/shared/api';

const request = { prompt: 'Check a page' };
const llm = { provider: 'openai', model: 'test', api_key: 'stub' };
const service = { baseUrl: 'http://127.0.0.1', token: 'stub' };

void test('a pending or active task owns the browser until completion or confirmed cancellation', async (t) => {
  const changes = new EventEmitter();
  const manager = new RunManager(service, (update: RunUpdate) => changes.emit(update.run?.status ?? 'busy'));
  const created = new Promise<Response>((resolve) =>
    changes.once('created', () => {
      resolve(Response.json({ session_id: 'first' }));
    }),
  );
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  let createCalls = 0;
  let stopStatus = 503;

  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit): Response | Promise<Response> => {
    if (init.method === 'POST') {
      createCalls++;
      return created;
    }
    if (url.endsWith('/stream')) return new Response(stream.readable);
    if (init.method === 'DELETE') return Response.json({ message: 'Try again.' }, { status: stopStatus });
    throw new Error('Unexpected request');
  });

  const starting = manager.start(request, llm);
  assert.ok(manager.getState().busy);
  await assert.rejects(manager.start(request, llm), /finish or stop/i);
  changes.emit('created');
  assert.equal(await starting, 'first');

  const waiting = once(changes, 'needs-you');
  await writer.write(new TextEncoder().encode('event: ask_user\ndata: {"question":"Continue?"}\n\n'));
  await waiting;
  assert.equal(manager.getState().runs[0]?.question, 'Continue?');
  await assert.rejects(manager.start(request, llm), /finish or stop/i);
  assert.equal(createCalls, 1);

  await assert.rejects(manager.stop('first'), /Try again/);
  assert.ok(manager.getState().busy);
  assert.equal(manager.getState().runs[0]?.status, 'needs-you');
  stopStatus = 200;
  await manager.stop('first');
  await writer.close();
  assert.equal(manager.getState().busy, false);
  assert.equal(manager.getState().runs[0]?.status, 'stopped');

  manager.cleanUp('done');
  assert.equal(manager.getState().runs.length, 1);
  manager.cleanUp('stopped');
  assert.deepEqual(manager.getState().runs, []);
});

void test('failed creation releases the browser and reports idle to the window', async (t) => {
  const busy: boolean[] = [];
  const manager = new RunManager(service, (update) => busy.push(update.busy));
  t.mock.method(globalThis, 'fetch', () => Response.json({ message: 'Failed to start' }, { status: 500 }));
  await assert.rejects(manager.start(request, llm), /Failed to start/);
  assert.deepEqual(busy, [true, false]);
  assert.deepEqual(manager.getState().runs, []);
});
