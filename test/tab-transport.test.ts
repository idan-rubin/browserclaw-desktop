import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_CDP_MESSAGE_BYTES } from '../src/main/chrome-transport';
import type { ChromeSession } from '../src/main/chrome-transport';
import { TabTransport } from '../src/main/tab-transport';
import type { PageGuard } from '../src/main/tab-transport';
import { eventually } from './eventually';

type Message = Record<string, unknown>;

interface Sent {
  method: string;
  params: Message | undefined;
  sessionId: string | undefined;
}

const page = (targetId: string): Message => ({ targetId, type: 'page', url: 'https://example.org/' + targetId });

function chrome() {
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
          return Promise.resolve({ targetInfos: [page('KEELA'), page('TAB2'), 'junk', {}, page('TAB1')] });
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
  const sent: { method: string; params: Message | undefined }[] = [];
  let emit: (method: string, params: unknown) => void = () => undefined;
  let closed = 0;
  let broken = false;
  const link: PageGuard = {
    send(method, params) {
      sent.push({ method, params });
      return broken ? Promise.reject(new Error('The tab is gone.')) : Promise.resolve({});
    },
    onEvent(listener) {
      emit = listener;
    },
    close() {
      closed++;
    },
  };
  return {
    link,
    sent,
    closed: () => closed,
    breakDown: () => {
      broken = true;
    },
    emit: (method: string, params: unknown) => {
      emit(method, params);
    },
    pause: (requestId: string, more: Message = {}) => {
      emit('Fetch.requestPaused', { requestId, frameId: 'POPUP', request: { url: 'https://example.org/' }, ...more });
    },
    answers: () => sent.slice(1),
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
  assert.equal((await second.call('Target.getTargets', {}, 'keela-browser-1')).error !== undefined, true);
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
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'KEELA' }, 'S1')).error, refused);
  assert.deepEqual(
    (await agent.call('Target.attachToTarget', { targetId: 'KEELA', flatten: true }, 'S1')).error,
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

void test('screens the commands a client wraps for a frame or worker', async () => {
  const { transport, sent } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const wrap = (method: string, params?: Message): Message => ({
    sessionId: 'CHILD',
    message: JSON.stringify({ id: 7, method, ...(params !== undefined ? { params } : {}) }),
  });
  const before = sent.length;

  for (const method of [
    'Network.getAllCookies',
    'Storage.getCookies',
    'Page.setDownloadBehavior',
    'Browser.close',
    'Target.attachToTarget',
    'Target.getTargets',
    'Target.createTarget',
  ]) {
    const refused = { code: -32601, message: `'${method}' wasn't found` };
    assert.deepEqual((await agent.call('Target.sendMessageToTarget', wrap(method), 'S1')).error, refused);
    assert.deepEqual(
      (await agent.call('Target.sendMessageToTarget', wrap('Target.sendMessageToTarget', wrap(method)), 'S1')).error,
      refused,
    );
  }
  for (const message of [undefined, 7, 'not a command', '[]', '{"id":1}', '{"method":7}']) {
    assert.deepEqual((await agent.call('Target.sendMessageToTarget', { sessionId: 'CHILD', message }, 'S1')).error, {
      code: -32602,
      message: 'The message for the target must hold one command.',
    });
  }
  assert.equal(sent.length, before);

  const twice = '{"id":7,"method":"Network.getAllCookies","method":"Page.enable","sessionId":"GRANDCHILD"}';
  await agent.call('Target.sendMessageToTarget', { sessionId: 'CHILD', message: twice }, 'S1');
  assert.deepEqual(sent.at(-1), {
    method: 'Target.sendMessageToTarget',
    params: { sessionId: 'CHILD', message: '{"id":7,"method":"Page.enable","sessionId":"GRANDCHILD","params":{}}' },
    sessionId: 'S1',
  });

  const inner = wrap('Target.sendMessageToTarget', wrap('Runtime.evaluate', { expression: '1' }));
  await agent.call('Target.sendMessageToTarget', inner, 'S1');
  const outer = JSON.parse(String(sent.at(-1)?.params?.message)) as { params: { message: string } };
  assert.deepEqual(JSON.parse(outer.params.message), {
    id: 7,
    method: 'Runtime.evaluate',
    params: { expression: '1' },
  });
  assert.deepEqual((await agent.call('Target.sendMessageToTarget', wrap('Target.setAutoAttach'), 'S1')).result, {
    ran: 'Target.sendMessageToTarget',
  });
});

void test('describes the browser and its tabs to a browser session', async () => {
  const { transport } = chrome();
  const agent = await client(transport);
  const browser = { targetId: 'keela', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false };

  assert.deepEqual((await agent.call('Target.getTargetInfo')).result, { targetInfo: browser });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'keela' })).result, { targetInfo: browser });
  assert.deepEqual((await agent.call('Target.getTargetInfo', { targetId: 'TAB1' })).result, {
    targetInfo: page('TAB1'),
  });
  assert.equal((await agent.call('Target.getTargetInfo', { targetId: 'KEELA' })).error !== undefined, true);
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
  assert.equal((await agent.call('Target.activateTarget', { targetId: 'KEELA' })).error !== undefined, true);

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
  assert.match(sessionId, /^keela-browser-\d+$/);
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
    (await agent.call('Target.detachFromTarget', { sessionId: 'keela-browser-1' })).error !== undefined,
    true,
  );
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

  await assert.rejects(client(transport, 'KEELA'), /No target with given id found/);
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
  const { transport, replies, ran } = chrome();
  const agent = await client(transport);
  replies.set('Target.getTargetInfo', () => {
    throw new Error('No target with given id found');
  });
  assert.deepEqual((await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true })).result, {});
  assert.deepEqual(attached(agent), []);
  assert.equal(ran('Target.detachFromTarget').length, 2);
  assert.equal((await agent.call('Runtime.enable', {}, 'S1')).error !== undefined, true);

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
  assert.deepEqual(
    agent.messages.find((message) => message.id === 50),
    { id: 50, error: { code: -32001, message: 'Session not found.' }, sessionId: nested },
  );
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
  assert.deepEqual(
    popup.sent,
    [{ method: 'Fetch.enable', params: DOCUMENTS }],
    'Documents pause before the tab loads.',
  );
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

void test('lets a tab a page opens load at once when no client pauses new tabs', async () => {
  const { transport, openTab } = chrome();
  const agent = await client(transport);
  const unwatched = guard();
  openTab('POPUP1', unwatched.link);
  assert.deepEqual([unwatched.sent, unwatched.closed()], [[], 1]);

  await agent.call('Target.setAutoAttach', { autoAttach: true, flatten: true });
  const unpaused = guard();
  openTab('POPUP2', unpaused.link);
  assert.deepEqual([unpaused.sent, unpaused.closed()], [[], 1]);
  await eventually(() => attached(agent).length === 4, 'the client hears about the tabs');
  for (const event of agent.events('Target.attachedToTarget')) {
    assert.equal((event.params as Message).waitingForDebugger, false);
  }

  await agent.call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: true });
  const ignored = guard();
  openTab('POPUP3', ignored.link);
  assert.equal(ignored.closed(), 1);
});

void test('continues a held tab’s documents itself when no client decides them', async () => {
  const { transport, openTab } = chrome();
  const agent = await client(transport);
  await agent.call('Target.setAutoAttach', PAUSING);
  const popup = guard();
  openTab('POPUP', popup.link);
  popup.pause('job-1');
  await eventually(() => attached(agent).includes('S3'), 'the client hears about the tab');
  assert.deepEqual(popup.answers(), []);

  await agent.call('Runtime.runIfWaitingForDebugger', {}, 'S3');
  assert.deepEqual(popup.answers(), [{ method: 'Fetch.continueRequest', params: { requestId: 'job-1' } }]);
  popup.pause('job-2');
  popup.emit('Fetch.requestPaused', { requestId: 3 });
  popup.emit('Fetch.requestPaused', 'not an object');
  popup.emit('Network.requestWillBeSent', { requestId: 'job-4' });
  assert.deepEqual(
    popup.answers().map((command) => command.params),
    [{ requestId: 'job-1' }, { requestId: 'job-2' }],
  );

  popup.breakDown();
  popup.pause('job-5');
  await agent.call('Target.getBrowserContexts');
  assert.equal(popup.answers().length, 3, 'A tab that closed mid-decision is left alone.');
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
  await second.call('Fetch.disable');
  await third.call('Target.detachFromTarget', { sessionId: nested });
  assert.deepEqual(popup.answers(), []);
  third.session.close();
  assert.deepEqual(popup.answers(), [{ method: 'Fetch.continueRequest', params: { requestId: 'job-1' } }]);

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
      message: 'keela pauses only document requests, before they are sent.',
    });
  }
  assert.deepEqual((await agent.call('Fetch.enable', { patterns: [{ resourceType: 'Document' }] })).result, {});
  assert.deepEqual((await agent.call('Fetch.disable')).result, {});
  assert.equal((await agent.call('Fetch.enable', DOCUMENTS, 'S1')).error !== undefined, true);
});

void test('lets a held tab go when the sessions waiting on it end', async () => {
  const { transport, openTab, emit } = chrome();
  const leaving = await client(transport);
  const detaching = await client(transport);
  const stopping = await client(transport);
  for (const agent of [leaving, detaching, stopping]) await agent.call('Target.setAutoAttach', PAUSING);

  const popup = guard();
  openTab('POPUP', popup.link);
  popup.pause('job-1');
  await eventually(
    () => [leaving, detaching, stopping].every((agent) => attached(agent).length === 3),
    'every client hears about the tab',
  );
  const waiting = (agent: Client): string => String(attached(agent).at(-1));

  leaving.session.close();
  emit('Target.detachedFromTarget', { sessionId: waiting(detaching), targetId: 'POPUP' });
  assert.deepEqual(popup.answers(), []);
  await stopping.call('Target.setAutoAttach', { autoAttach: false });
  assert.deepEqual(popup.answers(), [{ method: 'Fetch.continueRequest', params: { requestId: 'job-1' } }]);

  const late = await client(transport);
  await late.call('Target.setAutoAttach', PAUSING);
  assert.equal(
    late.events('Target.attachedToTarget').some((event) => (event.params as Message).waitingForDebugger === true),
    false,
    'A tab that already exists is never reported as waiting.',
  );
});

void test('stops guarding a tab a page opened once it closes or nobody is connected', async () => {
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

  const failing = guard();
  failing.breakDown();
  openTab('POPUP2', failing.link);
  await eventually(() => failing.closed() === 1, 'a tab whose documents cannot pause is let go');

  const abandoned = guard();
  openTab('POPUP3', abandoned.link);
  agent.session.close();
  assert.equal(abandoned.closed(), 1);

  const other = await client(transport);
  await other.call('Target.setAutoAttach', PAUSING);
  const open = guard();
  openTab('POPUP4', open.link);
  transport.close();
  assert.equal(open.closed(), 1);
});
