import { EventEmitter } from 'events';
import { createMaskingStore } from './debug-browser-masking.js';

import {
  DEFAULT_CAPTURE_LIMITS,
  MASK,
  type CaptureLimits,
} from '../shared/utils/devtoolsCapture.js';
import {
  CAPTURE_PROTOCOL_VERSION,
  DETACH_WAIT_MS,
  NETWORK_BODY_BUFFERS,
  REATTACH_DELAYS_MS,
  SIDE_LIMITS,
  createCaptureRecorder,
} from './debug-browser-capture.js';

type Command = { method: string; params: any; sessionId?: string };

/** Stands in for webContents.debugger: records commands, emits protocol events from fixtures. */
class FakeDebugger extends EventEmitter {
  attached = false;
  attachError: Error | null = null;
  attachCalls: string[] = [];
  commands: Command[] = [];
  responses: Record<string, (params: any, sessionId?: string) => any> = {};

  attach(version?: string) {
    this.attachCalls.push(version ?? '');
    if (this.attachError) throw this.attachError;
    if (this.attached) throw new Error('Debugger is already attached to the target');
    this.attached = true;
  }
  /** Electron 42 reports our own detach later, as "target closed". */
  asyncDetach = false;
  pendingDetach: (() => void) | null = null;
  detach() {
    this.attached = false;
    const fire = () => {
      this.pendingDetach = null;
      // A late detach event also drops a session attached in between.
      this.attached = false;
      this.emit('detach', {}, 'target closed');
    };
    if (this.asyncDetach) this.pendingDetach = fire;
    else fire();
  }
  isAttached() {
    return this.attached;
  }
  sendCommand(method: string, params?: any, sessionId?: string) {
    this.commands.push({ method, params, sessionId });
    const respond = this.responses[method];
    return Promise.resolve().then(() => (respond ? respond(params, sessionId) : {}));
  }
  /** Chromium drops the client (DevTools took over, crash, ...). */
  drop(reason: string) {
    this.attached = false;
    this.emit('detach', {}, reason);
  }
  event(method: string, params: any, sessionId?: string) {
    this.emit('message', {}, method, params, sessionId);
  }
  sent(method: string) {
    return this.commands.filter((c) => c.method === method);
  }
}

class FakeWebContents extends EventEmitter {
  dbg = new FakeDebugger();
  /** Like Electron, a destroyed WebContents throws on property access. */
  get debugger() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    return this.dbg;
  }
  url = 'http://localhost:3000/';
  destroyed = false;
  getURL() {
    return this.url;
  }
  isDestroyed() {
    return this.destroyed;
  }
  navigate(url: string, status = 200) {
    this.url = url;
    this.emit('did-navigate', {}, url, status, 'OK');
  }
  destroy() {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

function limitsWith(
  patch: Partial<CaptureLimits>,
  buffers: Partial<CaptureLimits['buffers']> = {},
) {
  return {
    ...DEFAULT_CAPTURE_LIMITS,
    ...patch,
    buffers: { ...DEFAULT_CAPTURE_LIMITS.buffers, ...buffers },
  } as CaptureLimits;
}

function setup(limits?: CaptureLimits) {
  let clock = 1_000_000;
  // The person's setting, kept outside the recorder as in the app.
  const masking = createMaskingStore(null);
  const recorder = createCaptureRecorder({ limits, now: () => clock, log: () => {}, masking });
  const wc = new FakeWebContents();
  recorder.addTab(1, wc);
  return { recorder, masking, wc, dbg: wc.debugger, tick: (ms: number) => (clock += ms) };
}

function request(
  dbg: FakeDebugger,
  requestId: string,
  url: string,
  extra: any = {},
  sessionId?: string,
) {
  dbg.event(
    'Network.requestWillBeSent',
    {
      requestId,
      request: { url, method: 'GET', headers: { Accept: '*/*' } },
      type: 'Fetch',
      timestamp: 10,
      wallTime: 1_700_000_000,
      initiator: {
        type: 'script',
        stack: {
          callFrames: [
            {
              functionName: 'load',
              url: 'http://localhost:3000/app.js',
              lineNumber: 4,
              columnNumber: 2,
            },
          ],
        },
      },
      ...extra,
    },
    sessionId,
  );
}

function respond(
  dbg: FakeDebugger,
  requestId: string,
  status = 200,
  extra: any = {},
  sessionId?: string,
) {
  dbg.event(
    'Network.responseReceived',
    {
      requestId,
      type: 'Fetch',
      response: {
        status,
        statusText: 'OK',
        protocol: 'http/1.1',
        mimeType: 'application/json',
        headers: { 'Content-Type': 'application/json' },
        timing: {
          requestTime: 10,
          dnsStart: 1,
          dnsEnd: 3,
          connectStart: 3,
          connectEnd: 8,
          sslStart: -1,
          sslEnd: -1,
          sendStart: 8,
          sendEnd: 9,
          receiveHeadersEnd: 40,
        },
        ...extra,
      },
    },
    sessionId,
  );
}

function finish(dbg: FakeDebugger, requestId: string, sessionId?: string) {
  dbg.event(
    'Network.loadingFinished',
    { requestId, timestamp: 10.05, encodedDataLength: 321 },
    sessionId,
  );
}

const network = (r: ReturnType<typeof setup>['recorder'], view: 'agent' | 'human' = 'human') =>
  r.query(1, 'network', { noMarkers: true }, view)!.records as any[];

describe('attaching', () => {
  it('attaches each tab and enables the capture domains without waiting for the page', () => {
    const { recorder, dbg } = setup();
    expect(dbg.attachCalls).toEqual([CAPTURE_PROTOCOL_VERSION]);
    expect(dbg.sent('Runtime.enable')).toHaveLength(1);
    expect(dbg.sent('Log.enable')).toHaveLength(1);
    expect(dbg.sent('Network.enable')[0].params).toEqual(NETWORK_BODY_BUFFERS);
    expect(dbg.sent('Target.setAutoAttach')[0].params).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    // Nothing expensive by default.
    for (const m of [
      'Debugger.enable',
      'DOM.enable',
      'CSS.enable',
      'Profiler.enable',
      'Page.enable',
    ]) {
      expect(dbg.sent(m)).toHaveLength(0);
    }
    expect(recorder.attachState(1)?.state).toBe('recording');
  });
});

describe('commands for page reads', () => {
  it('reports every protocol event of the tab to a watcher until it unsubscribes', () => {
    const { recorder, dbg } = setup();
    const seen: Array<[string, string | undefined]> = [];
    const stop = recorder.watchProtocol(1, (method, _params, sessionId) =>
      seen.push([method, sessionId]),
    );
    dbg.event('Page.frameAttached', { frameId: 'f' });
    dbg.event('Target.attachedToTarget', {
      sessionId: 'child',
      targetInfo: { type: 'iframe', url: 'https://x.example.com/' },
    });
    dbg.event('Page.frameNavigated', { frame: { id: 'f' } }, 'child');
    expect(seen).toEqual([
      ['Page.frameAttached', undefined],
      ['Target.attachedToTarget', undefined],
      ['Page.frameNavigated', 'child'],
    ]);
    expect(recorder.childTargets(1)).toEqual([
      { sessionId: 'child', type: 'iframe', url: 'https://x.example.com/' },
    ]);
    stop();
    dbg.event('Page.frameDetached', { frameId: 'f' });
    expect(seen).toHaveLength(3);
  });

  it('sends a command to a child session', async () => {
    const { recorder, dbg } = setup();
    await recorder.command(1, 'Page.enable', {}, 'child');
    expect(dbg.sent('Page.enable').at(-1)).toMatchObject({ sessionId: 'child' });
  });

  it("sends on the recorder's own client while recording, and refuses otherwise", async () => {
    const { recorder, dbg } = setup();
    dbg.responses['DOM.getDocument'] = () => ({ root: { nodeId: 1 } });
    await expect(recorder.command(1, 'DOM.getDocument', { depth: 0 })).resolves.toEqual({
      root: { nodeId: 1 },
    });
    expect(dbg.sent('DOM.getDocument')[0].params).toEqual({ depth: 0 });
    expect(dbg.attachCalls).toHaveLength(1);
    await expect(recorder.command(9, 'DOM.getDocument')).rejects.toThrow('not recorded');
    recorder.pause(1);
    await expect(recorder.command(1, 'DOM.getDocument')).rejects.toThrow('paused');
    expect(dbg.sent('DOM.getDocument')).toHaveLength(1);
  });
});

describe('network requests', () => {
  it('assembles one record from the event sequence, with timing and initiator', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/api');
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    const [rec] = network(recorder);
    expect(rec).toMatchObject({
      requestId: 'r1',
      method: 'GET',
      url: 'http://localhost:3000/api',
      resourceType: 'Fetch',
      state: 'finished',
      status: 200,
      protocol: 'http/1.1',
      mimeType: 'application/json',
      encodedSize: 321,
      ts: 1_700_000_000_000,
      target: { sessionId: null, type: 'page' },
    });
    expect(rec.initiator).toEqual({
      type: 'script',
      url: null,
      line: null,
      column: null,
      stack: [{ functionName: 'load', url: 'http://localhost:3000/app.js', line: 5, column: 3 }],
    });
    expect(rec.timing).toMatchObject({
      queued: 1,
      dns: 2,
      connect: 5,
      ssl: null,
      send: 1,
      wait: 31,
    });
    expect(rec.timing.total).toBeCloseTo(50);
    expect(rec.timing.receive).toBeCloseTo(10);
  });

  it('takes raw headers from ExtraInfo events that arrive before their request or response', () => {
    const { recorder, dbg } = setup();
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'sid=abc', Accept: '*/*' },
    });
    request(dbg, 'r1', 'http://localhost:3000/api');
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'Set-Cookie': 'sid=new; HttpOnly', 'content-type': 'application/json' },
    });
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    const [rec] = network(recorder);
    expect(rec.requestHeaders).toEqual({ Cookie: 'sid=abc', Accept: '*/*' });
    expect(rec.responseHeaders).toEqual({
      'Set-Cookie': 'sid=new; HttpOnly',
      'content-type': 'application/json',
    });
  });

  it('takes raw headers from ExtraInfo events that arrive after', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/api');
    respond(dbg, 'r1');
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { authorization: 'Bearer t' },
    });
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'set-cookie': 'a=1' },
    });
    finish(dbg, 'r1');
    const [rec] = network(recorder);
    expect(rec.requestHeaders).toMatchObject({ authorization: 'Bearer t', Accept: '*/*' });
    expect(rec.responseHeaders).toMatchObject({
      'set-cookie': 'a=1',
      'Content-Type': 'application/json',
    });
  });

  it('keeps the redirect chain on one record', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/old');
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { location: '/new', 'set-cookie': 'x=1' },
    });
    request(dbg, 'r1', 'http://localhost:3000/new', {
      redirectResponse: { status: 302, headers: { Location: '/new' } },
    });
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    const records = network(recorder);
    expect(records).toHaveLength(1);
    expect(records[0].url).toBe('http://localhost:3000/new');
    expect(records[0].status).toBe(200);
    expect(records[0].redirects).toEqual([
      {
        url: 'http://localhost:3000/old',
        method: 'GET',
        status: 302,
        responseHeaders: { location: '/new', 'set-cookie': 'x=1' },
      },
    ]);
  });

  it('records failures, blocked and cancelled requests', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    dbg.event('Network.loadingFailed', {
      requestId: 'r1',
      errorText: 'net::ERR_CONNECTION_REFUSED',
      canceled: false,
    });
    request(dbg, 'r2', 'https://ads.example.com/b');
    dbg.event('Network.loadingFailed', {
      requestId: 'r2',
      errorText: 'net::ERR_BLOCKED_BY_CLIENT',
      blockedReason: 'csp',
      type: 'Script',
    });
    request(dbg, 'r3', 'http://localhost:3000/c');
    dbg.event('Network.loadingFailed', {
      requestId: 'r3',
      errorText: 'net::ERR_FAILED',
      corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
      canceled: true,
    });
    const [a, b, c] = network(recorder);
    expect(a.state).toBe('failed');
    expect(a.failure).toEqual({
      errorText: 'net::ERR_CONNECTION_REFUSED',
      canceled: false,
      blockedReason: null,
      corsError: null,
    });
    expect(b.failure.blockedReason).toBe('csp');
    expect(b.resourceType).toBe('Script');
    expect(c.failure).toMatchObject({ canceled: true, corsError: 'MissingAllowOriginHeader' });
  });

  it('marks cache and service worker responses', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a.css');
    dbg.event('Network.requestServedFromCache', { requestId: 'r1' });
    respond(dbg, 'r1', 200, { fromDiskCache: true });
    finish(dbg, 'r1');
    request(dbg, 'r2', 'http://localhost:3000/b');
    respond(dbg, 'r2', 200, { fromServiceWorker: true });
    const [a, b] = network(recorder);
    expect(a.fromCache).toBe(true);
    expect(b.fromServiceWorker).toBe(true);
    expect(b.state).toBe('pending');
  });

  it('ignores events for requests it never saw', () => {
    const { recorder, dbg } = setup();
    respond(dbg, 'nope');
    finish(dbg, 'nope');
    dbg.event('Network.loadingFailed', { requestId: 'nope', errorText: 'x' });
    expect(network(recorder)).toHaveLength(0);
  });
});

describe('console and exceptions', () => {
  it('records console calls with level, rendered arguments, stack and target', () => {
    const { recorder, dbg } = setup();
    dbg.event('Runtime.consoleAPICalled', {
      type: 'warning',
      timestamp: 1_000_234,
      args: [
        { type: 'string', value: 'count %d of %s' },
        { type: 'number', value: 3 },
        {
          type: 'object',
          objectId: 'o1',
          preview: { properties: [{ name: 'a', type: 'number', value: '1' }] },
        },
      ],
      stackTrace: {
        callFrames: [
          { functionName: 'f', url: 'http://localhost:3000/a.js', lineNumber: 9, columnNumber: 0 },
        ],
      },
    });
    const [rec] = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(rec).toMatchObject({
      kind: 'console',
      level: 'warning',
      type: 'warning',
      source: 'console',
      text: 'count 3 of {a: 1}',
      args: ['count %d of %s', '3', '{a: 1}'],
      truncated: false,
      ts: 1_000_234,
      stack: [{ functionName: 'f', url: 'http://localhost:3000/a.js', line: 10, column: 1 }],
      target: { sessionId: null, type: 'page', url: 'http://localhost:3000/' },
    });
  });

  it('caps arguments per message, per argument and the message text', () => {
    const { recorder, dbg } = setup(
      limitsWith({ maxArgs: 2, maxArgChars: 10, maxMessageChars: 15 }),
    );
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [
        { type: 'string', value: 'a'.repeat(50) },
        { type: 'string', value: 'b' },
        { type: 'string', value: 'c' },
      ],
    });
    const [rec] = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(rec.args).toEqual(['aaaaaaa...', 'b']);
    expect(rec.text.length).toBeLessThanOrEqual(15);
    expect(rec.truncated).toBe(true);
  });

  it('releases the console object group it holds, after a short delay', () => {
    vi.useFakeTimers();
    try {
      const { dbg } = setup();
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'object', objectId: 'o1' }],
      });
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'object', objectId: 'o2' }],
      });
      expect(dbg.sent('Runtime.releaseObjectGroup')).toHaveLength(0);
      vi.advanceTimersByTime(2000);
      expect(dbg.sent('Runtime.releaseObjectGroup')).toEqual([
        {
          method: 'Runtime.releaseObjectGroup',
          params: { objectGroup: 'console' },
          sessionId: undefined,
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records browser log entries as console records', () => {
    const { recorder, dbg } = setup();
    dbg.event('Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        text: 'Failed to load resource',
        url: 'http://localhost:3000/x',
        timestamp: 1_000_005,
      },
    });
    const [rec] = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(rec).toMatchObject({
      source: 'browser',
      type: 'network',
      level: 'error',
      url: 'http://localhost:3000/x',
    });
  });

  it('records uncaught exceptions and unhandled rejections, and rejections handled later', () => {
    const { recorder, dbg } = setup();
    dbg.event('Runtime.exceptionThrown', {
      timestamp: 1_000_077,
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        lineNumber: 2,
        columnNumber: 7,
        url: 'http://localhost:3000/app.js',
        exception: {
          type: 'object',
          subtype: 'error',
          description: 'TypeError: x is undefined\n    at f (app.js:3:8)',
        },
        stackTrace: {
          callFrames: [
            {
              functionName: 'f',
              url: 'http://localhost:3000/app.js',
              lineNumber: 2,
              columnNumber: 7,
            },
          ],
        },
      },
    });
    dbg.event('Runtime.exceptionThrown', {
      exceptionDetails: {
        exceptionId: 2,
        text: 'Uncaught (in promise)',
        exception: { type: 'object', subtype: 'error', description: 'Error: boom' },
      },
    });
    dbg.event('Runtime.exceptionRevoked', {
      reason: 'Handler added to rejected promise',
      exceptionId: 2,
    });
    const [thrown, rejection] = recorder.query(1, 'exceptions', { noMarkers: true })!
      .records as any[];
    expect(thrown).toMatchObject({
      type: 'uncaught',
      message: 'Uncaught TypeError: x is undefined',
      line: 3,
      column: 8,
      url: 'http://localhost:3000/app.js',
      ts: 1_000_077,
      handledLater: false,
    });
    expect(thrown.stack[0]).toMatchObject({ functionName: 'f', line: 3, column: 8 });
    expect(rejection).toMatchObject({
      type: 'unhandled-rejection',
      message: 'Uncaught (in promise) Error: boom',
      handledLater: true,
    });
  });
});

describe('exception ids', () => {
  it('keeps the exception ids of each target apart', () => {
    const { recorder, dbg } = setup();
    dbg.event('Target.attachedToTarget', {
      sessionId: 'W1',
      targetInfo: { type: 'worker', url: 'http://localhost:3000/w.js' },
    });
    const reject = (message: string, sessionId?: string) =>
      dbg.event(
        'Runtime.exceptionThrown',
        {
          exceptionDetails: {
            exceptionId: 1,
            text: 'Uncaught (in promise)',
            exception: { type: 'object', subtype: 'error', description: message },
          },
        },
        sessionId,
      );
    reject('Error: page');
    reject('Error: worker', 'W1');
    dbg.event('Runtime.exceptionRevoked', { exceptionId: 1 });
    const [page, worker] = recorder.query(1, 'exceptions', { noMarkers: true })!.records as any[];
    expect(page).toMatchObject({
      message: 'Uncaught (in promise) Error: page',
      handledLater: true,
    });
    expect(worker).toMatchObject({
      message: 'Uncaught (in promise) Error: worker',
      handledLater: false,
    });
    dbg.event('Runtime.exceptionRevoked', { exceptionId: 1 }, 'W1');
    expect(
      (recorder.query(1, 'exceptions', { noMarkers: true })!.records[1] as any).handledLater,
    ).toBe(true);
  });
});

describe('websockets', () => {
  it('records the connection, text and binary frames with capped previews, and the close', () => {
    const { recorder, dbg } = setup(limitsWith({ maxFramePreviewChars: 8 }));
    dbg.event('Network.webSocketCreated', {
      requestId: 'w1',
      url: 'ws://localhost:3000/socket?token=t',
    });
    dbg.event('Network.webSocketHandshakeResponseReceived', {
      requestId: 'w1',
      response: { status: 101, statusText: 'Switching Protocols' },
    });
    dbg.event('Network.webSocketFrameSent', {
      requestId: 'w1',
      response: { opcode: 1, payloadData: 'hello world, long' },
    });
    dbg.event('Network.webSocketFrameReceived', {
      requestId: 'w1',
      response: { opcode: 2, payloadData: Buffer.from([1, 2, 3]).toString('base64') },
    });
    dbg.event('Network.webSocketFrameError', { requestId: 'w1', errorMessage: 'bad frame' });
    dbg.event('Network.webSocketClosed', { requestId: 'w1' });
    const records = recorder.query(1, 'websocket', { noMarkers: true }, 'human')!.records as any[];
    expect(records.map((r) => r.event)).toEqual([
      'created',
      'handshake',
      'frame',
      'frame',
      'error',
      'closed',
    ]);
    expect(records[1].detail).toBe('101 Switching Protocols');
    expect(records[2]).toMatchObject({
      direction: 'sent',
      opcode: 1,
      size: 17,
      preview: 'hello...',
      truncated: true,
      url: 'ws://localhost:3000/socket?token=t',
    });
    expect(records[3]).toMatchObject({
      direction: 'received',
      opcode: 2,
      size: 3,
      preview: '[binary frame, 3 bytes]',
    });
    expect(records[4].detail).toBe('bad frame');
    // The agent view masks the URL, not the payload.
    const agent = recorder.query(1, 'websocket', { noMarkers: true })!.records as any[];
    expect(agent[2].url).toBe(`ws://localhost:3000/socket?token=${encodeURIComponent(MASK)}`);
    expect(agent[2].preview).toBe('hello...');
  });
});

describe('child targets', () => {
  it('enables capture on auto-attached children and labels their records', async () => {
    const { recorder, dbg } = setup();
    dbg.event('Target.attachedToTarget', {
      sessionId: 'S1',
      targetInfo: { targetId: 't1', type: 'service_worker', url: 'http://localhost:3000/sw.js' },
      waitingForDebugger: true,
    });
    const child = dbg.commands.filter((c) => c.sessionId === 'S1').map((c) => c.method);
    expect(child).toEqual([
      'Runtime.enable',
      'Network.enable',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ]);
    dbg.event(
      'Runtime.consoleAPICalled',
      { type: 'log', args: [{ type: 'string', value: 'sw hi' }] },
      'S1',
    );
    request(dbg, 'r1', 'http://localhost:3000/from-sw', {}, 'S1');
    // Same request id from the page is a different request.
    request(dbg, 'r1', 'http://localhost:3000/from-page');
    respond(dbg, 'r1', 200, {}, 'S1');
    finish(dbg, 'r1', 'S1');
    const [log] = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(log.target).toEqual({
      sessionId: 'S1',
      type: 'service_worker',
      url: 'http://localhost:3000/sw.js',
    });
    const [fromSw, fromPage] = network(recorder);
    expect(fromSw).toMatchObject({
      url: 'http://localhost:3000/from-sw',
      state: 'finished',
      target: { sessionId: 'S1' },
    });
    expect(fromPage).toMatchObject({ url: 'http://localhost:3000/from-page', state: 'pending' });

    dbg.responses['Network.getResponseBody'] = () => ({
      body: '{"ok":true}',
      base64Encoded: false,
    });
    await recorder.getBody(1, fromSw.id);
    expect(dbg.sent('Network.getResponseBody')[0].sessionId).toBe('S1');

    dbg.event('Target.detachedFromTarget', { sessionId: 'S1' });
    dbg.event('Runtime.consoleAPICalled', { type: 'log', args: [] }, 'S1');
    const after = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(after[1].target.type).toBe('unknown');
  });
});

describe('buffer limits', () => {
  it('keeps at most maxEntries and counts what it dropped', () => {
    const { recorder, dbg } = setup(
      limitsWith({}, { console: { maxEntries: 3, maxBytes: 1_000_000 } }),
    );
    for (let i = 0; i < 5; i++) {
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: `m${i}` }],
      });
    }
    const res = recorder.query(1, 'console')!;
    expect(res.records.map((r: any) => r.text)).toEqual(['m2', 'm3', 'm4']);
    expect(res.dropped).toBe(2);
  });

  it('keeps the buffer under maxBytes', () => {
    const { recorder, dbg } = setup(
      limitsWith({}, { console: { maxEntries: 1000, maxBytes: 2000 } }),
    );
    for (let i = 0; i < 20; i++) {
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: 'x'.repeat(300) }],
      });
    }
    const stats = recorder.stats().perTab[1].console;
    expect(stats.bytes).toBeLessThanOrEqual(2000);
    expect(stats.entries).toBeGreaterThan(0);
    expect(stats.dropped).toBe(20 - stats.entries);
  });

  it('bounds all tabs together, dropping from the fullest buffer first', () => {
    const recorder = createCaptureRecorder({ limits: limitsWith({ maxTotalBytes: 6000 }) });
    const a = new FakeWebContents();
    const b = new FakeWebContents();
    recorder.addTab(1, a);
    recorder.addTab(2, b);
    for (let i = 0; i < 30; i++) {
      a.debugger.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: 'a'.repeat(300) }],
      });
    }
    b.debugger.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'b' }],
    });
    const stats = recorder.stats();
    expect(stats.totalBytes).toBeLessThanOrEqual(6000);
    expect(stats.perTab[1].console.dropped).toBeGreaterThan(0);
    expect(stats.perTab[2].console.entries).toBe(1);
  });

  it('never routes events to a request evicted during its own insertion', () => {
    const { recorder, dbg } = setup(limitsWith({ maxTotalBytes: 400 }));
    for (let i = 0; i < 5; i++) {
      request(dbg, `r${i}`, `http://localhost:3000/${'x'.repeat(200)}`);
      expect(recorder.stats().perTab[1].network).toMatchObject({ entries: 0, bytes: 0 });
      dbg.event('Network.requestWillBeSentExtraInfo', {
        requestId: `r${i}`,
        headers: { Cookie: 'a=1' },
      });
      respond(dbg, `r${i}`);
      finish(dbg, `r${i}`);
      const stats = recorder.stats();
      expect(stats.perTab[1].network).toMatchObject({ entries: 0, bytes: 0 });
      expect(stats.totalBytes).toBeLessThanOrEqual(400);
    }
    expect(recorder.getRequest(1, 'r0')).toBeNull();
  });

  it('does not keep ExtraInfo that arrives for requests already dropped', () => {
    const { recorder, dbg } = setup(limitsWith({ maxTotalBytes: 400 }));
    const big = { 'X-Big': 'x'.repeat(4000) };
    for (let i = 0; i < 100; i++) {
      request(dbg, `r${i}`, `http://localhost:3000/${'x'.repeat(200)}`);
      dbg.event('Network.requestWillBeSentExtraInfo', { requestId: `r${i}`, headers: big });
      dbg.event('Network.responseReceivedExtraInfo', { requestId: `r${i}`, headers: big });
    }
    const stats = recorder.stats();
    // Only the keys of the dropped requests are kept, not their headers.
    expect(stats.sideBytes[1]).toBeLessThan(100 * 20);
    expect(stats.totalBytes).toBe(stats.sideBytes[1]);
  });

  it('bounds ExtraInfo waiting for its request and counts it in the total budget', () => {
    const { recorder, dbg } = setup(limitsWith({ maxTotalBytes: 50_000 }));
    // About 2 KB each (text and argument), so 20 fit.
    for (let i = 0; i < 20; i++) {
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: 'c'.repeat(1000) }],
      });
    }
    expect(recorder.stats().perTab[1].console.dropped).toBe(0);
    for (let i = 0; i < 3; i++) {
      dbg.event('Network.requestWillBeSentExtraInfo', {
        requestId: `early${i}`,
        headers: { 'X-Big': 'x'.repeat(4000) },
      });
    }
    let stats = recorder.stats();
    expect(stats.sideBytes[1]).toBeGreaterThan(12_000);
    expect(stats.totalBytes).toBeLessThanOrEqual(50_000);
    expect(stats.perTab[1].console.dropped).toBeGreaterThan(0);
    // Far more than the side store holds: its own cap applies.
    for (let i = 0; i < 1000; i++) {
      dbg.event('Network.requestWillBeSentExtraInfo', {
        requestId: `flood${i}`,
        headers: { 'X-Big': 'x'.repeat(4000) },
      });
    }
    stats = recorder.stats();
    expect(stats.sideBytes[1]).toBeLessThanOrEqual(SIDE_LIMITS.pendingExtra.maxBytes + 1000);
    // The early ExtraInfo still reaches its request when it comes.
    request(dbg, 'flood999', 'http://localhost:3000/late');
    expect(recorder.getRequest(1, 'flood999', 'human')!.requestHeaders['X-Big']).toHaveLength(4000);
  });

  it('measures a request with the hop data kept for it', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { 'X-Big': 'x'.repeat(4000) },
    });
    const rec = recorder.getRequest(1, 'r1', 'human')!;
    // The record holds the merged headers and the hops hold them again.
    expect(recorder.stats().perTab[1].network.bytes).toBeGreaterThan(
      JSON.stringify(rec).length + 4000,
    );
  });

  it('lets go of exception and request records once their buffer drops them', () => {
    const { recorder, dbg } = setup(
      limitsWith({}, { exceptions: { maxEntries: 2, maxBytes: 1_000_000 } }),
    );
    const reject = (id: number) =>
      dbg.event('Runtime.exceptionThrown', {
        exceptionDetails: { exceptionId: id, text: 'Uncaught (in promise)' },
      });
    for (let id = 1; id <= 5; id++) reject(id);
    // Only the two exceptions still in the buffer are indexed.
    expect(recorder.stats().indexed[1].exceptionIds).toBe(2);
    request(dbg, 'r1', 'http://localhost:3000/a');
    request(dbg, 'r2', 'http://localhost:3000/b');
    expect(recorder.stats().indexed[1]).toEqual({ requests: 2, exceptionIds: 2 });
    recorder.clear(1, 'exceptions');
    expect(recorder.stats().indexed[1]).toEqual({ requests: 2, exceptionIds: 0 });
    recorder.clear(1);
    expect(recorder.stats().indexed[1]).toEqual({ requests: 0, exceptionIds: 0 });
  });

  it('drops the exception index on clear, so a later revoke finds nothing', () => {
    const { recorder, dbg } = setup();
    dbg.event('Runtime.exceptionThrown', {
      exceptionDetails: { exceptionId: 7, text: 'Uncaught', url: 'http://localhost/' },
    });
    recorder.clear(1);
    expect(recorder.stats()).toMatchObject({ indexed: { 1: { exceptionIds: 0 } }, totalBytes: 0 });
    dbg.event('Runtime.exceptionRevoked', { exceptionId: 7 });
    expect(recorder.stats().totalBytes).toBe(0);
  });

  it('caps every string a record keeps, including stack frames', () => {
    const { recorder, dbg } = setup();
    const huge = 'u'.repeat(1_000_000);
    dbg.event('Runtime.exceptionThrown', {
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        stackTrace: {
          callFrames: [
            { functionName: huge, url: `http://x/${huge}`, lineNumber: 0, columnNumber: 0 },
          ],
        },
      },
    });
    const [rec] = recorder.query(1, 'exceptions', { noMarkers: true }, 'human')!.records as any[];
    expect(rec.stack[0].url.length).toBeLessThanOrEqual(4096);
    expect(rec.stack[0].functionName.length).toBeLessThanOrEqual(4096);
    expect(recorder.stats().perTab[1].exceptions.bytes).toBeLessThan(10_000);
  });

  it('keeps byte accounting right when an evicted exception is revoked', () => {
    const { recorder, dbg } = setup(
      limitsWith({}, { exceptions: { maxEntries: 1, maxBytes: 1_000_000 } }),
    );
    const reject = (id: number) =>
      dbg.event('Runtime.exceptionThrown', {
        exceptionDetails: { exceptionId: id, text: 'Uncaught (in promise)' },
      });
    reject(1);
    reject(2);
    const before = recorder.stats().perTab[1].exceptions;
    dbg.event('Runtime.exceptionRevoked', { exceptionId: 1 });
    expect(recorder.stats().perTab[1].exceptions).toEqual(before);
    dbg.event('Runtime.exceptionRevoked', { exceptionId: 2 });
    const [kept] = recorder.query(1, 'exceptions', { noMarkers: true })!.records as any[];
    expect(kept.handledLater).toBe(true);
    expect(recorder.stats().perTab[1].exceptions.entries).toBe(1);
  });

  it('drops a network record from routing once it is evicted, without breaking later events', () => {
    const { recorder, dbg } = setup(
      limitsWith({}, { network: { maxEntries: 1, maxBytes: 1_000_000 } }),
    );
    request(dbg, 'r1', 'http://localhost:3000/a');
    request(dbg, 'r2', 'http://localhost:3000/b');
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    const res = recorder.query(1, 'network')!;
    expect(res.records.map((r: any) => r.requestId)).toEqual(['r2']);
    expect(res.dropped).toBe(1);
  });
});

describe('queries', () => {
  function populate() {
    const s = setup();
    const { dbg } = s;
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'hello' }],
    });
    dbg.event('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'Boom happened' }],
    });
    request(dbg, 'r1', 'http://localhost:3000/api/users');
    respond(dbg, 'r1', 200);
    finish(dbg, 'r1');
    request(dbg, 'r2', 'http://localhost:3000/api/missing');
    respond(dbg, 'r2', 404);
    finish(dbg, 'r2');
    request(dbg, 'r3', 'http://localhost:3000/img.png', { type: 'Image' });
    dbg.event('Network.loadingFailed', { requestId: 'r3', errorText: 'net::ERR_FAILED' });
    return s;
  }

  it('filters console records by level and text', () => {
    const { recorder } = populate();
    expect(
      recorder
        .query(1, 'console', { level: ['error'], noMarkers: true })!
        .records.map((r: any) => r.text),
    ).toEqual(['Boom happened']);
    expect(recorder.query(1, 'console', { text: 'BOOM' })!.records).toHaveLength(1);
  });

  it('filters network records by status class, failure, URL and resource type', () => {
    const { recorder } = populate();
    const ids = (q: object) =>
      recorder.query(1, 'network', q)!.records.map((r: any) => r.requestId);
    expect(ids({ statusClass: [4] })).toEqual(['r2']);
    expect(ids({ statusClass: [2, 'failed'] })).toEqual(['r1', 'r3']);
    expect(ids({ url: '/API/' })).toEqual(['r1', 'r2']);
    expect(ids({ resourceType: ['image'] })).toEqual(['r3']);
  });

  it('returns records since an id across buffers, and the newest ones under a limit', () => {
    const { recorder, dbg } = populate();
    const lastId = recorder.latestId();
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'later' }],
    });
    request(dbg, 'r4', 'http://localhost:3000/later');
    expect(
      recorder.query(1, 'console', { sinceId: lastId })!.records.map((r: any) => r.text),
    ).toEqual(['later']);
    expect(
      recorder.query(1, 'network', { sinceId: lastId })!.records.map((r: any) => r.requestId),
    ).toEqual(['r4']);
    const limited = recorder.query(1, 'network', { limit: 2 })!;
    expect(limited.records.map((r: any) => r.requestId)).toEqual(['r3', 'r4']);
    expect(limited.cut).toBe(true);
  });

  it('gets one request by record id or request id, and null for an unknown tab', () => {
    const { recorder } = populate();
    const byRequest = recorder.getRequest(1, 'r2')!;
    expect(byRequest.status).toBe(404);
    expect(recorder.getRequest(1, byRequest.id)!.requestId).toBe('r2');
    expect(recorder.getRequest(1, 'nope')).toBeNull();
    expect(recorder.query(99, 'console')).toBeNull();
  });

  it('reports new records to subscribers in the agent view', () => {
    const { recorder, dbg } = setup();
    const seen: any[] = [];
    const off = recorder.subscribe((e) => seen.push(e));
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Authorization: 'Bearer t' },
    });
    request(dbg, 'r1', 'http://localhost:3000/a');
    off();
    request(dbg, 'r2', 'http://localhost:3000/b');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tabId: 1, buffer: 'network' });
    expect(seen[0].record.requestHeaders.Authorization).toBe(`Bearer ${MASK}`);
  });
});

describe('masking', () => {
  function withSecrets() {
    const s = setup();
    s.dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Authorization: 'Bearer secret', Cookie: 'sid=abc; theme=dark', 'x-api-key': 'k' },
    });
    request(s.dbg, 'r1', 'http://localhost:3000/api?access_token=t&page=1');
    s.dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'Set-Cookie': 'sid=new; HttpOnly' },
    });
    respond(s.dbg, 'r1');
    return s;
  }

  it('masks credentials in what the agent reads by default', () => {
    const { recorder } = withSecrets();
    const [rec] = network(recorder, 'agent');
    expect(rec.requestHeaders).toMatchObject({
      Authorization: `Bearer ${MASK}`,
      Cookie: `sid=${MASK}; theme=${MASK}`,
      'x-api-key': MASK,
    });
    expect(rec.responseHeaders['Set-Cookie']).toBe(`sid=${MASK}; HttpOnly`);
    expect(rec.url).toBe(
      `http://localhost:3000/api?access_token=${encodeURIComponent(MASK)}&page=1`,
    );
    expect(recorder.getRequest(1, 'r1')!.requestHeaders.Authorization).toBe(`Bearer ${MASK}`);
    expect(recorder.isMasked('http://localhost:3000')).toBe(true);
  });

  it('keeps the values for the human view and when masking is off for the site', async () => {
    const { recorder, masking } = withSecrets();
    expect(network(recorder, 'human')[0].requestHeaders.Authorization).toBe('Bearer secret');
    await masking.unmask('http://localhost:3000');
    expect(network(recorder, 'agent')[0].requestHeaders.Authorization).toBe('Bearer secret');
    expect(recorder.getRequest(1, 'r1')!.requestHeaders.Authorization).toBe('Bearer secret');
    expect(recorder.isMasked('http://localhost:3000')).toBe(false);
    await masking.mask('http://localhost:3000');
    expect(network(recorder, 'agent')[0].requestHeaders.Authorization).toBe(`Bearer ${MASK}`);
    expect(network(recorder, 'human')[0].requestHeaders.Authorization).toBe('Bearer secret');
  });

  it('follows the setting at read time, for records captured before and after it changed', async () => {
    const { recorder, masking, dbg } = withSecrets();
    await masking.unmask('http://localhost:3000');
    // Captured while unmasked, then masked again: hidden on the next read.
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r2',
      headers: { Authorization: 'Bearer later' },
    });
    request(dbg, 'r2', 'http://localhost:3000/me');
    expect(network(recorder, 'agent')[1].requestHeaders.Authorization).toBe('Bearer later');
    await masking.resetAll();
    const agent = network(recorder, 'agent');
    expect(agent.map((r) => r.requestHeaders.Authorization)).toEqual([
      `Bearer ${MASK}`,
      `Bearer ${MASK}`,
    ]);
  });

  it('treats another port and a subdomain as different sites', async () => {
    const { recorder, masking, dbg } = setup();
    await masking.unmask('http://localhost:3000');
    for (const [id, url] of [
      ['a', 'http://localhost:3000/x'],
      ['b', 'http://localhost:5173/x'],
      ['c', 'https://localhost:3000/x'],
      ['d', 'http://app.localhost:3000/x'],
    ]) {
      dbg.event('Network.requestWillBeSentExtraInfo', {
        requestId: id,
        headers: { Authorization: 'Bearer s' },
      });
      request(dbg, id, url);
    }
    expect(network(recorder, 'agent').map((r) => r.requestHeaders.Authorization)).toEqual([
      'Bearer s',
      `Bearer ${MASK}`,
      `Bearer ${MASK}`,
      `Bearer ${MASK}`,
    ]);
  });

  it('masks loopback sites unless the person turned masking off', () => {
    const recorder = createCaptureRecorder();
    for (const site of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:5173']) {
      expect(recorder.isMasked(site)).toBe(true);
    }
  });

  it('has no way to change masking: only the person can, from the toolbar', () => {
    const { recorder } = setup();
    const names = Object.keys(recorder);
    expect(names).toContain('isMasked');
    expect(names.filter((n) => /mask/i.test(n))).toEqual(['isMasked']);
  });

  it('keeps another site masked in a redirect to an unmasked site', async () => {
    const { recorder, masking, dbg } = setup();
    await masking.unmask('http://localhost:3000');
    request(dbg, 'r1', 'https://auth.example.com/login?code=abc');
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'authsid=SECRET' },
    });
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: {
        'Set-Cookie': 'authsid=SECRET; HttpOnly',
        Location: 'http://localhost:3000/cb?code=abc',
      },
    });
    request(dbg, 'r1', 'http://localhost:3000/cb?code=abc', {
      redirectResponse: { status: 302, headers: {} },
    });
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'local=1' },
    });
    const [rec] = network(recorder, 'agent');
    expect(rec.url).toBe('http://localhost:3000/cb?code=abc');
    expect(rec.requestHeaders.Cookie).toBe('local=1');
    expect(rec.redirects[0].url).toBe(
      `https://auth.example.com/login?code=${encodeURIComponent(MASK)}`,
    );
    expect(rec.redirects[0].responseHeaders['Set-Cookie']).toBe(`authsid=${MASK}; HttpOnly`);
    expect(rec.redirects[0].responseHeaders.Location).toBe('http://localhost:3000/cb?code=abc');
  });

  it('keeps a late redirect ExtraInfo on its own hop, masked for its own site', async () => {
    const { recorder, masking, dbg } = setup();
    await masking.unmask('https://local.test');
    request(dbg, 'r1', 'https://auth.test/login');
    // The next hop starts before either ExtraInfo of the first hop arrives.
    request(dbg, 'r1', 'https://local.test/home', {
      redirectResponse: { status: 302, headers: { Location: 'https://local.test/home' } },
      redirectHasExtraInfo: true,
    });
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'auth=A' },
    });
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'Set-Cookie': 'authsid=AUTHSECRET' },
    });
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'local=L' },
    });
    respond(dbg, 'r1', 200, { headers: { 'Content-Type': 'text/html' } }, undefined);
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'Set-Cookie': 'localsid=LOCAL' },
    });
    finish(dbg, 'r1');
    const human = network(recorder, 'human')[0];
    expect(human.redirects[0].responseHeaders['Set-Cookie']).toBe('authsid=AUTHSECRET');
    expect(human.requestHeaders.Cookie).toBe('local=L');
    expect(human.responseHeaders['Set-Cookie']).toBe('localsid=LOCAL');
    const agent = network(recorder, 'agent')[0];
    expect(agent.responseHeaders['Set-Cookie']).toBe('localsid=LOCAL');
    expect(agent.redirects[0].responseHeaders['Set-Cookie']).toBe(`authsid=${MASK}`);
    expect(JSON.stringify(agent)).not.toContain('AUTHSECRET');
  });

  it('applies response ExtraInfo only to responses that have one', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    request(dbg, 'r1', 'http://localhost:3000/b', {
      redirectResponse: { status: 307, headers: { 'X-Hop': 'a' } },
      redirectHasExtraInfo: false,
    });
    dbg.event('Network.responseReceivedExtraInfo', { requestId: 'r1', headers: { 'X-Raw': 'b' } });
    dbg.event('Network.responseReceived', {
      requestId: 'r1',
      hasExtraInfo: true,
      response: { status: 200, headers: { 'X-Final': 'b' } },
    });
    const [rec] = network(recorder);
    expect(rec.redirects[0].responseHeaders).toEqual({ 'X-Hop': 'a' });
    expect(rec.responseHeaders).toEqual({ 'X-Final': 'b', 'X-Raw': 'b' });
  });

  it('gives no ExtraInfo to a hop that has none', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    request(dbg, 'r1', 'http://localhost:3000/b', {
      redirectResponse: { status: 307, headers: {} },
      redirectHasExtraInfo: false,
    });
    dbg.event('Network.requestWillBeSentExtraInfo', {
      requestId: 'r1',
      headers: { Cookie: 'b=1', 'X-Final': 'yes' },
    });
    const [rec] = network(recorder);
    expect(rec.requestHeaders).toMatchObject({ Cookie: 'b=1', 'X-Final': 'yes' });
    expect(rec.redirects[0].url).toBe('http://localhost:3000/a');
  });

  it('keeps the status and headers of a response seen only through ExtraInfo', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'https://api.example.com/data');
    dbg.event('Network.requestWillBeSentExtraInfo', { requestId: 'r1', headers: {} });
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      statusCode: 403,
      headers: { 'x-diagnostic': 'origin not allowed', 'set-cookie': 'sid=S' },
    });
    dbg.event('Network.loadingFailed', {
      requestId: 'r1',
      errorText: 'net::ERR_FAILED',
      corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
    });
    const [rec] = network(recorder);
    expect(rec).toMatchObject({
      state: 'failed',
      status: 403,
      responseHeaders: { 'x-diagnostic': 'origin not allowed', 'set-cookie': 'sid=S' },
      failure: { corsError: 'MissingAllowOriginHeader' },
    });
    expect(network(recorder, 'agent')[0].responseHeaders['set-cookie']).toBe(`sid=${MASK}`);
  });

  it('shows a redirect response from ExtraInfo until the next hop starts, then moves it there', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    dbg.event('Network.requestWillBeSentExtraInfo', { requestId: 'r1', headers: {} });
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      statusCode: 302,
      headers: { location: '/b' },
    });
    expect(network(recorder)[0]).toMatchObject({
      status: 302,
      responseHeaders: { location: '/b' },
    });
    request(dbg, 'r1', 'http://localhost:3000/b', {
      redirectResponse: { status: 302, headers: { Location: '/b' } },
      redirectHasExtraInfo: true,
    });
    const [rec] = network(recorder);
    expect(rec.status).toBeNull();
    expect(rec.responseHeaders).toEqual({});
    expect(rec.redirects[0]).toMatchObject({ status: 302, responseHeaders: { location: '/b' } });
  });

  it('takes ExtraInfo that arrives after the request finished', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    dbg.event('Network.responseReceivedExtraInfo', {
      requestId: 'r1',
      headers: { 'set-cookie': 's=1' },
    });
    expect(network(recorder)[0].responseHeaders['set-cookie']).toBe('s=1');
  });

  it('masks the :path pseudo-header unless the request site is unmasked', async () => {
    const { recorder, masking, dbg } = setup();
    const raw = { ':method': 'GET', ':path': '/callback?code=TEST_SECRET', ':scheme': 'https' };
    request(dbg, 'r1', 'https://auth.example.com/callback?code=TEST_SECRET');
    dbg.event('Network.requestWillBeSentExtraInfo', { requestId: 'r1', headers: raw });
    request(dbg, 'r2', 'http://localhost:3000/callback?code=TEST_SECRET');
    dbg.event('Network.requestWillBeSentExtraInfo', { requestId: 'r2', headers: raw });
    await masking.unmask('http://localhost:3000');
    const [masked, unmasked] = network(recorder, 'agent');
    expect(masked.url).toBe(`https://auth.example.com/callback?code=${encodeURIComponent(MASK)}`);
    expect(masked.requestHeaders[':path']).toBe(`/callback?code=${encodeURIComponent(MASK)}`);
    expect(JSON.stringify(masked)).not.toContain('TEST_SECRET');
    expect(unmasked.requestHeaders[':path']).toBe('/callback?code=TEST_SECRET');
  });

  it('masks a code in a Location header in what the agent reads', () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'https://example.com/authorize');
    respond(dbg, 'r1', 302, {
      headers: {
        Location: '/callback?code=SECRET&state=s',
        Referer: 'https://example.com/?token=t',
      },
    });
    const [rec] = network(recorder, 'agent');
    const m = encodeURIComponent(MASK);
    expect(rec.responseHeaders.Location).toBe(`/callback?code=${m}&state=s`);
    expect(rec.responseHeaders.Referer).toBe(`https://example.com/?token=${m}`);
    expect(network(recorder, 'human')[0].responseHeaders.Location).toBe(
      '/callback?code=SECRET&state=s',
    );
  });
});

describe('bodies on demand', () => {
  function withRequest(mimeType = 'application/json') {
    const s = setup(limitsWith({ maxBodyBytes: 16 }));
    request(s.dbg, 'r1', 'http://localhost:3000/data');
    respond(s.dbg, 'r1', 200, { mimeType });
    finish(s.dbg, 'r1');
    return s;
  }

  it('returns a text body under the cap as is', async () => {
    const { recorder, dbg } = withRequest();
    dbg.responses['Network.getResponseBody'] = () => ({
      body: '{"ok":true}',
      base64Encoded: false,
    });
    expect(await recorder.getBody(1, 'r1')).toEqual({
      status: 'ok',
      body: '{"ok":true}',
      mimeType: 'application/json',
      size: 11,
      truncated: false,
    });
  });

  it('cuts a long body to the cap and says how much was shown', async () => {
    const { recorder, dbg } = withRequest();
    dbg.responses['Network.getResponseBody'] = () => ({
      body: 'x'.repeat(100),
      base64Encoded: false,
    });
    const res = await recorder.getBody(1, 'r1');
    expect(res).toMatchObject({ status: 'ok', size: 100, truncated: true });
    expect((res as any).body).toBe(
      `${'x'.repeat(16)}\n[truncated: showing the first 16 of 100 bytes]`,
    );
    const wider = await recorder.getBody(1, 'r1', { maxBytes: 200 });
    expect(wider).toMatchObject({ truncated: false, size: 100 });
  });

  it('does not split a multi-byte character at the cap', async () => {
    const { recorder, dbg } = withRequest('text/plain');
    dbg.responses['Network.getResponseBody'] = () => ({
      body: `${'a'.repeat(15)}é and more`,
      base64Encoded: false,
    });
    const res = (await recorder.getBody(1, 'r1')) as any;
    expect(res.body.startsWith(`${'a'.repeat(15)}\n[truncated: showing the first 15 of`)).toBe(
      true,
    );
  });

  it('decodes base64 text and describes binary content instead of returning it', async () => {
    const text = withRequest('application/json');
    text.dbg.responses['Network.getResponseBody'] = () => ({
      body: Buffer.from('{"a":1}').toString('base64'),
      base64Encoded: true,
    });
    expect(await text.recorder.getBody(1, 'r1')).toMatchObject({ status: 'ok', body: '{"a":1}' });

    const bin = withRequest('image/png');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0xff, 0xfe]);
    bin.dbg.responses['Network.getResponseBody'] = () => ({
      body: png.toString('base64'),
      base64Encoded: true,
    });
    const res = await bin.recorder.getBody(1, 'r1');
    expect(res).toEqual({
      status: 'binary',
      mimeType: 'image/png',
      size: 9,
      notice: 'Binary body (image/png, 9 bytes) not shown.',
    });
    const withBytes = await bin.recorder.getBody(1, 'r1', { includeBinary: true, maxBytes: 4 });
    expect(withBytes).toMatchObject({
      status: 'binary',
      base64: png.subarray(0, 4).toString('base64'),
      truncated: true,
    });
  });

  it('fetches request post data from the right request', async () => {
    const { recorder, dbg } = setup();
    request(dbg, 'r1', 'http://localhost:3000/form', {
      request: {
        url: 'http://localhost:3000/form',
        method: 'POST',
        hasPostData: true,
        headers: { 'Content-Type': 'application/json' },
      },
    });
    dbg.responses['Network.getRequestPostData'] = (p) => ({ postData: `{"id":"${p.requestId}"}` });
    expect(await recorder.getBody(1, 'r1', { part: 'request' })).toMatchObject({
      status: 'ok',
      body: '{"id":"r1"}',
    });
    request(dbg, 'r2', 'http://localhost:3000/get');
    expect(await recorder.getBody(1, 'r2', { part: 'request' })).toMatchObject({
      status: 'unavailable',
      reason: 'no-body',
    });
  });

  it('says why a body is unavailable', async () => {
    const { recorder, dbg } = setup();
    expect(await recorder.getBody(1, 'nope')).toMatchObject({
      status: 'unavailable',
      reason: 'unknown-request',
    });
    expect(await recorder.getBody(7, 'r1')).toMatchObject({
      status: 'unavailable',
      reason: 'unknown-request',
    });
    request(dbg, 'r1', 'http://localhost:3000/slow');
    expect(await recorder.getBody(1, 'r1')).toMatchObject({ reason: 'pending' });
    request(dbg, 'r2', 'http://localhost:3000/bad');
    dbg.event('Network.loadingFailed', { requestId: 'r2', errorText: 'net::ERR_FAILED' });
    expect(await recorder.getBody(1, 'r2')).toMatchObject({ reason: 'failed' });
    request(dbg, 'r3', 'http://localhost:3000/moved');
    respond(dbg, 'r3', 304);
    finish(dbg, 'r3');
    expect(await recorder.getBody(1, 'r3')).toMatchObject({ reason: 'no-body' });

    request(dbg, 'r4', 'http://localhost:3000/old');
    respond(dbg, 'r4');
    finish(dbg, 'r4');
    dbg.responses['Network.getResponseBody'] = () => {
      throw new Error('No resource with given identifier found');
    };
    expect(await recorder.getBody(1, 'r4')).toMatchObject({ reason: 'evicted' });
  });

  it('reports navigated when the page moved on since the request', async () => {
    const { recorder, dbg, wc } = setup();
    request(dbg, 'r1', 'http://localhost:3000/a');
    respond(dbg, 'r1');
    finish(dbg, 'r1');
    wc.navigate('http://localhost:3000/next');
    dbg.responses['Network.getResponseBody'] = () => {
      throw new Error('No resource with given identifier found');
    };
    expect(await recorder.getBody(1, 'r1')).toMatchObject({
      status: 'unavailable',
      reason: 'navigated',
    });
  });
});

describe('navigations', () => {
  it('records navigations and marks the boundary in every other buffer, keeping what came before', () => {
    const { recorder, dbg, wc } = setup();
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'before' }],
    });
    request(dbg, 'r1', 'http://localhost:3000/a');
    wc.navigate('http://localhost:3000/next', 200);
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'after' }],
    });
    const console = recorder.query(1, 'console')!.records as any[];
    expect(console.map((r) => (r.kind === 'marker' ? `|${r.marker}:${r.url}` : r.text))).toEqual([
      'before',
      '|navigation:http://localhost:3000/next',
      'after',
    ]);
    for (const b of ['exceptions', 'network', 'websocket'] as const) {
      expect(recorder.query(1, b)!.records.some((r: any) => r.marker === 'navigation')).toBe(true);
    }
    expect(recorder.query(1, 'navigations')!.records).toEqual([
      expect.objectContaining({
        kind: 'navigation',
        url: 'http://localhost:3000/next',
        sameDocument: false,
        status: 200,
      }),
    ]);
  });

  it('records same-document navigations without boundary markers, and ignores subframes', () => {
    const { recorder, wc } = setup();
    wc.emit('did-navigate-in-page', {}, 'http://localhost:3000/#/users', true);
    wc.emit('did-navigate-in-page', {}, 'http://localhost:3000/frame#x', false);
    expect(recorder.query(1, 'navigations')!.records).toEqual([
      expect.objectContaining({
        url: 'http://localhost:3000/#/users',
        sameDocument: true,
        status: null,
      }),
    ]);
    expect(recorder.query(1, 'console')!.records).toHaveLength(0);
  });
});

describe('clearing', () => {
  it('clears one buffer or all of them on demand, and everything when the tab closes', () => {
    const { recorder, dbg, wc } = setup(
      limitsWith({}, { console: { maxEntries: 1, maxBytes: 1_000_000 } }),
    );
    dbg.event('Runtime.consoleAPICalled', { type: 'log', args: [] });
    dbg.event('Runtime.consoleAPICalled', { type: 'log', args: [] });
    request(dbg, 'r1', 'http://localhost:3000/a');
    expect(recorder.clear(1, 'console')).toBe(true);
    expect(recorder.query(1, 'console')).toMatchObject({ records: [], dropped: 0 });
    expect(recorder.query(1, 'network')!.records).toHaveLength(1);
    recorder.clear(1);
    expect(recorder.query(1, 'network')!.records).toHaveLength(0);
    // A response for a cleared request is ignored.
    respond(dbg, 'r1');
    expect(recorder.query(1, 'network')!.records).toHaveLength(0);

    expect(() => wc.destroy()).not.toThrow();
    expect(recorder.query(1, 'console')).toBeNull();
    expect(recorder.attachState(1)).toBeNull();
    expect(dbg.listenerCount('message')).toBe(0);
    expect(dbg.listenerCount('detach')).toBe(0);
    expect(wc.listenerCount('did-navigate')).toBe(0);
  });
});

describe('detach and reattach', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['Replaced with devtools', 'target crashed', 'canceled_by_user', ''])(
    'marks a gap when the debugger drops (%j), keeps the buffers and reattaches',
    (reason) => {
      const { recorder, dbg } = setup();
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: 'kept' }],
      });
      dbg.drop(reason);
      const state = recorder.attachState(1)!;
      expect(state).toMatchObject({ state: 'detached', reason: reason || 'unknown' });
      // Events while detached are not recorded.
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ type: 'string', value: 'lost' }],
      });
      vi.advanceTimersByTime(REATTACH_DELAYS_MS[0]);
      expect(recorder.attachState(1)?.state).toBe('recording');
      expect(dbg.sent('Runtime.enable')).toHaveLength(2);
      const console = recorder.query(1, 'console')!.records as any[];
      expect(
        console.map((r) => (r.kind === 'marker' ? `|${r.marker}:${r.reason}` : r.text)),
      ).toEqual(['kept', `|gap:${reason || 'unknown'}`, '|resumed:null']);
      for (const b of ['exceptions', 'network', 'websocket', 'navigations'] as const) {
        expect(recorder.query(1, b)!.records.map((r: any) => r.marker)).toEqual(['gap', 'resumed']);
      }
    },
  );

  it('keeps retrying with backoff while attach is refused, and reattaches when DevTools closes', () => {
    const { recorder, dbg, wc } = setup();
    dbg.attachError = new Error('Another debugger is already attached');
    dbg.drop('Replaced with devtools');
    for (const delay of [
      ...REATTACH_DELAYS_MS,
      REATTACH_DELAYS_MS[REATTACH_DELAYS_MS.length - 1],
    ]) {
      vi.advanceTimersByTime(delay);
      expect(recorder.attachState(1)?.state).toBe('detached');
    }
    const tries = dbg.attachCalls.length;
    expect(tries).toBe(1 + REATTACH_DELAYS_MS.length + 1);
    dbg.attachError = null;
    wc.emit('devtools-closed');
    expect(recorder.attachState(1)?.state).toBe('recording');
    // The pending retry no longer fires.
    vi.advanceTimersByTime(60_000);
    expect(dbg.attachCalls.length).toBe(tries + 1);
  });

  it('reattaches on the next navigation', () => {
    const { recorder, dbg, wc } = setup();
    dbg.attachError = new Error('busy');
    dbg.drop('target closed');
    dbg.attachError = null;
    wc.navigate('http://localhost:3000/again');
    expect(recorder.attachState(1)?.state).toBe('recording');
    expect(recorder.query(1, 'navigations', { noMarkers: true })!.records).toHaveLength(1);
  });

  it('pauses and resumes on request without treating its own detach as a drop', () => {
    const { recorder, dbg, wc } = setup();
    const states: string[] = [];
    recorder.onState((e) => states.push(e.attach.state));
    expect(recorder.pause(1)).toBe(true);
    expect(dbg.attached).toBe(false);
    expect(recorder.attachState(1)?.state).toBe('paused');
    dbg.event('Runtime.consoleAPICalled', { type: 'log', args: [] });
    wc.navigate('http://localhost:3000/private');
    vi.advanceTimersByTime(60_000);
    expect(recorder.attachState(1)?.state).toBe('paused');
    expect(recorder.query(1, 'console')!.records.map((r: any) => r.reason)).toEqual(['paused']);
    expect(recorder.query(1, 'navigations', { noMarkers: true })!.records).toHaveLength(0);
    expect(recorder.pause(1)).toBe(false);
    expect(recorder.resume(1)).toBe(true);
    expect(dbg.attached).toBe(true);
    expect(states).toEqual(['paused', 'recording']);
    expect(recorder.resume(1)).toBe(false);
  });

  it('waits for its own late detach event before reattaching on resume', () => {
    const { recorder, dbg } = setup();
    dbg.asyncDetach = true;
    recorder.pause(1);
    expect(recorder.resume(1)).toBe(true);
    // Not attached yet: attaching now would be closed by the late event.
    expect(dbg.attachCalls).toHaveLength(1);
    dbg.pendingDetach!();
    expect(dbg.attachCalls).toHaveLength(2);
    expect(dbg.attached).toBe(true);
    expect(recorder.attachState(1)?.state).toBe('recording');
    const markers = recorder
      .query(1, 'console')!
      .records.map((r: any) => `${r.marker}:${r.reason}`);
    expect(markers).toEqual(['gap:paused', 'resumed:null']);
  });

  it('resumes anyway when its own detach event never comes', () => {
    const { recorder, dbg } = setup();
    dbg.asyncDetach = true;
    recorder.pause(1);
    recorder.resume(1);
    vi.advanceTimersByTime(DETACH_WAIT_MS);
    expect(dbg.attached).toBe(true);
    expect(recorder.attachState(1)?.state).toBe('recording');
  });

  it('a pause and resume while the late event is pending ends paused when paused last', () => {
    const { recorder, dbg } = setup();
    dbg.asyncDetach = true;
    recorder.pause(1);
    recorder.resume(1);
    recorder.pause(1);
    dbg.pendingDetach?.();
    expect(dbg.attached).toBe(false);
    expect(recorder.attachState(1)?.state).toBe('paused');
  });

  it('waits the long delay after "target closed", so a closing tab is gone before a retry', () => {
    const { recorder, dbg, wc } = setup();
    dbg.drop('target closed');
    vi.advanceTimersByTime(REATTACH_DELAYS_MS[0]);
    expect(dbg.attachCalls).toHaveLength(1);
    wc.destroy();
    vi.advanceTimersByTime(60_000);
    expect(dbg.attachCalls).toHaveLength(1);
    expect(recorder.attachState(1)).toBeNull();
  });

  it('drops messages Chromium replays on resume, keeping the paused stretch empty', async () => {
    const { recorder, dbg, tick } = setup();
    const log = (text: string, timestamp: number) =>
      dbg.event('Runtime.consoleAPICalled', {
        type: 'log',
        timestamp,
        args: [{ type: 'string', value: text }],
      });
    tick(100);
    log('before pause', 1_000_100);
    tick(100);
    recorder.pause(1);
    tick(300);
    recorder.resume(1);
    // Runtime.enable and Log.enable replay stored messages after the resume.
    await Promise.resolve();
    log('before pause', 1_000_100);
    log('logged while paused', 1_000_300);
    dbg.event('Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        text: 'old browser message',
        timestamp: 1_000_250,
      },
    });
    dbg.event('Runtime.exceptionThrown', {
      timestamp: 1_000_350,
      exceptionDetails: {
        text: 'Uncaught',
        exception: { type: 'object', description: 'Error: old' },
      },
    });
    tick(100);
    log('after resume', 1_000_600);
    const texts = recorder
      .query(1, 'console', { noMarkers: true }, 'human')!
      .records.map((r: any) => r.text);
    expect(texts).toEqual(['before pause', 'after resume']);
    expect(recorder.query(1, 'exceptions', { noMarkers: true })!.records).toHaveLength(0);
  });

  it('keeps messages without a timestamp and ones a reattached child replays from this interval', () => {
    const { recorder, dbg, tick } = setup();
    tick(50);
    dbg.event('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'no ts' }],
    });
    // A worker that started after recording began, attached a moment later.
    dbg.event(
      'Runtime.consoleAPICalled',
      {
        type: 'log',
        timestamp: 1_000_010,
        args: [{ type: 'string', value: 'early worker' }],
      },
      'W1',
    );
    expect(recorder.query(1, 'console', { noMarkers: true })!.records).toHaveLength(2);
  });

  it('does not reattach once the tab is gone', () => {
    const { recorder, dbg, wc } = setup();
    dbg.drop('target closed');
    wc.destroy();
    vi.advanceTimersByTime(60_000);
    expect(dbg.attachCalls).toHaveLength(1);
    expect(recorder.attachState(1)).toBeNull();
  });

  it('starts detached and retries when the first attach fails', () => {
    const recorder = createCaptureRecorder();
    const wc = new FakeWebContents();
    wc.debugger.attachError = new Error('nope');
    recorder.addTab(1, wc);
    expect(recorder.attachState(1)?.state).toBe('detached');
    wc.debugger.attachError = null;
    vi.advanceTimersByTime(REATTACH_DELAYS_MS[0]);
    expect(recorder.attachState(1)?.state).toBe('recording');
  });
});

describe('robustness', () => {
  it('ignores malformed and unexpected events without throwing', () => {
    const { recorder, dbg } = setup();
    const junk: Array<[string, any]> = [
      ['Runtime.consoleAPICalled', null],
      ['Runtime.consoleAPICalled', { args: 'nope' }],
      ['Runtime.exceptionThrown', {}],
      ['Runtime.exceptionThrown', { exceptionDetails: 5 }],
      ['Log.entryAdded', { entry: null }],
      ['Network.requestWillBeSent', { requestId: 'x' }],
      ['Network.requestWillBeSent', { request: { url: 1 } }],
      ['Network.responseReceived', { requestId: 'x', response: null }],
      ['Network.loadingFinished', null],
      ['Network.webSocketFrameReceived', { requestId: 'w', response: 'x' }],
      ['Network.webSocketFrameSent', { requestId: 'w', response: { opcode: 1, payloadData: 42 } }],
      ['Target.attachedToTarget', { targetInfo: {} }],
      ['Target.detachedFromTarget', null],
      ['Some.unknownEvent', { a: 1 }],
    ];
    for (const [m, p] of junk) expect(() => dbg.event(m, p)).not.toThrow();
    expect(() => dbg.emit('message', {}, 42, {}, undefined)).not.toThrow();
    expect(() => dbg.emit('message', {}, 'Network.responseReceived', undefined)).not.toThrow();
    expect(recorder.attachState(1)?.state).toBe('recording');
  });

  it('survives a debugger whose sendCommand throws synchronously', () => {
    const recorder = createCaptureRecorder();
    const wc = new FakeWebContents();
    wc.debugger.sendCommand = () => {
      throw new Error('boom');
    };
    expect(() => recorder.addTab(1, wc)).not.toThrow();
    expect(recorder.attachState(1)?.state).toBe('recording');
  });

  it('dispose detaches every tab', () => {
    const { recorder, dbg } = setup();
    recorder.dispose();
    expect(dbg.attached).toBe(false);
    expect(recorder.attachState(1)).toBeNull();
  });
});

describe('provenance', () => {
  const consoleFrom = (dbg: any, executionContextId: number, text: string, sessionId?: string) =>
    dbg.event(
      'Runtime.consoleAPICalled',
      {
        type: 'log',
        args: [{ type: 'string', value: text }],
        executionContextId,
        timestamp: Date.now() + 60_000,
        stackTrace: {
          callFrames: [
            {
              functionName: 'log',
              url: 'https://app.example.test/shared.js',
              lineNumber: 0,
              columnNumber: 0,
            },
          ],
        },
      },
      sessionId,
    );

  it('records the origin of the context that logged, and keeps it after the frame goes', () => {
    const { recorder, dbg } = setup();
    dbg.event('Runtime.executionContextCreated', {
      context: { id: 1, origin: 'https://app.example.test', auxData: { frameId: 'main' } },
    });
    dbg.event('Runtime.executionContextCreated', {
      context: { id: 7, origin: 'https://blocked.example.test', auxData: { frameId: 'f' } },
    });
    consoleFrom(dbg, 7, 'from the iframe');
    consoleFrom(dbg, 1, 'from the page');
    consoleFrom(dbg, 99, 'from an unknown context');
    // The iframe is removed: its context goes, its message stays labelled.
    dbg.event('Runtime.executionContextDestroyed', { executionContextId: 7 });
    const recs = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(recs.map((r) => [r.text, r.contextOrigin])).toEqual([
      ['from the iframe', 'https://blocked.example.test'],
      ['from the page', 'https://app.example.test'],
      ['from an unknown context', null],
    ]);
    consoleFrom(dbg, 7, 'after it went');
    expect(
      (recorder.query(1, 'console', { noMarkers: true })!.records.at(-1) as any).contextOrigin,
    ).toBeNull();
  });

  it('keys contexts by session and forgets them on a clear or a detach', () => {
    const { recorder, dbg } = setup();
    dbg.event(
      'Runtime.executionContextCreated',
      { context: { id: 1, origin: 'https://worker.example.test' } },
      'worker-session',
    );
    consoleFrom(dbg, 1, 'main context 1');
    consoleFrom(dbg, 1, 'worker context 1', 'worker-session');
    dbg.event('Runtime.executionContextsCleared', {}, 'worker-session');
    consoleFrom(dbg, 1, 'after clear', 'worker-session');
    const recs = recorder.query(1, 'console', { noMarkers: true })!.records as any[];
    expect(recs.map((r) => r.contextOrigin)).toEqual([null, 'https://worker.example.test', null]);
    expect(recorder.stats().sideBytes[1]).toBe(0);
  });

  it('records the origin of a thrown exception and the document of a request', () => {
    const { recorder, dbg } = setup();
    dbg.event('Runtime.executionContextCreated', {
      context: { id: 3, origin: 'https://blocked.example.test' },
    });
    dbg.event('Runtime.exceptionThrown', {
      timestamp: Date.now() + 60_000,
      exceptionDetails: { exceptionId: 1, text: 'Uncaught Error: x', executionContextId: 3 },
    });
    const [exc] = recorder.query(1, 'exceptions', { noMarkers: true })!.records as any[];
    expect(exc.contextOrigin).toBe('https://blocked.example.test');
    request(dbg, 'r1', 'https://app.example.test/api', {
      documentURL: 'https://blocked.example.test/frame',
    });
    expect(network(recorder)[0].documentUrl).toBe('https://blocked.example.test/frame');
  });
});
