import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ChromePipe, MAX_CDP_MESSAGE_BYTES } from '../src/main/chrome-transport';

interface Frame {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

const frame = (message: Frame): Buffer => Buffer.from(JSON.stringify(message) + '\0');

function fixture(t: TestContext) {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent: Frame[] = [];
  let closed = 0;
  const transport = new ChromePipe(input, output, () => ++closed);
  t.after(() => {
    transport.close();
  });
  output.on('data', (buffer: Buffer) => {
    assert.equal(buffer.at(-1), 0);
    sent.push(JSON.parse(buffer.toString('utf8', 0, buffer.length - 1)) as Frame);
  });

  function next(): Frame & { id: number } {
    const command = sent.shift();
    assert.ok(command && typeof command.id === 'number', 'Expected a pending CDP command');
    return { ...command, id: command.id };
  }

  function reply(message: Frame): void {
    input.write(frame(message));
  }

  async function connect(id: string, targetId?: string) {
    const messages: Frame[] = [];
    let closed = 0;
    const connecting = transport.connect(
      (text) => messages.push(JSON.parse(text) as Frame),
      () => ++closed,
      targetId,
    );
    const command = next();
    assert.deepEqual(command, {
      id: command.id,
      method: targetId === undefined ? 'Target.attachToBrowserTarget' : 'Target.attachToTarget',
      params: targetId === undefined ? {} : { targetId, flatten: true },
    });
    reply({ id: command.id, result: { sessionId: id } });
    return { session: await connecting, messages, closed: () => closed };
  }

  return { transport, input, output, next, sent, reply, connect, closed: () => closed };
}

void test('isolates browser, page and nested CDP sessions even when their command IDs overlap', async (t) => {
  const pipe = fixture(t);
  const browser = await pipe.connect('browser');
  const page = await pipe.connect('page', 'target');
  const discovery = pipe.transport.query('Browser.getVersion');
  const { id } = pipe.next();
  for (const [session, sid] of [
    [browser.session, 'browser'],
    [page.session, 'page'],
  ] as const) {
    session.send(JSON.stringify({ id, method: 'Runtime.enable' }));
    assert.deepEqual(pipe.next(), { id, sessionId: sid, method: 'Runtime.enable' });
  }
  const replies = Buffer.concat([
    frame({ id, result: { product: '💻 Chromium' } }),
    frame({ id, sessionId: 'browser', result: { owner: 'browser' } }),
    frame({ id, sessionId: 'page', result: { owner: 'page' } }),
  ]);
  // Split UTF-8 inside a code point and finish all three replies together.
  const split = replies.indexOf(Buffer.from('💻')) + 1;
  pipe.input.write(replies.subarray(0, split));
  pipe.input.write(replies.subarray(split));
  assert.deepEqual(await discovery, { product: '💻 Chromium' });
  assert.deepEqual([...browser.messages], [{ id, result: { owner: 'browser' } }]);
  assert.deepEqual([...page.messages], [{ id, result: { owner: 'page' } }]);

  const child = { method: 'Target.attachedToTarget', params: { sessionId: 'tab' } };
  pipe.reply({ sessionId: 'browser', ...child });
  assert.deepEqual(browser.messages.at(-1), child);
  const command = { id, sessionId: 'tab', method: 'Runtime.enable' };
  browser.session.send(JSON.stringify(command));
  assert.deepEqual(pipe.next(), command);
  const response = { id, sessionId: 'tab', result: {} };
  pipe.reply(response);
  assert.deepEqual(browser.messages.at(-1), response);
  page.session.send(JSON.stringify(command));
  assert.equal(page.messages.at(-1)?.error?.code, -32001);
  page.session.send(JSON.stringify({ ...command, sessionId: 2 }));
  assert.equal(page.messages.at(-1)?.error?.code, -32001);
  assert.equal(pipe.sent.length, 0);
  pipe.reply({ sessionId: 'browser', method: 'Target.detachedFromTarget', params: { sessionId: 'tab' } });
  browser.session.send(JSON.stringify(command));
  assert.equal(browser.messages.at(-1)?.error?.code, -32001);

  // Chrome closed a page autonomously. A subsequent WebSocket close is idempotent.
  pipe.reply({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } });
  assert.equal(page.closed(), 1);
  page.session.close();
  assert.equal(pipe.sent.length, 0);
  assert.throws(() => {
    page.session.send('{}');
  }, /closed/);
  pipe.reply({ sessionId: 'browser', ...child });
  browser.session.close();
  const detach = pipe.next();
  assert.deepEqual(detach, { id: detach.id, method: 'Target.detachFromTarget', params: { sessionId: 'browser' } });
  // Chrome can notify about detachment before replying to the command.
  pipe.reply({ method: 'Target.detachedFromTarget', params: { sessionId: 'browser' } });
  pipe.reply({ id: detach.id, error: { message: 'Already closed.' } });
  assert.equal(pipe.closed(), 0);
  const fresh = await pipe.connect('fresh');
  assert.deepEqual(fresh.messages, []);
});

void test('finishes every pending call and closes each live session once when Chrome disconnects', async (t) => {
  const pipe = fixture(t);
  const session = await pipe.connect('root');
  pipe.reply({ sessionId: 'root', method: 'Target.attachedToTarget', params: { sessionId: 'child' } });
  const pending = [
    pipe.transport.query('Target.getTargets'),
    pipe.transport.connect(
      () => undefined,
      () => undefined,
    ),
  ].map((work) => assert.rejects(work, /Chrome closed/));
  pipe.input.end();
  await Promise.all(pending);
  assert.equal(session.closed(), 1);
  assert.equal(pipe.closed(), 1);
  await assert.rejects(pipe.transport.query('Browser.getVersion'), /Chrome closed/);
  pipe.transport.close();
  assert.equal(pipe.closed(), 1);
});

void test('handles immediate disconnects, malformed attachments and protocol errors', async (t) => {
  const pipe = fixture(t);
  const connect = () =>
    pipe.transport.connect(
      () => undefined,
      () => undefined,
    );
  const malformed = connect();
  pipe.reply({ id: pipe.next().id, result: {} });
  await assert.rejects(malformed, /did not return a debugging session/);
  const query = pipe.transport.query('Target.getTargets');
  pipe.reply({ id: pipe.next().id });
  await assert.rejects(query, /Invalid Chrome response/);
  const missing = connect();
  pipe.reply({ id: pipe.next().id, error: { message: 'No such target' } });
  await assert.rejects(missing, /No such target/);
  const interrupted = connect();
  const { id } = pipe.next();
  pipe.reply({ id, result: { sessionId: 'about-to-close' } });
  pipe.transport.close();
  await assert.rejects(interrupted, /closed/);
});

void test('detaches a late successful attachment without closing other sessions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pipe = fixture(t);
  const kept = await pipe.connect('kept');
  const late = pipe.transport.connect(
    () => undefined,
    () => undefined,
  );
  const attach = pipe.next();
  const query = pipe.transport.query('Browser.getVersion', 10);
  const version = pipe.next();
  const timedOut = [late, query].map((call) => assert.rejects(call, /too long/));
  t.mock.timers.tick(5001);
  await Promise.all(timedOut);
  pipe.reply({ id: version.id, result: {} });
  pipe.reply({ id: attach.id, result: { sessionId: 'late' } });
  const detach = pipe.next();
  assert.deepEqual(detach, { id: detach.id, method: 'Target.detachFromTarget', params: { sessionId: 'late' } });
  pipe.reply({ id: detach.id, result: {} });
  assert.equal(kept.closed(), 0);
  assert.equal(pipe.closed(), 0);
});

void test('rejects malformed and oversized commands without sending them to Chrome', async (t) => {
  const pipe = fixture(t);
  const { session } = await pipe.connect('browser');
  for (const invalid of ['null', '[]', '{"id":2}', '{"method":"Runtime.enable"}']) {
    assert.throws(() => {
      session.send(invalid);
    }, /Invalid Chrome command/);
  }
  assert.throws(() => {
    session.send(' '.repeat(MAX_CDP_MESSAGE_BYTES + 1));
  }, /too large/);
  // When a pipe stops draining, its queued byte count must limit further writes.
  Object.defineProperty(pipe.output, 'writableLength', { value: MAX_CDP_MESSAGE_BYTES });
  assert.throws(() => {
    session.send('{"id":1,"method":"Runtime.enable"}');
  }, /queue is full/);
  assert.equal(pipe.sent.length, 0);
});

void test('rejects malformed replies and bounds outstanding requests', async (t) => {
  const malformed = fixture(t);
  const query = malformed.transport.query('Browser.getVersion');
  malformed.input.write(Buffer.from('[]\0'));
  await assert.rejects(query, /Invalid Chrome reply/);
  assert.equal(malformed.closed(), 1);

  const pipe = fixture(t);
  const pending = Array.from({ length: 256 }, () => pipe.transport.query('Browser.getVersion'));
  await assert.rejects(pipe.transport.query('Target.getTargets'), /too many pending/);
  pipe.transport.close();
  await Promise.all(pending.map((call) => assert.rejects(call, /closed/)));
});

void test('discards an oversized reply and reconnects to the same Chrome pipe', async (t) => {
  const pipe = fixture(t);
  const old = await pipe.connect('old');
  const discovery = pipe.transport.query('Target.getTargets');
  pipe.next();
  const attaching = pipe.transport.connect(
    () => undefined,
    () => undefined,
  );
  const attach = pipe.next();

  // Use a single repeated chunk so the regression test does not need a large allocation.
  const block = Buffer.alloc(1024 * 1024, 0x20);
  for (let size = 0; size <= MAX_CDP_MESSAGE_BYTES; size += block.length) pipe.input.write(block);
  assert.equal(pipe.closed(), 0);
  assert.equal(old.closed(), 1);
  await assert.rejects(discovery, /reply is too large/);
  const detach = pipe.next();
  assert.deepEqual(detach.params, { sessionId: 'old' });

  // The tail and NUL can share a chunk with valid replies. New and pending reads still complete.
  const resumed = pipe.transport.query('Browser.getVersion');
  const version = pipe.next();
  pipe.input.write(
    Buffer.concat([
      Buffer.from('ignored tail\0'),
      frame({ id: detach.id, result: {} }),
      frame({ id: attach.id, result: { sessionId: 'attaching' } }),
      frame({ id: version.id, result: { product: 'Chrome' } }),
    ]),
  );
  assert.deepEqual(await resumed, { product: 'Chrome' });
  const session = await attaching;
  session.close();
  pipe.reply({ id: pipe.next().id, result: {} });
  const fresh = await pipe.connect('fresh');
  fresh.session.send(JSON.stringify({ id: 42, method: 'Page.getFrameTree' }));
  assert.equal(pipe.next().sessionId, 'fresh');
  pipe.reply({ id: 42, sessionId: 'fresh', result: { frameTree: {} } });
  assert.deepEqual(fresh.messages, [{ id: 42, result: { frameTree: {} } }]);
});
