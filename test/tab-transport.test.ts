import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_CDP_MESSAGE_BYTES, MAX_CDP_REPLY_BYTES } from '../src/main/chrome-transport';
import type { ChromeSession } from '../src/main/chrome-transport';
import { TabTransport } from '../src/main/tab-transport';
import type { PageGuard } from '../src/main/tab-transport';
import { guardPopupRequests, waitForPopupGuard } from '../src/main/popup-guard';
import { eventually } from './eventually';

type Message = Record<string, unknown>;

interface Sent {
  method: string;
  params: Message | undefined;
  sessionId: string | undefined;
}

const page = (targetId: string): Message => ({ targetId, type: 'page', url: 'https://example.org/' + targetId });

function chrome(limits?: { perClient: number; total: number; bytes: number }) {
  const sent: Sent[] = [];
  const replies = new Map<string, (params: Message | undefined) => unknown>();
  const tabs = ['TAB1', 'TAB2'];
  const opened: { url: string; background: boolean }[] = [];
  const shown: string[] = [];
  const openListeners: ((targetId: string, openedByPage?: PageGuard) => void)[] = [];
  const closeListeners: ((targetId: string) => void)[] = [];
  let sessions = 0;
  let emit: (method: string, params: unknown, sessionId: string) => void = () => undefined;
  let detachDebugger: () => void = () => undefined;
  const closeTab = (targetId: string): void => {
    tabs.splice(tabs.indexOf(targetId), 1);
    for (const listener of closeListeners) listener(targetId);
  };
  const openTab = (targetId: string, openedByPage?: PageGuard): void => {
    tabs.unshift(targetId);
    for (const listener of openListeners) listener(targetId, openedByPage);
  };
  const transport = new TabTransport(
    {
      close() {
        detachDebugger();
      },
      send(method, params, sessionId) {
        sent.push({ method, params, sessionId });
        const scripted = replies.get(method);
        if (scripted !== undefined) {
          return new Promise((resolve) => {
            resolve(scripted(params));
          });
        }
        if (method === 'Target.attachToTarget') return Promise.resolve({ sessionId: 'S' + String(++sessions) });
        if (method === 'Target.getTargetInfo') {
          const targetId = params?.targetId;
          return Promise.resolve({ targetInfo: page(typeof targetId === 'string' ? targetId : 'SELF') });
        }
        if (method === 'Target.getTargets') {
          return Promise.resolve({ targetInfos: [page('BROWSERCLAW'), page('TAB2'), 'junk', {}, page('TAB1')] });
        }
        if (method === 'Browser.getVersion') return Promise.resolve({ product: 'Chrome/156.0.0.0' });
        return Promise.resolve({ ran: method });
      },
      onEvent(listener) {
        emit = listener;
      },
      onClose(listener) {
        detachDebugger = listener;
      },
    },
    {
      list: () => [...tabs],
      open(url, background) {
        opened.push({ url, background });
        const targetId = 'NEW' + String(opened.length);
        openTab(targetId);
        return targetId;
      },
      close: closeTab,
      show: (targetId) => shown.push(targetId),
      bounds: () => ({ left: 10, top: 20, width: 800, height: 600 }),
      onOpened: (listener) => openListeners.push(listener),
      onClosed: (listener) => closeListeners.push(listener),
    },
    limits,
  );
  return {
    transport,
    sent,
    replies,
    opened,
    shown,
    openTab,
    closeTab,
    emit: (method: string, params: unknown, sessionId = '') => {
      emit(method, params, sessionId);
    },
    detachDebugger: () => {
      detachDebugger();
    },
    ran: (method: string) => sent.filter((command) => command.method === method),
  };
}

const DOCUMENTS = { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] };
const PAUSING = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

function guard() {
  let notify: (params: Message) => void = () => undefined;
  let installed = false;
  let closed = 0;
  const decisions: { method: string; params: Message }[] = [];
  const link: PageGuard = {
    onRequest(listener) {
      installed = true;
      notify = listener;
    },
    decide(requestId, allowed) {
      decisions.push({
        method: allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        params: allowed ? { requestId } : { requestId, errorReason: 'Aborted' },
      });
    },
    close() {
      closed++;
    },
  };
  return {
    link,
    closed: () => closed,
    installed: () => installed,
    notify: (params: Message) => {
      notify(params);
    },
    pause: (requestId: string, more: Message = {}) => {
      notify({ requestId, frameId: 'POPUP', request: { url: 'https://example.org/' }, ...more });
    },
    answers: () => decisions,
  };
}

interface Client {
  session: ChromeSession;
  messages: Message[];
  ended: () => boolean;
  call(method: string, params?: Message, sessionId?: unknown): Promise<Message>;
  events(method: string): Message[];
}

async function client(transport: TabTransport, targetId?: string): Promise<Client> {
  const messages: Message[] = [];
  let over = false;
  let id = 0;
  const session = await transport.connect(
    (text) => messages.push(JSON.parse(text) as Message),
    () => {
      over = true;
    },
    targetId,
  );
  return {
    session,
    messages,
    ended: () => over,
    async call(method, params, sessionId) {
      const request = ++id;
      session.send(JSON.stringify({ id: request, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
      let reply: Message | undefined;
      await eventually(() => {
        reply = messages.find((message) => message.id === request);
        return reply !== undefined;
      }, `Chrome answers ${method}`);
      assert.ok(reply !== undefined);
      return reply;
    },
    events: (method) => messages.filter((message) => message.method === method),
  };
}

const attached = (agent: Client): string[] =>
  agent.events('Target.attachedToTarget').map((event) => String((event.params as Message).sessionId));

void test('reports the browser version and only the agent tabs, most recently shown first', async () => {
  const { transport, replies } = chrome();
  assert.deepEqual(await transport.query('Browser.getVersion'), { product: 'Chrome/156.0.0.0' });
  assert.deepEqual(await transport.query('Target.getTargets'), { targetInfos: [page('TAB1'), page('TAB2')] });

  replies.set('Browser.getVersion', () => 'not a version');
  await assert.rejects(transport.query('Browser.getVersion'), /did not report its version/);
  replies.set('Target.getTargets', () => undefined);
  assert.deepEqual(await transport.query('Target.getTargets'), { targetInfos: [] });
});

void test('attaches a browser client to every agent tab before answering', async () => {
  const { transport, sent, emit } = chrome();
  const agent = await client(transport);
  const reply = await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });

  assert.deepEqual(reply, { id: 1, result: {} });
  assert.deepEqual(agent.messages.slice(0, 2), [
    {
      method: 'Target.attachedToTarget',
      params: { sessionId: 'S1', targetInfo: { ...page('TAB1'), attached: true }, waitingForDebugger: false },
    },
    {
      method: 'Target.attachedToTarget',
      params: { sessionId: 'S2', targetInfo: { ...page('TAB2'), attached: true }, waitingForDebugger: false },
    },
  ]);

  assert.deepEqual(await agent.call('Page.enable', { now: true }, 'S1'), {
    id: 2,
    result: { ran: 'Page.enable' },
    sessionId: 'S1',
  });
  assert.deepEqual(sent.at(-1), { method: 'Page.enable', params: { now: true }, sessionId: 'S1' });

  emit('Page.loadEventFired', { timestamp: 1 }, 'S1');
  emit('Page.loadEventFired', { timestamp: 2 }, 'STRANGER');
  assert.deepEqual(agent.events('Page.loadEventFired'), [
    { method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'S1' },
  ]);
});

void test('recovers an initial native attach failure before reporting existing tabs ready', async () => {
  const { transport, replies, ran } = chrome();
  const agent = await client(transport);
  let attempts = 0;
  replies.set('Target.attachToTarget', (params) => {
    if (params?.targetId === 'TAB1' && ++attempts === 1) throw new Error('Debugger is starting');
    return { sessionId: 'session-' + String(params?.targetId) };
  });
  const enabled = { autoAttach: true, flatten: true };
  const results = await Promise.all([
    agent.call('Target.setAutoAttach', enabled),
    agent.call('Target.setAutoAttach', enabled),
  ]);
  assert.deepEqual(
    results.map((reply) => reply.result),
    [{}, {}],
  );
  assert.deepEqual(attached(agent).sort(), ['session-TAB1', 'session-TAB2']);
  assert.equal(ran('Target.attachToTarget').length, 3);
  assert.deepEqual(agent.messages.slice(0, 2), agent.events('Target.attachedToTarget'));
});

void test('reports a debugger error when no existing tab can attach', async () => {
  const { transport, replies } = chrome();
  const agent = await client(transport);
  replies.set('Target.attachToTarget', () => {
    throw new Error('Debugger unavailable');
  });
  assert.deepEqual((await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true })).error, {
    code: -32000,
    message: 'Debugger unavailable',
  });
});

void test('keeps initial attachment usable while an existing tab is unavailable', async () => {
  const { transport, replies, ran } = chrome();
  const agent = await client(transport);
  replies.set('Target.attachToTarget', (params) => {
    if (params?.targetId === 'TAB2') throw new Error('Debugger unavailable');
    return { sessionId: 'first' };
  });
  const enabled = { autoAttach: true, flatten: true };
  assert.deepEqual((await agent.call('Target.setAutoAttach', enabled)).result, {});
  assert.equal((await agent.call('Page.enable', {}, 'first')).error, undefined);
  assert.deepEqual(attached(agent), ['first']);
  assert.equal(ran('Target.attachToTarget').length, 3);
  replies.delete('Target.attachToTarget');
  assert.deepEqual((await agent.call('Target.setAutoAttach', enabled)).result, {});
  assert.deepEqual(attached(agent), ['first', 'S1']);
  assert.equal(ran('Target.attachToTarget').length, 4);
});

void test('lets a client use the frames and workers of its tabs until they detach', async () => {
  const { transport, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });

  emit('Target.attachedToTarget', { sessionId: 'FRAME', targetInfo: { type: 'iframe' } }, 'S1');
  assert.deepEqual((await agent.call('Runtime.enable', {}, 'FRAME')).result, { ran: 'Runtime.enable' });

  emit('Target.detachedFromTarget', { sessionId: 'FRAME' }, 'S1');
  assert.deepEqual((await agent.call('Runtime.enable', {}, 'FRAME')).error, {
    code: -32001,
    message: 'Session not found.',
  });
  assert.deepEqual((await agent.call('Runtime.enable', {}, 7)).error, { code: -32001, message: 'Session not found.' });
});

void test('keeps one client out of another client’s sessions', async () => {
  const { transport } = chrome();
  const first = await client(transport);
  const second = await client(transport);
  await first.call('Target.setAutoAttach', { autoAttach: true, flatten: true });

  assert.equal((await second.call('Runtime.evaluate', {}, 'S1')).error !== undefined, true);
  assert.equal((await second.call('Target.detachFromTarget', { sessionId: 'S1' })).error !== undefined, true);
  assert.equal((await second.call('Target.getTargets', {}, 'browserclaw-browser-1')).error !== undefined, true);
});

void test('answers window and browser commands itself on a tab session', async () => {
  const { transport, sent, shown, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const bounds = { left: 10, top: 20, width: 800, height: 600, windowState: 'normal' };

  assert.deepEqual((await agent.call('Browser.getVersion', {}, 'S1')).result, { product: 'Chrome/156.0.0.0' });
  assert.deepEqual(sent.at(-1), { method: 'Browser.getVersion', params: undefined, sessionId: undefined });
  assert.deepEqual((await agent.call('Browser.getWindowForTarget', {}, 'S1')).result, { windowId: 1, bounds });
  assert.deepEqual((await agent.call('Browser.getWindowBounds', {}, 'S1')).result, { bounds });
  assert.deepEqual((await agent.call('Browser.setWindowBounds', {}, 'S1')).result, {});
  assert.deepEqual((await agent.call('Browser.setDownloadBehavior', {}, 'S1')).result, {});
  const downloads = sent.length;
  const elsewhere = { behavior: 'allow', downloadPath: '/somewhere/else' };
  assert.deepEqual((await agent.call('Page.setDownloadBehavior', elsewhere, 'S1')).result, {});
  assert.deepEqual((await agent.call('Page.setDownloadBehavior', elsewhere)).result, {});
  assert.equal(sent.length, downloads);
  assert.deepEqual((await agent.call('Browser.close', {}, 'S1')).error, {
    code: -32601,
    message: "'Browser.close' wasn't found",
  });

  const before = sent.length;
  assert.deepEqual((await agent.call('Page.bringToFront', {}, 'S1')).result, {});
  assert.deepEqual(shown, ['TAB1']);
  assert.equal(sent.length, before);

  emit('Target.attachedToTarget', { sessionId: 'FRAME', targetInfo: { type: 'iframe' } }, 'S1');
  assert.deepEqual((await agent.call('Page.bringToFront', {}, 'FRAME')).result, { ran: 'Page.bringToFront' });
  assert.equal((await agent.call('Page.bringToFront')).error !== undefined, true);
});

void test('limits what a tab session may do to other targets', async () => {
  const { transport, sent } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const refused = { code: -32602, message: 'No target with given id found' };

  assert.deepEqual((await agent.call('Target.setAutoAttach', { autoAttach: true }, 'S1')).result, {
    ran: 'Target.setAutoAttach',
  });
  assert.deepEqual((await agent.call('Target.getTargetInfo', {}, 'S1')).result, { targetInfo: page('SELF') });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'TAB2' }, 'S1')).result, {
    targetInfo: page('TAB2'),
  });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'BROWSERCLAW' }, 'S1')).error, refused);
  assert.deepEqual(
    (await agent.call('Target.attachToTarget', { targetId: 'BROWSERCLAW', flatten: true }, 'S1')).error,
    refused,
  );
  assert.deepEqual((await agent.call('Target.attachToTarget', { targetId: 'TAB2', flatten: true }, 'S1')).result, {
    sessionId: 'S3',
  });
  assert.deepEqual(sent.at(-1), {
    method: 'Target.attachToTarget',
    params: { targetId: 'TAB2', flatten: true },
    sessionId: 'S1',
  });
  assert.deepEqual((await agent.call('Target.exposeDevToolsProtocol', {}, 'S1')).error, {
    code: -32601,
    message: "'Target.exposeDevToolsProtocol' wasn't found",
  });
  assert.deepEqual((await agent.call('Target.getTargets', { filter: [{ type: 'page' }] }, 'S1')).result, {
    targetInfos: [page('TAB1'), page('TAB2')],
  });
  assert.deepEqual(sent.at(-1)?.params, { filter: [{ type: 'page' }] });
});

void test('keeps the cookie jar of the shared profile away from the agent', async () => {
  const { transport, sent, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  emit('Target.attachedToTarget', { sessionId: 'FRAME', targetInfo: { type: 'iframe' } }, 'S1');
  const before = sent.length;

  for (const method of [
    'Network.getAllCookies',
    'Network.getCookies',
    'Network.setCookie',
    'Network.setCookies',
    'Network.deleteCookies',
    'Network.clearBrowserCookies',
    'Storage.getCookies',
    'Storage.setCookies',
    'Storage.clearCookies',
    'Storage.clearDataForOrigin',
    'Storage.clearDataForStorageKey',
  ]) {
    const refused = { code: -32601, message: `'${method}' wasn't found` };
    assert.deepEqual((await agent.call(method, {}, 'S1')).error, refused);
    assert.deepEqual((await agent.call(method, {}, 'FRAME')).error, refused);
    assert.deepEqual((await agent.call(method)).error, refused);
  }
  assert.equal(sent.length, before);
  assert.deepEqual((await agent.call('Network.enable', {}, 'S1')).result, { ran: 'Network.enable' });
});

void test('forwards ordinary editing keys and select-all with canonical native codes and no other OS edit commands', async () => {
  const { transport, sent } = chrome();
  const agent = await client(transport, 'TAB1');
  const physical = { code: 'NumpadEnter', location: 3, autoRepeat: true, isKeypad: true, text: '\r' };
  const native = { windowsVirtualKeyCode: 45, nativeVirtualKeyCode: 45, commands: ['paste'] };
  await agent.call('Input.dispatchKeyEvent', { key: 'Enter', type: 'rawKeyDown', ...physical, ...native });
  assert.deepEqual(sent.at(-1)?.params, {
    key: 'Enter',
    type: 'rawKeyDown',
    modifiers: 0,
    windowsVirtualKeyCode: 13,
    ...physical,
  });
  const codes = { A: 65, ' ': 32, Shift: 16, '/': 191, '?': 191, ')': 48, '!': 49, '(': 57, '\\': 220, '"': 222, é: 0 };
  for (const [key, code] of Object.entries(codes)) {
    await agent.call('Input.dispatchKeyEvent', { key, type: 'keyDown', modifiers: 8 });
    assert.equal(sent.at(-1)?.params?.windowsVirtualKeyCode, code, key);
  }
  await agent.call('Input.dispatchKeyEvent', { key: 'Meta', type: 'keyDown', modifiers: 4 });
  assert.equal(sent.at(-1)?.params?.windowsVirtualKeyCode, 91);
  await agent.call('Input.dispatchKeyEvent', { key: 'a', type: 'keyDown', modifiers: 4, commands: ['paste'] });
  assert.deepEqual(sent.at(-1)?.params?.commands, ['selectAll']);
  for (const refused of [
    { key: 'Insert', modifiers: 8 },
    { key: 'Unidentified' },
    { key: 'Delete', modifiers: 8 },
    { key: 'c', modifiers: 4 },
    { key: 'v', modifiers: 2 },
    { key: 'Meta', modifiers: 2 },
  ]) {
    assert.notEqual((await agent.call('Input.dispatchKeyEvent', refused)).error, undefined);
  }
  assert.notEqual(
    (await agent.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'middle' })).error,
    undefined,
  );
});

const command = (id: number, method: string, more: Message = {}): string => JSON.stringify({ id, method, ...more });
const ids = (agent: Client): unknown[] => agent.messages.map((message) => message.id);

void test('shares the budget for outstanding command data between clients and frees it as commands finish', async () => {
  const { transport, replies } = chrome({ perClient: 8, total: 16, bytes: 1024 });
  const first = await client(transport, 'TAB1');
  const second = await client(transport);
  const finish: (() => void)[] = [];
  replies.set('Page.enable', () => new Promise<void>((resolve) => finish.push(resolve)));
  const large = (id: number): string => command(id, 'Page.enable', { params: { padding: 'a'.repeat(400) } });
  first.session.send(large(3000));
  first.session.send(large(3001));
  assert.throws(() => {
    second.session.send(' '.repeat(64 * 1024 + 256));
  }, /outstanding/);
  second.session.send(large(3002));
  assert.match(String((second.messages.at(-1)?.error as Message).message), /outstanding/);
  finish[0]?.();
  await eventually(() => ids(first).includes(3000), 'the finished command frees its budget');
  second.session.send(large(3003));
  await eventually(() => ids(second).includes(3003), 'the freed budget accepts another large command');
  assert.equal(second.ended(), false);
});

void test('limits small pending commands per client and across clients while allowing bounded progress', async () => {
  const { transport, replies, emit, ran } = chrome({ perClient: 2, total: 3, bytes: 8192 });
  const first = await client(transport, 'TAB1');
  const second = await client(transport, 'TAB2');
  replies.set('Page.enable', () => new Promise<void>(() => undefined));
  for (const id of [10, 11]) first.session.send(command(id, 'Page.enable'));
  assert.match(String(((await first.call('Page.enable')).error as Message).message), /outstanding/);
  second.session.send(command(12, 'Page.enable'));
  assert.match(String(((await second.call('Page.enable')).error as Message).message), /outstanding/);
  assert.equal(ran('Page.enable').length, 3);
  assert.notEqual((await first.call('Runtime.runIfWaitingForDebugger')).result, undefined);
  replies.set('Page.handleJavaScriptDialog', () => new Promise<void>(() => undefined));
  for (const id of [20, 21, 22, 23]) first.session.send(command(id, 'Page.handleJavaScriptDialog'));
  assert.match(String(((await first.call('Page.handleJavaScriptDialog')).error as Message).message), /outstanding/);
  emit('Target.detachedFromTarget', { sessionId: 'S1' });
  assert.notEqual((await second.call('Runtime.enable')).result, undefined);
});

void test('holds nested bytes and IDs until the matching nested reply, rejection or detach', async () => {
  const { transport, emit, replies } = chrome({ perClient: 8, total: 12, bytes: 1024 });
  const agent = await client(transport, 'TAB1');
  const wrap = (sessionId: string, inner: string): Message => ({ sessionId, message: inner });
  const event = (method: string, params: Message): string => JSON.stringify({ method, params });
  const received = 'Target.receivedMessageFromTarget';
  const send = 'Target.sendMessageToTarget';
  emit('Target.attachedToTarget', frameSession('CHILD'), 'S1');
  emit(received, wrap('CHILD', event('Target.attachedToTarget', frameSession('FRAME'))), 'S1');
  const leaf = wrap('FRAME', command(80, 'Page.enable'));
  const outer = wrap('CHILD', command(70, send, { params: leaf }));
  assert.notEqual((await agent.call(send, outer)).result, undefined);
  const duplicate = await agent.call(send, leaf, 'CHILD');
  assert.match(String((duplicate.error as Message).message), /already has/);
  const answer = (id: number, error = false): string =>
    JSON.stringify(error ? { id, error: { code: -32000 } } : { id, result: {} });
  emit(received, wrap('CHILD', answer(70)), 'S1');
  emit(received, wrap('CHILD', answer(80)), 'S1');
  const padded = { padding: 'x'.repeat(900) };
  assert.match(String(((await agent.call('Page.enable', padded)).error as Message).message), /outstanding/);
  emit(received, wrap('CHILD', event(received, wrap('FRAME', answer(80)))), 'S1');
  assert.notEqual((await agent.call('Page.enable', padded)).result, undefined);
  assert.notEqual((await agent.call(send, outer)).result, undefined);
  emit(received, wrap('CHILD', answer(70, true)), 'S1');
  assert.notEqual((await agent.call(send, outer)).result, undefined);
  emit('Target.detachedFromTarget', { sessionId: 'CHILD' }, 'S1');
  assert.notEqual((await agent.call('Page.enable', padded)).result, undefined);
  emit('Target.attachedToTarget', frameSession('OTHER'), 'S1');
  replies.set(send, () => {
    throw new Error('Chrome refused the envelope.');
  });
  assert.notEqual((await agent.call(send, wrap('OTHER', command(70, 'Page.enable')))).error, undefined);
  replies.delete(send);
  assert.notEqual((await agent.call(send, wrap('OTHER', command(70, 'Page.enable')))).result, undefined);
});

void test('a duplicate direct request cannot answer or replace a pending command', async () => {
  const { transport, replies, ran } = chrome();
  const first = await client(transport, 'TAB1');
  const other = await client(transport, 'TAB2');
  replies.set('Page.enable', () => new Promise<void>(() => undefined));
  first.session.send(command(10, 'Page.enable'));
  other.session.send(command(10, 'Page.enable'));
  first.session.send(command(10, 'Page.enable'));
  assert.equal(first.ended(), true);
  assert.deepEqual(first.messages, []);
  assert.equal(other.ended(), false);
  assert.equal(ran('Page.enable').length, 2);
});

void test('delivers results larger than a command may be and ends only what exceeds the reply budget', async () => {
  const { transport, replies, emit } = chrome();
  const agent = await client(transport, 'TAB1');
  const other = await client(transport, 'TAB2');
  const screenshot = 'a'.repeat(MAX_CDP_MESSAGE_BYTES + 1024);
  replies.set('Page.captureScreenshot', () => ({ data: screenshot }));
  assert.equal(((await agent.call('Page.captureScreenshot')).result as Message).data, screenshot);
  emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: screenshot }] }, 'S1');
  assert.equal(agent.events('Runtime.consoleAPICalled').length, 1);
  replies.set('Page.captureScreenshot', () => ({ data: 'a'.repeat(MAX_CDP_REPLY_BYTES) }));
  assert.deepEqual((await agent.call('Page.captureScreenshot')).error, {
    code: -32000,
    message: 'The reply is too large.',
  });
  assert.equal(agent.ended(), false);
  emit('Page.loadEventFired', { notice: 'a'.repeat(MAX_CDP_REPLY_BYTES) }, 'S1');
  assert.deepEqual([agent.ended(), other.ended()], [true, false]);
  emit('Target.attachedToTarget', frameSession('CHILD'), 'S2');
  emit('Target.receivedMessageFromTarget', { sessionId: 'CHILD', message: '{' }, 'S2');
  assert.equal(other.ended(), true);
});

void test('an oversized event detaches its tab and leaves other tabs connected', async () => {
  const { transport, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  emit('Runtime.consoleAPICalled', { message: 'x'.repeat(MAX_CDP_REPLY_BYTES) }, 'S1');
  assert.equal(agent.ended(), false);
  assert.deepEqual(agent.events('Target.detachedFromTarget')[0]?.params, { sessionId: 'S1', targetId: 'TAB1' });
  assert.equal((await agent.call('Runtime.enable', {}, 'S2')).error, undefined);
});

void test('answers the commands Chrome abandons when a session closes', async () => {
  const { transport, replies, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  emit('Target.attachedToTarget', frameSession('FRAME'), 'S1');
  const before = agent.messages.length;
  let answerLate!: (reply: Message) => void;
  replies.set(
    'Runtime.evaluate',
    () =>
      new Promise<Message>((resolve) => {
        answerLate = resolve;
      }),
  );
  for (const id of [1000, 1001]) agent.session.send(command(id, 'Runtime.evaluate', { sessionId: 'FRAME' }));
  emit('Target.detachedFromTarget', { sessionId: 'FRAME' }, 'S1');
  assert.deepEqual(
    agent.messages.slice(before, before + 2),
    [1000, 1001].map((id) => ({
      id,
      error: { code: -32000, message: 'The session closed before the command finished.' },
      sessionId: 'FRAME',
    })),
  );
  const answered = agent.messages.length;
  answerLate({ result: 'late' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(agent.messages.length, answered);
});

void test('screens commands and events on both flattened and nested sessions', async () => {
  const { transport, sent, emit } = chrome();
  const agent = await client(transport, 'TAB1');
  const child = (sessionId: string) => ({ sessionId, targetInfo: { type: 'iframe', url: 'https://example.org/' } });
  emit('Target.attachedToTarget', child('CHILD'), 'S1');
  const nestedEvent = (method: string, params: Message) => ({
    sessionId: 'CHILD',
    message: JSON.stringify({ method, params }),
  });
  emit('Target.receivedMessageFromTarget', nestedEvent('Target.attachedToTarget', child('FRAME')), 'S1');
  const wrap = (sessionId: string, method: string, params: Message = {}) => ({
    sessionId,
    message: JSON.stringify({ id: 7, method, params }),
  });
  for (const method of [
    'Network.getAllCookies',
    'DOM.setFileInputFiles',
    'IO.read',
    'Network.loadNetworkResource',
    'Fetch.fulfillRequest',
    'Network.setExtraHTTPHeaders',
    'Debugger.enable',
    'Target.createTarget',
    'Tracing.start',
  ]) {
    const refused = { code: -32601, message: `'${method}' wasn't found` };
    assert.deepEqual(
      (await agent.call(method, {}, 'CHILD')).error,
      method === 'Target.createTarget' ? undefined : refused,
    );
    assert.deepEqual((await agent.call('Target.sendMessageToTarget', wrap('CHILD', method))).error, refused);
    assert.deepEqual(
      (
        await agent.call(
          'Target.sendMessageToTarget',
          wrap('CHILD', 'Target.sendMessageToTarget', wrap('FRAME', method)),
        )
      ).error,
      refused,
    );
  }
  for (const message of [undefined, '[]', 'not json', '{}']) {
    assert.equal(
      ((await agent.call('Target.sendMessageToTarget', { sessionId: 'CHILD', message })).error as Message).code,
      -32602,
    );
  }
  const twice = '{"id":7,"method":"BAD","method":"Page.enable"}';
  await agent.call('Target.sendMessageToTarget', { sessionId: 'CHILD', message: twice });
  assert.deepEqual(sent.at(-1)?.params, wrap('CHILD', 'Page.enable'));
  emit('Target.receivedMessageFromTarget', { sessionId: 'CHILD', message: '{"id":7,"result":{}}' }, 'S1');
  assert.deepEqual(
    (
      await agent.call(
        'Target.sendMessageToTarget',
        wrap('CHILD', 'Target.sendMessageToTarget', wrap('FRAME', 'Runtime.evaluate')),
      )
    ).result,
    { ran: 'Target.sendMessageToTarget' },
  );
  const unknown = { code: -32001, message: 'Session not found.' };
  assert.deepEqual(
    (await agent.call('Target.sendMessageToTarget', wrap('STRANGER', 'Runtime.evaluate'))).error,
    unknown,
  );
  assert.deepEqual(
    (
      await agent.call('Target.sendMessageToTarget', {
        sessionId: 'CHILD',
        message: '{"id":3,"method":"Page.enable","sessionId":"OTHER"}',
      })
    ).error,
    unknown,
  );
  assert.deepEqual((await agent.call('Target.detachFromTarget', { sessionId: 'FRAME' })).error, unknown);
  assert.deepEqual((await agent.call('Target.detachFromTarget', { sessionId: 'CHILD' })).result, {
    ran: 'Target.detachFromTarget',
  });
  emit('Target.detachedFromTarget', { sessionId: 'FRAME' }, 'S1');
  emit('Target.receivedMessageFromTarget', { sessionId: 'STRANGER', message: '{}' }, 'S1');
  emit('Target.receivedMessageFromTarget', { sessionId: 'CHILD', message: '{"id":4,"result":{}}' }, 'S1');
  assert.deepEqual(agent.events('Target.receivedMessageFromTarget').at(-1)?.params, {
    sessionId: 'CHILD',
    message: '{"id":4,"result":{}}',
  });
  for (const targetInfo of [
    null,
    { type: 'service_worker' },
    { type: 'page', targetId: 'UNKNOWN' },
    { type: 'iframe', url: 'chrome-extension://test/page' },
  ]) {
    emit('Target.attachedToTarget', { sessionId: 'BLOCKED', targetInfo }, 'S1');
    assert.deepEqual((await agent.call('Runtime.enable', {}, 'BLOCKED')).error, unknown);
  }
  for (const info of [
    { type: 'page', targetId: 'TAB2', url: 'about:blank' },
    { type: 'worker', url: 'blob:https://example.org/id' },
    { type: 'iframe', url: '' },
  ]) {
    emit('Target.attachedToTarget', { sessionId: 'OK', targetInfo: info }, 'S1');
    assert.deepEqual((await agent.call('Runtime.enable', {}, 'OK')).result, { ran: 'Runtime.enable' });
  }
});

void test('permits web navigation and document decisions without accepting native resources or request overrides', async () => {
  const { transport, sent, opened } = chrome();
  const agent = await client(transport, 'TAB1');
  for (const url of [
    'file:///local.txt',
    'chrome-extension://test/options.html',
    'browserclaw://app/index.html',
    'devtools://tools',
  ]) {
    assert.notEqual((await agent.call('Target.createTarget', { url })).error, undefined);
    assert.notEqual((await agent.call('Page.navigate', { url })).error, undefined);
  }
  assert.deepEqual(opened, []);
  assert.notEqual((await agent.call('Page.navigate', {})).error, undefined);
  assert.deepEqual((await agent.call('Page.navigate', { url: 'https://example.org/' })).result, {
    ran: 'Page.navigate',
  });
  await agent.call('Fetch.enable', DOCUMENTS);
  assert.deepEqual(sent.at(-1)?.params, DOCUMENTS);
  await agent.call('Fetch.continueRequest', {
    requestId: 'one',
    url: 'file:///local.txt',
    headers: [{ name: 'Cookie', value: 'private' }],
  });
  assert.deepEqual(sent.at(-1)?.params, { requestId: 'one' });
  await agent.call('Page.createIsolatedWorld', { frameId: 'F', grantUniveralAccess: true });
  assert.deepEqual(sent.at(-1)?.params, { frameId: 'F', grantUniveralAccess: false });
});

void test('lets BrowserClaw keep tab requests visible to its navigation checks', async () => {
  const { transport, ran } = chrome();
  const tab = await client(transport, 'TAB1');
  const browser = await client(transport);
  const method = 'Network.setBypassServiceWorker';
  assert.deepEqual((await tab.call(method, { bypass: true })).result, { ran: method });
  for (const params of [{}, { bypass: false }, { bypass: 'true' }, { bypass: true, extra: true }]) {
    assert.notEqual((await tab.call(method, params)).error, undefined);
  }
  assert.notEqual((await browser.call(method, { bypass: true })).error, undefined);
  assert.deepEqual(ran(method), [{ method, params: { bypass: true }, sessionId: 'S1' }]);
});

void test('accepts BrowserClaw request checks on a tab while keeping popup decisions document-only', async () => {
  const { transport, sent, emit } = chrome();
  const tab = await client(transport, 'TAB1');
  const requests = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] };
  assert.deepEqual((await tab.call('Fetch.enable', requests)).result, { ran: 'Fetch.enable' });
  assert.deepEqual(sent.at(-1)?.params, requests);
  emit(
    'Fetch.requestPaused',
    {
      requestId: 'asset',
      resourceType: 'Image',
      request: { url: 'https://example.org/image', headers: { Cookie: 'private' } },
    },
    'S1',
  );
  assert.deepEqual(tab.events('Fetch.requestPaused')[0]?.params, {
    requestId: 'asset',
    resourceType: 'Image',
    request: { url: 'https://example.org/image', headers: {} },
  });
  for (const params of [
    { ...requests, handleAuthRequests: true },
    { patterns: [{ urlPattern: '*', requestStage: 'Response' }] },
    { patterns: [{ urlPattern: 'https://example.org/*', requestStage: 'Request' }] },
  ]) {
    assert.notEqual((await tab.call('Fetch.enable', params)).error, undefined);
  }
  const browser = await client(transport);
  assert.notEqual((await browser.call('Fetch.enable', requests)).error, undefined);
});

void test('removes credential-bearing network metadata before delivering debugger events', async () => {
  const { transport, emit } = chrome();
  const agent = await client(transport, 'TAB1');
  emit('Target.attachedToTarget', { sessionId: 'CHILD', targetInfo: { type: 'iframe' } }, 'S1');
  const fields = {
    associatedCookies: [{ value: 'private' }],
    blockedCookies: [],
    cookiePartitionKey: 'private',
    postData: 'private',
    postDataEntries: [{ bytes: 'private' }],
    requestHeadersText: 'private',
    response: { headers: { AUTHORIZATION: 'private', 'content-type': 'text/plain', Cookie: 'private' } },
    responseHeaders: [{ name: 'Set-Cookie', value: 'private' }, { name: 'Location', value: '/next' }, null, {}],
    headers: undefined,
  };
  const visible = {
    associatedCookies: [],
    blockedCookies: [],
    response: { headers: { 'content-type': 'text/plain' } },
    responseHeaders: [{ name: 'Location', value: '/next' }],
    headers: {},
  };
  emit('Network.requestWillBeSentExtraInfo', fields, 'S1');
  assert.deepEqual(agent.events('Network.requestWillBeSentExtraInfo')[0]?.params, visible);
  const inner = { method: 'Network.responseReceivedExtraInfo', params: { ...fields, headers: 23 } };
  emit('Target.receivedMessageFromTarget', { sessionId: 'CHILD', message: JSON.stringify(inner) }, 'S1');
  const nested = agent.events('Target.receivedMessageFromTarget').at(-1)?.params as Message;
  assert.deepEqual(JSON.parse(String(nested.message)), { method: inner.method, params: visible });
  const before = agent.messages.length;
  emit('Network.unknownPrivateEvent', fields, 'S1');
  emit(
    'Target.receivedMessageFromTarget',
    { sessionId: 'CHILD', message: JSON.stringify({ method: 'Fetch.authRequired', params: fields }) },
    'S1',
  );
  assert.equal(agent.messages.length, before);
});

void test('holds actual popup navigations and each redirect until the client decides', async () => {
  const request = { id: 1, webContentsId: 42, resourceType: 'mainFrame', method: 'GET', url: 'https://example.org/' };
  assert.equal(await waitForPopupGuard(request), true);
  const gate = guardPopupRequests(42, 'POPUP');
  assert.equal(await waitForPopupGuard(request), false);
  assert.equal(await waitForPopupGuard({ id: 7, resourceType: 'mainFrame', url: 'about:blank', method: 'GET' }), false);
  assert.equal(
    await waitForPopupGuard({
      id: 7,
      webContents: { id: 99 },
      resourceType: 'mainFrame',
      url: 'about:blank',
      method: 'GET',
    }),
    true,
  );
  const events: Message[] = [];
  gate.onRequest((event) => events.push(event));
  assert.equal(await waitForPopupGuard({ ...request, resourceType: 'subFrame' }), false);
  const initial = waitForPopupGuard(request);
  assert.deepEqual(events[0], {
    requestId: '1',
    frameId: 'POPUP',
    resourceType: 'Document',
    request: { url: request.url, method: 'GET', headers: {} },
  });
  gate.decide('bad', true);
  gate.decide('1', true);
  assert.equal(await initial, true);
  const embedded = waitForPopupGuard({ ...request, id: 2, resourceType: 'subFrame' });
  gate.decide('2', true);
  assert.equal(await embedded, true);
  const redirected = waitForPopupGuard({ ...request, url: 'https://elsewhere.example/' });
  assert.equal(events[2]?.redirectedRequestId, '1');
  gate.decide('3', false);
  assert.equal(await redirected, false);
  const waiting = waitForPopupGuard({ ...request, id: 9 });
  assert.equal(events[3]?.redirectedRequestId, undefined);
  gate.close();
  assert.equal(await waiting, false);
  assert.equal(await waitForPopupGuard({ ...request, webContentsId: 99 }), true);
  assert.equal(await waitForPopupGuard({ id: 77, resourceType: 'mainFrame', url: 'about:blank', method: 'GET' }), true);
});

void test('bounds pending document approvals and retains redirect history across interleaved frames', async () => {
  const guard = guardPopupRequests(105, 'POPUP');
  const request = { webContentsId: 105, resourceType: 'mainFrame', method: 'GET', url: 'https://example.org/' };
  const events: Message[] = [];
  guard.onRequest((event) => events.push(event));
  const held = Array.from({ length: 128 }, (_, id) => waitForPopupGuard({ ...request, id }));
  assert.equal(await waitForPopupGuard({ ...request, id: 128 }), false);
  for (const { requestId } of events) guard.decide(String(requestId), true);
  assert.equal(
    (await Promise.all(held)).every((decision) => decision),
    true,
  );
  const next = waitForPopupGuard({ ...request, id: 129 });
  guard.decide('129', true);
  assert.equal(await next, true);
  guard.close();
});

void test('describes the browser and its tabs to a browser session', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  const browser = {
    targetId: 'browserclaw',
    type: 'browser',
    title: '',
    url: '',
    attached: true,
    canAccessOpener: false,
  };

  assert.deepEqual((await agent.call('Target.getTargetInfo')).result, { targetInfo: browser });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'browserclaw' })).result, {
    targetInfo: browser,
  });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'TAB1' })).result, {
    targetInfo: page('TAB1'),
  });
  assert.equal((await agent.call('Target.getTargetInfo', { targetId: 'BROWSERCLAW' })).error !== undefined, true);
  assert.deepEqual((await agent.call('Target.getBrowserContexts')).result, { browserContextIds: [] });
  assert.deepEqual((await agent.call('SystemInfo.getInfo')).result, {
    gpu: { devices: [], driverBugWorkarounds: [], videoDecoding: [], videoEncoding: [], imageDecoding: [] },
    modelName: '',
    modelVersion: '',
    commandLine: '',
  });
  assert.deepEqual((await agent.call('Tracing.start')).error, {
    code: -32601,
    message: "'Tracing.start' wasn't found",
  });
});

void test('opens, shows and closes tabs for a browser session', async () => {
  const { transport, opened, shown } = chrome();
  const agent = await client(transport);
  const watcher = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  await watcher.call('Target.setDiscoverTargets', { discover: true });
  assert.deepEqual(
    watcher.events('Target.targetCreated').map((event) => event.params),
    [{ targetInfo: page('TAB1') }, { targetInfo: page('TAB2') }],
  );

  const created = await agent.call('Target.createTarget', { url: 'https://example.org/new', background: true });
  assert.deepEqual(created.result, { targetId: 'NEW1' });
  assert.deepEqual(opened, [{ url: 'https://example.org/new', background: true }]);
  const heard = agent.messages.findIndex((message) => (message.params as Message | undefined)?.sessionId === 'S3');
  assert.ok(heard >= 0 && heard < agent.messages.indexOf(created), 'The client must hear about the tab first.');
  assert.deepEqual(watcher.events('Target.targetCreated').at(-1)?.params, { targetInfo: page('NEW1') });

  await agent.call('Target.createTarget', { url: '' });
  assert.deepEqual(opened.at(-1), { url: 'about:blank', background: false });

  assert.deepEqual((await agent.call('Target.activateTarget', { targetId: 'TAB2' })).result, {});
  assert.deepEqual(shown, ['TAB2']);
  assert.equal((await agent.call('Target.activateTarget', { targetId: 'BROWSERCLAW' })).error !== undefined, true);

  assert.deepEqual((await agent.call('Target.closeTarget', { targetId: 'TAB2' })).result, { success: true });
  assert.deepEqual(watcher.events('Target.targetDestroyed').at(-1)?.params, { targetId: 'TAB2' });
  assert.equal((await agent.call('Target.closeTarget', { targetId: 'TAB2' })).error !== undefined, true);

  const told = watcher.events('Target.targetCreated').length;
  await watcher.call('Target.setDiscoverTargets', { discover: false });
  await agent.call('Target.createTarget', {});
  assert.equal(watcher.events('Target.targetCreated').length, told);
});

void test('attaches to tabs a person opens and reports tabs that close', async () => {
  const { transport, openTab, closeTab, emit, replies } = chrome();
  const agent = await client(transport);
  const watcher = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  await watcher.call('Target.setDiscoverTargets', { discover: true });

  openTab('TAB3');
  await eventually(() => attached(agent).length === 3, 'the client hears about the new tab');
  assert.deepEqual(agent.events('Target.attachedToTarget').at(-1)?.params, {
    sessionId: 'S3',
    targetInfo: { ...page('TAB3'), attached: true },
    waitingForDebugger: false,
  });

  closeTab('TAB3');
  emit('Target.detachedFromTarget', { sessionId: 'S3', targetId: 'TAB3' });
  emit('Target.detachedFromTarget', { sessionId: 'S3', targetId: 'TAB3' });
  emit('Target.detachedFromTarget', { targetId: 'TAB3' });
  emit('Target.detachedFromTarget', 'not an object');
  emit('Target.targetInfoChanged', {});
  assert.deepEqual(
    agent.events('Target.detachedFromTarget').map((event) => event.params),
    [{ sessionId: 'S3', targetId: 'TAB3' }],
  );
  assert.equal((await agent.call('Runtime.enable', {}, 'S3')).error !== undefined, true);

  replies.set('Target.getTargetInfo', () => ({}));
  openTab('TAB4');
  await eventually(() => transport.query('Target.getTargets').then(() => true), 'the tab is announced');
  assert.equal(watcher.events('Target.targetCreated').length, 3);
  assert.equal(attached(agent).length, 3);
});

void test('stops attaching new tabs once a browser session asks it to', async () => {
  const { transport, ran, openTab } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const explicit = await agent.call('Target.attachToTarget', { targetId: 'TAB1', flatten: true });
  assert.deepEqual(explicit.result, { sessionId: 'S3' });
  assert.deepEqual(attached(agent), ['S1', 'S2', 'S3']);
  assert.equal(
    (await agent.call('Target.attachToTarget', { targetId: 'TAB1' })).error !== undefined,
    true,
    'Sessions that tunnel through their parent are not supported.',
  );

  await agent.call('Target.setAutoAttach', { autoAttach: false });
  assert.deepEqual(
    agent.events('Target.detachedFromTarget').map((event) => event.params),
    [
      { sessionId: 'S1', targetId: 'TAB1' },
      { sessionId: 'S2', targetId: 'TAB2' },
    ],
  );
  assert.deepEqual(
    ran('Target.detachFromTarget').map((command) => command.params),
    [{ sessionId: 'S1' }, { sessionId: 'S2' }],
  );
  assert.deepEqual((await agent.call('Runtime.enable', {}, 'S3')).result, { ran: 'Runtime.enable' });

  openTab('TAB3');
  await agent.call('Target.getBrowserContexts');
  assert.equal(attached(agent).length, 3);
});

void test('detaches a tab session when its client asks', async () => {
  const { transport, ran, emit } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });

  assert.deepEqual((await agent.call('Target.detachFromTarget', { sessionId: 'S2' })).result, {});
  assert.deepEqual(ran('Target.detachFromTarget').at(-1)?.params, { sessionId: 'S2' });
  emit('Target.detachedFromTarget', { sessionId: 'S2', targetId: 'TAB2' });
  assert.deepEqual(agent.events('Target.detachedFromTarget').at(-1)?.params, { sessionId: 'S2', targetId: 'TAB2' });
  assert.deepEqual((await agent.call('Target.detachFromTarget', { sessionId: 'S2' })).error, {
    code: -32602,
    message: 'No session with given id',
  });
  assert.equal((await agent.call('Target.detachFromTarget', {})).error !== undefined, true);
});

void test('gives a client further browser sessions of its own', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  const nested = await agent.call('Target.attachToBrowserTarget');
  const sessionId = String((nested.result as Message).sessionId);
  assert.match(sessionId, /^browserclaw-browser-\d+$/);
  assert.deepEqual((agent.events('Target.attachedToTarget')[0]?.params as Message).sessionId, sessionId);

  const tab = await agent.call('Target.attachToTarget', { targetId: 'TAB1', flatten: true }, sessionId);
  assert.deepEqual(tab, { id: 2, result: { sessionId: 'S1' }, sessionId });
  assert.deepEqual(agent.messages.at(-2), {
    method: 'Target.attachedToTarget',
    params: { sessionId: 'S1', targetInfo: { ...page('TAB1'), attached: true }, waitingForDebugger: false },
    sessionId,
  });

  assert.deepEqual((await agent.call('Target.detachFromTarget', { sessionId })).result, {});
  assert.deepEqual(
    agent.events('Target.detachedFromTarget').map((event) => event.params),
    [{ sessionId: 'S1', targetId: 'TAB1' }, { sessionId }],
  );
  assert.equal((await agent.call('Target.getTargets', {}, sessionId)).error !== undefined, true);
  assert.equal((await agent.call('Runtime.enable', {}, 'S1')).error !== undefined, true);
  assert.equal(
    (await agent.call('Target.detachFromTarget', { sessionId: 'browserclaw-browser-1' })).error !== undefined,
    true,
  );
});

void test('bounds virtual browser sessions and releases a detached browser subtree', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  let parent: string | undefined;
  let first = '';
  for (let n = 1; n < 8; n++) {
    const reply = await agent.call('Target.attachToBrowserTarget', {}, parent);
    parent = String((reply.result as Message).sessionId);
    if (n === 1) first = parent;
  }
  assert.notEqual((await agent.call('Target.attachToBrowserTarget')).error, undefined);
  const tab = (await agent.call('Target.attachToTarget', { targetId: 'TAB1', flatten: true }, parent))
    .result as Message;
  await agent.call('Target.detachFromTarget', { sessionId: first });
  assert.notEqual((await agent.call('Target.getTargets', {}, parent)).error, undefined);
  assert.notEqual((await agent.call('Runtime.enable', {}, tab.sessionId)).error, undefined);
  assert.notEqual((await agent.call('Target.attachToBrowserTarget')).result, undefined);
});

const frameSession = (sessionId: string): Message => ({
  sessionId,
  targetInfo: { type: 'iframe', url: 'https://example.org/' },
});
const tabAttach = { targetId: 'TAB2', flatten: true };

void test('reserves native capacity before concurrent tab attaches and frees all descendants on a frame detach', async () => {
  const { transport, replies, emit, ran } = chrome();
  const agent = await client(transport, 'TAB1');
  emit('Target.attachedToTarget', frameSession('frame'), 'S1');
  for (let i = 0; i < 125; i++) emit('Target.attachedToTarget', frameSession('worker' + String(i)), 'frame');
  let finish!: (reply: Message) => void;
  replies.set(
    'Target.attachToTarget',
    () =>
      new Promise<Message>((resolve) => {
        finish = resolve;
      }),
  );
  const attaching = agent.call('Target.attachToTarget', tabAttach);
  const over = await agent.call('Target.attachToTarget', tabAttach);
  assert.deepEqual(over.error, { code: -32000, message: 'Too many debugger sessions.' });
  assert.equal(ran('Target.attachToTarget').length, 2);
  emit('Target.attachedToTarget', frameSession('requested'), 'S1');
  finish({ sessionId: 'requested' });
  assert.deepEqual((await attaching).result, { sessionId: 'requested' });
  emit('Target.detachedFromTarget', { sessionId: 'frame' }, 'S1');
  assert.notEqual((await agent.call('Runtime.enable', {}, 'worker0')).error, undefined);
  replies.delete('Target.attachToTarget');
  assert.notEqual((await agent.call('Target.attachToTarget', tabAttach)).result, undefined);
  assert.notEqual((await agent.call('Runtime.enable', {}, 'requested')).result, undefined);
});

void test('recovers native attach reservations when a parent detaches without a Chromium reply', async () => {
  const { transport, emit, replies } = chrome();
  const first = await client(transport, 'TAB1');
  await client(transport, 'TAB2');
  for (let i = 0; i < 126; i++) emit('Target.attachedToTarget', frameSession('a' + String(i)), 'S1');
  for (let i = 0; i < 127; i++) emit('Target.attachedToTarget', frameSession('b' + String(i)), 'S2');
  replies.set('Target.attachToTarget', () => new Promise(() => undefined));
  const pending = first.call('Target.attachToTarget', tabAttach, 'a0');
  assert.deepEqual((await first.call('Target.attachToTarget', tabAttach)).error, {
    code: -32000,
    message: 'Too many debugger sessions.',
  });
  emit('Target.detachedFromTarget', { sessionId: 'a0' }, 'S1');
  assert.notEqual((await pending).error, undefined);
  replies.delete('Target.attachToTarget');
  assert.notEqual((await first.call('Target.attachToTarget', tabAttach)).result, undefined);
  assert.notEqual((await first.call('Target.attachToTarget', tabAttach)).result, undefined);
});

void test('retries automatic attachment after capacity returns and retains successful associations', async () => {
  const { transport, emit, ran } = chrome();
  const agent = await client(transport);
  await agent.call('Target.attachToTarget', { targetId: 'TAB1', flatten: true });
  for (let i = 0; i < 127; i++) emit('Target.attachedToTarget', frameSession('f' + String(i)), 'S1');
  const enabled = { autoAttach: true, flatten: true };
  assert.deepEqual((await agent.call('Target.setAutoAttach', enabled)).error, {
    code: -32000,
    message: 'Too many debugger sessions.',
  });
  assert.equal(ran('Target.attachToTarget').length, 1);
  for (let i = 0; i < 2; i++) emit('Target.detachedFromTarget', { sessionId: 'f' + String(i) }, 'S1');
  await agent.call('Target.setAutoAttach', enabled);
  assert.equal(ran('Target.attachToTarget').length, 3);
  await agent.call('Target.setAutoAttach', enabled);
  assert.equal(ran('Target.attachToTarget').length, 3);
});

void test('a retired automatic attach cannot erase the replacement for the same tab', async () => {
  const { transport, replies, ran } = chrome();
  const agent = await client(transport);
  const enabled = { autoAttach: true, flatten: true };
  const previous: ((response: Message) => void)[] = [];
  replies.set('Target.attachToTarget', () => new Promise<Message>((resolve) => previous.push(resolve)));
  const pending = agent.call('Target.setAutoAttach', enabled);
  assert.equal(previous.length, 2);
  await agent.call('Target.setAutoAttach', { autoAttach: false });
  replies.delete('Target.attachToTarget');
  await agent.call('Target.setAutoAttach', enabled);
  for (const [index, finish] of previous.entries()) finish({ sessionId: 'retired' + String(index) });
  await pending;
  await agent.call('Target.setAutoAttach', enabled);
  assert.deepEqual(attached(agent), ['S1', 'S2']);
  assert.equal(ran('Target.attachToTarget').length, 4);
  assert.equal(ran('Target.detachFromTarget').length, 2);
});

void test('holds shared debugger capacity until disconnected sessions finish detaching', async () => {
  const { transport, emit, replies, ran } = chrome();
  const first = await client(transport, 'TAB1');
  const second = await client(transport, 'TAB2');
  const waiting = await client(transport);
  for (let i = 0; i < 127; i++) {
    emit('Target.attachedToTarget', frameSession('a' + String(i)), 'S1');
    emit('Target.attachedToTarget', frameSession('b' + String(i)), 'S2');
  }
  const denied = { code: -32000, message: 'Too many debugger sessions.' };
  assert.deepEqual((await waiting.call('Target.attachToTarget', tabAttach)).error, denied);
  let finish!: () => void;
  replies.set(
    'Target.detachFromTarget',
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  first.session.close();
  assert.deepEqual((await waiting.call('Target.attachToTarget', tabAttach)).error, denied);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.notEqual((await waiting.call('Target.attachToTarget', tabAttach)).result, undefined);
  emit('Target.attachedToTarget', frameSession('over'), 'S2');
  assert.equal(second.ended(), false);
  assert.equal(waiting.ended(), false);
  assert.deepEqual(ran('Target.detachFromTarget').at(-1), {
    method: 'Target.detachFromTarget',
    params: { sessionId: 'over' },
    sessionId: 'S2',
  });
  assert.equal(
    second.events('Target.attachedToTarget').some((event) => (event.params as Message).sessionId === 'over'),
    false,
  );
  assert.deepEqual((await second.call('Runtime.enable', {}, 'over')).error, {
    code: -32001,
    message: 'Session not found.',
  });
  finish();
});

void test('retries a failed cleanup and allows a normal reconnect after Chromium releases the session', async () => {
  const { transport, replies } = chrome();
  const agent = await client(transport, 'TAB1');
  let attempts = 0;
  replies.set('Target.detachFromTarget', () => {
    if (++attempts === 1) throw new Error('Debugger temporarily busy');
    return {};
  });
  agent.session.close();
  await eventually(() => attempts === 2, 'Chromium receives the retry');
  const again = await client(transport, 'TAB2');
  assert.deepEqual((await again.call('Runtime.enable')).result, { ran: 'Runtime.enable' });
});

void test('retires an unrecoverable debugger so reopening can start with a fresh budget', async () => {
  const { transport, replies } = chrome();
  const closing = await client(transport, 'TAB1');
  const watcher = await client(transport);
  replies.set('Target.detachFromTarget', () => {
    throw new Error('Debugger unavailable');
  });
  closing.session.close();
  await eventually(watcher.ended, 'existing connections are closed');
  await assert.rejects(client(transport), /Reopen the agent window/);
  const reopened = await client(chrome().transport, 'TAB1');
  assert.deepEqual((await reopened.call('Runtime.enable')).result, { ran: 'Runtime.enable' });
});

void test('cleans up a child when its parent detaches while Chromium is attaching', async () => {
  const { transport, replies, emit, ran } = chrome();
  const agent = await client(transport, 'TAB1');
  emit('Target.attachedToTarget', frameSession('frame'), 'S1');
  let finish!: (reply: Message) => void;
  replies.set(
    'Target.attachToTarget',
    () =>
      new Promise<Message>((resolve) => {
        finish = resolve;
      }),
  );
  const request = agent.call('Target.attachToTarget', tabAttach, 'frame');
  emit('Target.detachedFromTarget', { sessionId: 'frame' }, 'S1');
  finish({ sessionId: 'late' });
  assert.notEqual((await request).error, undefined);
  assert.deepEqual(ran('Target.detachFromTarget').at(-1), {
    method: 'Target.detachFromTarget',
    params: { sessionId: 'late' },
    sessionId: 'frame',
  });
});

void test('serves a single tab to a page client', async () => {
  const { transport, sent, emit } = chrome();
  const agent = await client(transport, 'TAB2');
  assert.deepEqual(sent.at(-1), {
    method: 'Target.attachToTarget',
    params: { targetId: 'TAB2', flatten: true },
    sessionId: undefined,
  });

  assert.deepEqual(await agent.call('Runtime.evaluate', { expression: '1' }), {
    id: 1,
    result: { ran: 'Runtime.evaluate' },
  });
  assert.deepEqual(sent.at(-1), { method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S1' });
  emit('Page.frameNavigated', { frame: {} }, 'S1');
  assert.deepEqual(agent.events('Page.frameNavigated'), [{ method: 'Page.frameNavigated', params: { frame: {} } }]);

  emit('Target.detachedFromTarget', { sessionId: 'S1', targetId: 'TAB2' });
  assert.equal(agent.ended(), true);
  assert.throws(() => {
    agent.session.send('{"id":2,"method":"Runtime.enable"}');
  }, /session is closed/);

  await assert.rejects(client(transport, 'BROWSERCLAW'), /No target with given id found/);
});

void test('rejects commands it cannot read', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  for (const text of ['[]', '{"id":"1","method":"Page.enable"}', '{"id":1}']) {
    assert.throws(() => {
      agent.session.send(text);
    }, /Invalid Chrome command/);
  }
  assert.throws(() => {
    agent.session.send('not json');
  }, SyntaxError);
  assert.throws(() => {
    agent.session.send(' '.repeat(MAX_CDP_MESSAGE_BYTES + 1));
  }, /too large/);
});

void test('passes Chrome’s errors on to the client', async () => {
  const { transport, replies } = chrome();
  const agent = await client(transport, 'TAB1');
  replies.set('Runtime.evaluate', () => {
    throw new Error('Execution context was destroyed.');
  });
  assert.deepEqual(await agent.call('Runtime.evaluate'), {
    id: 1,
    error: { code: -32000, message: 'Execution context was destroyed.' },
  });
  replies.set('Runtime.evaluate', () => undefined);
  assert.deepEqual((await agent.call('Runtime.evaluate')).result, {});
});

void test('abandons a tab that closes while Chrome attaches', async () => {
  const { transport, replies, ran, closeTab } = chrome();
  const agent = await client(transport);
  replies.set('Target.getTargetInfo', (params) => {
    if (params?.targetId === 'TAB2') closeTab('TAB2');
    return { targetInfo: page(String(params?.targetId)) };
  });
  assert.deepEqual((await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true })).result, {});
  assert.deepEqual(attached(agent), ['S1']);
  assert.equal(ran('Target.attachToTarget').length, 2);
  assert.equal(ran('Target.detachFromTarget').length, 1);
  assert.equal((await agent.call('Runtime.enable', {}, 'S2')).error !== undefined, true);

  replies.set('Target.attachToTarget', () => ({}));
  assert.deepEqual((await agent.call('Target.attachToTarget', { targetId: 'TAB1', flatten: true })).error, {
    code: -32000,
    message: 'Chrome did not return a debugging session.',
  });
});

void test('drops a tab session whose browser session ended while Chrome attached', async () => {
  const { transport, replies, ran } = chrome();
  const agent = await client(transport);
  const nested = String(((await agent.call('Target.attachToBrowserTarget')).result as Message).sessionId);
  let release: (reply: Message) => void = () => undefined;
  replies.set(
    'Target.attachToTarget',
    () =>
      new Promise<Message>((resolve) => {
        release = resolve;
      }),
  );
  agent.session.send(
    JSON.stringify({
      id: 50,
      method: 'Target.attachToTarget',
      params: { targetId: 'TAB1', flatten: true },
      sessionId: nested,
    }),
  );
  await agent.call('Target.detachFromTarget', { sessionId: nested });
  release({ sessionId: 'LATE' });
  await eventually(() => ran('Target.detachFromTarget').length === 1, 'the late session is detached');
  assert.deepEqual(ran('Target.detachFromTarget')[0]?.params, { sessionId: 'LATE' });
  assert.equal(ids(agent).includes(50), false);
});

void test('retired sessions keep browser-wide work charged until Chrome answers, without forwarding a late reply', async () => {
  for (const retirement of ['detach browser session', 'disconnect', 'detach tab']) {
    const { transport, replies, emit } = chrome({ perClient: 1, total: 1, bytes: 2048 });
    const first = await client(transport, retirement === 'detach tab' ? 'TAB1' : undefined);
    const browser =
      retirement === 'detach browser session'
        ? String(((await first.call('Target.attachToBrowserTarget')).result as Message).sessionId)
        : undefined;
    let finish!: () => void;
    replies.set(
      'Browser.getVersion',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    first.session.send(command(30, 'Browser.getVersion', { sessionId: browser }));
    if (browser !== undefined) await first.call('Target.detachFromTarget', { sessionId: browser });
    else if (retirement === 'disconnect') first.session.close();
    else emit('Target.detachedFromTarget', { sessionId: 'S1' });
    const second = await client(transport);
    assert.match(String(((await second.call('SystemInfo.getInfo')).error as Message).message), /outstanding/);
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ids(first).includes(30), false);
    assert.notEqual((await second.call('SystemInfo.getInfo')).result, undefined);
  }
});

void test('ends a client’s sessions when it disconnects', async () => {
  const { transport, ran, emit, replies } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  let finish: (reply: Message) => void = () => undefined;
  replies.set(
    'Runtime.evaluate',
    () =>
      new Promise<Message>((resolve) => {
        finish = resolve;
      }),
  );
  agent.session.send(JSON.stringify({ id: 90, method: 'Runtime.evaluate', sessionId: 'S1' }));
  replies.set('Target.detachFromTarget', () => {
    throw new Error('Session with given id not found.');
  });
  const heard = agent.messages.length;

  agent.session.close();
  agent.session.close();
  assert.deepEqual(
    ran('Target.detachFromTarget').map((command) => command.params),
    [{ sessionId: 'S1' }, { sessionId: 'S2' }],
  );
  finish({ result: 1 });
  emit('Page.loadEventFired', {}, 'S1');
  emit('Target.detachedFromTarget', { sessionId: 'S1', targetId: 'TAB1' });
  await transport.query('Browser.getVersion');
  assert.equal(agent.messages.length, heard);
  assert.equal(agent.ended(), false);
});

void test('ends every client when the agent window closes', async () => {
  const { transport, detachDebugger, replies } = chrome();
  const browser = await client(transport);
  const tab = await client(transport, 'TAB1');
  let attach: (reply: Message) => void = () => undefined;
  replies.set(
    'Target.attachToTarget',
    () =>
      new Promise<Message>((resolve) => {
        attach = resolve;
      }),
  );
  const late = client(transport, 'TAB2');

  detachDebugger();
  transport.close();
  assert.equal(browser.ended(), true);
  assert.equal(tab.ended(), true);
  attach({ sessionId: 'LATE' });
  await assert.rejects(late, /agent window closed/);
  await assert.rejects(transport.query('Browser.getVersion'), /agent window closed/);
  await assert.rejects(client(transport), /agent window closed/);
});

void test('holds a tab a page opens until the client that pauses new tabs resumes it', async () => {
  const { transport, openTab, ran } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', PAUSING);
  const nested = String(((await agent.call('Target.attachToBrowserTarget')).result as Message).sessionId);
  assert.deepEqual(await agent.call('Fetch.enable', DOCUMENTS, nested), { id: 3, result: {}, sessionId: nested });

  const popup = guard();
  openTab('POPUP', popup.link);
  assert.equal(popup.installed(), true, 'Documents pause before the tab loads.');
  await eventually(() => attached(agent).includes('S3'), 'the client hears about the tab');
  assert.deepEqual(agent.events('Target.attachedToTarget').at(-1)?.params, {
    sessionId: 'S3',
    targetInfo: { ...page('POPUP'), attached: true },
    waitingForDebugger: true,
  });

  popup.pause('job-1');
  const hidden = await agent.call('Target.attachToTarget', { targetId: 'POPUP', flatten: true }, nested);
  assert.deepEqual(hidden.result, { sessionId: 'S4' });
  assert.equal((agent.events('Target.attachedToTarget').at(-1)?.params as Message).waitingForDebugger, false);
  assert.deepEqual((await agent.call('Runtime.runIfWaitingForDebugger', {}, 'S4')).result, {
    ran: 'Runtime.runIfWaitingForDebugger',
  });
  assert.deepEqual(agent.events('Fetch.requestPaused'), [], 'The tab stays held until its waiting session resumes.');
  assert.deepEqual(popup.answers(), []);

  await agent.call('Runtime.runIfWaitingForDebugger', {}, 'S3');
  assert.equal(ran('Runtime.runIfWaitingForDebugger').length, 2);
  assert.deepEqual(agent.events('Fetch.requestPaused'), [
    {
      method: 'Fetch.requestPaused',
      params: { requestId: 'POPUP/job-1', frameId: 'POPUP', request: { url: 'https://example.org/' } },
      sessionId: nested,
    },
  ]);
  assert.deepEqual((await agent.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' }, nested)).result, {});
  assert.deepEqual(popup.answers(), [{ method: 'Fetch.continueRequest', params: { requestId: 'job-1' } }]);

  popup.pause('job-1.1', { redirectedRequestId: 'job-1' });
  assert.deepEqual((agent.events('Fetch.requestPaused').at(-1)?.params as Message).redirectedRequestId, 'POPUP/job-1');
  const stopped = { requestId: 'POPUP/job-1.1', errorReason: 'Aborted' };
  assert.deepEqual((await agent.call('Fetch.failRequest', stopped, nested)).result, {});
  assert.deepEqual(popup.answers().at(-1), {
    method: 'Fetch.failRequest',
    params: { requestId: 'job-1.1', errorReason: 'Aborted' },
  });
  for (const requestId of ['POPUP/job-1.1', 'POPUP/unknown', 7]) {
    assert.deepEqual((await agent.call('Fetch.continueRequest', { requestId }, nested)).error, {
      code: -32602,
      message: 'Invalid InterceptionId.',
    });
  }
  assert.deepEqual((await agent.call('Fetch.failRequest', stopped)).error, {
    code: -32602,
    message: 'Invalid InterceptionId.',
  });
});

void test('keeps popup requests guarded before clients have configured interception', async () => {
  const { transport, openTab } = chrome();
  const agent = await client(transport);
  const unwatched = guard();
  openTab('POPUP1', unwatched.link);
  assert.deepEqual([unwatched.installed(), unwatched.closed()], [true, 0]);

  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const unpaused = guard();
  openTab('POPUP2', unpaused.link);
  assert.deepEqual([unpaused.installed(), unpaused.closed()], [true, 0]);
  await eventually(() => attached(agent).length === 4, 'the client hears about the tabs');
  for (const event of agent.events('Target.attachedToTarget')) {
    assert.equal((event.params as Message).waitingForDebugger, false);
  }

  await agent.call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: true });
  const ignored = guard();
  openTab('POPUP3', ignored.link);
  assert.equal(ignored.installed(), true);
});

void test('rejects held documents when no client decides them', async () => {
  const { transport, openTab } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', PAUSING);
  const popup = guard();
  openTab('POPUP', popup.link);
  popup.pause('job-1');
  await eventually(() => attached(agent).includes('S3'), 'the client hears about the tab');
  assert.deepEqual(popup.answers(), []);

  await agent.call('Runtime.runIfWaitingForDebugger', {}, 'S3');
  assert.equal(popup.answers()[0]?.method, 'Fetch.failRequest');
  popup.pause('job-2');
  popup.notify({ requestId: 3 });
  assert.deepEqual(
    popup.answers().map((command) => command.params.requestId),
    ['job-1', 'job-2'],
  );
});

void test('asks every client that decides documents before a held tab’s document goes out', async () => {
  const { transport, openTab } = chrome();
  const first = await client(transport);
  const second = await client(transport);
  const third = await client(transport);
  await first.call('Target.setAutoAttach', PAUSING);
  for (const agent of [first, second, third]) await agent.call('Fetch.enable', DOCUMENTS);
  const nested = String(((await third.call('Target.attachToBrowserTarget')).result as Message).sessionId);
  await third.call('Fetch.enable', DOCUMENTS, nested);

  const popup = guard();
  openTab('POPUP', popup.link);
  await eventually(() => attached(first).includes('S3'), 'the client hears about the tab');
  await first.call('Runtime.runIfWaitingForDebugger', {}, 'S3');
  popup.pause('job-1');
  assert.deepEqual(
    [first, second, third].map((agent) => agent.events('Fetch.requestPaused').length),
    [1, 1, 2],
  );
  assert.equal(first.events('Fetch.requestPaused')[0]?.sessionId, undefined);

  await first.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' });
  assert.deepEqual((await first.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' })).error, {
    code: -32602,
    message: 'Invalid InterceptionId.',
  });
  await second.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' });
  await third.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' }, nested);
  assert.deepEqual(popup.answers(), []);
  await third.call('Fetch.continueRequest', { requestId: 'POPUP/job-1' });
  assert.deepEqual(popup.answers(), [{ method: 'Fetch.continueRequest', params: { requestId: 'job-1' } }]);
  await second.call('Fetch.disable');
  await third.call('Target.detachFromTarget', { sessionId: nested });
  third.session.close();

  popup.pause('job-2');
  assert.deepEqual(
    [first, second].map((agent) => agent.events('Fetch.requestPaused').length),
    [2, 1],
    'A client that stopped deciding is no longer asked.',
  );
});

void test('pauses only document requests, before they are sent', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  const refused = [
    {},
    { patterns: [] },
    { patterns: ['*'] },
    { patterns: [{ resourceType: 'Script' }] },
    { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] },
    { patterns: [{ resourceType: 'Document', urlPattern: 'https://example.org/*' }] },
    { ...DOCUMENTS, handleAuthRequests: true },
  ];
  for (const params of refused) {
    assert.deepEqual((await agent.call('Fetch.enable', params)).error, {
      code: -32602,
      message: 'browserclaw desktop pauses only document requests, before they are sent.',
    });
  }
  assert.deepEqual((await agent.call('Fetch.enable', { patterns: [{ resourceType: 'Document' }] })).result, {});
  assert.deepEqual((await agent.call('Fetch.disable')).result, {});
  assert.equal((await agent.call('Fetch.enable', DOCUMENTS, 'S1')).error !== undefined, true);
});

void test('closes a popup when setup fails or a paused session disappears before resuming it', async () => {
  const { transport, openTab, replies } = chrome();
  const client1 = await client(transport);
  await client1.call('Target.setAutoAttach', PAUSING);
  const guard1 = guard();
  openTab('POPUP', guard1.link);
  await eventually(() => attached(client1).length === 3, 'attached to the popup');
  client1.session.close();
  assert.equal(guard1.closed(), 1);
  const client2 = await client(transport);
  await client2.call('Target.setAutoAttach', PAUSING);
  replies.set('Target.attachToTarget', () => ({}));
  const guard2 = guard();
  openTab('NEW', guard2.link);
  await eventually(() => guard2.closed() === 1, 'closed the unguarded popup');
  assert.notEqual((await client2.call('Target.getTargetInfo', { targetId: 'NEW' })).error, undefined);
});

void test('keeps Fetch-only guard requests closed if their voter disconnects or disables interception', async () => {
  const { transport, openTab } = chrome();
  const first = await client(transport);
  const second = await client(transport);
  await first.call('Fetch.enable', DOCUMENTS);
  await second.call('Fetch.enable', DOCUMENTS);
  const native = guardPopupRequests(95, 'POPUP');
  openTab('POPUP', native);
  const request = { id: 1, webContentsId: 95, method: 'GET', url: 'https://example.org/', resourceType: 'mainFrame' };
  const pending = waitForPopupGuard(request);
  await eventually(() => second.events('Fetch.requestPaused').length === 1, 'the Fetch-only voter hears the request');
  await first.call('Fetch.continueRequest', { requestId: 'POPUP/1' });
  second.session.close();
  assert.equal(await pending, false);
  const next = waitForPopupGuard(request);
  await eventually(() => first.events('Fetch.requestPaused').length === 2, 'next request awaits a decision');
  await first.call('Fetch.disable');
  assert.equal(await next, false);
  await first.call('Fetch.enable', DOCUMENTS);
  const queued = guardPopupRequests(96, 'QUEUED');
  openTab('QUEUED', queued);
  const early = waitForPopupGuard({ ...request, webContentsId: 96 });
  first.session.close();
  assert.equal(await early, false);
});

void test('retains the popup guard across client disconnects and releases it on close', async () => {
  const { transport, openTab, closeTab } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', PAUSING);
  await agent.call('Fetch.enable', DOCUMENTS);

  const closing = guard();
  openTab('POPUP1', closing.link);
  await eventually(() => attached(agent).includes('S3'), 'the client hears about the tab');
  await agent.call('Runtime.runIfWaitingForDebugger', {}, 'S3');
  closing.pause('job-1');
  closeTab('POPUP1');
  assert.equal(closing.closed(), 1);
  closing.pause('job-2');
  assert.equal(agent.events('Fetch.requestPaused').length, 1);
  assert.equal((await agent.call('Fetch.continueRequest', { requestId: 'POPUP1/job-1' })).error !== undefined, true);
  assert.deepEqual(closing.answers(), []);

  const abandoned = guard();
  openTab('POPUP3', abandoned.link);
  agent.session.close();
  assert.equal(abandoned.installed(), true);

  const other = await client(transport);
  await other.call('Target.setAutoAttach', PAUSING);
  const open = guard();
  openTab('POPUP4', open.link);
  transport.close();
  assert.equal(open.closed(), 1);
});
