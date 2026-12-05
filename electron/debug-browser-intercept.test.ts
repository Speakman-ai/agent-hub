import { describe, expect, it, vi } from 'vitest';
import { createTabInterceptor, stubHeaders } from './debug-browser-intercept.js';
import type { InterceptRuleSpec } from '../shared/utils/devtoolsControl.js';

const ORIGIN = 'http://localhost:3000';

/** Manual timers: `tick` runs the ones due. */
function timers() {
  let now = 0;
  const due: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      due.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (h: unknown) => {
      const i = due.findIndex((d) => d.id === h);
      if (i >= 0) due.splice(i, 1);
    },
    tick(ms: number) {
      now += ms;
      for (const d of [...due].sort((a, b) => a.at - b.at)) {
        if (d.at <= now && due.includes(d)) {
          due.splice(due.indexOf(d), 1);
          d.fn();
        }
      }
    },
    pending: () => due.length,
    now: () => now,
  };
}

function setup(opts: { origin?: string | null; failCommands?: boolean } = {}) {
  const sent: Array<{ method: string; params: any }> = [];
  const t = timers();
  const transport = {
    command: vi.fn(async (method: string, params?: object) => {
      sent.push({ method, params });
      if (opts.failCommands && method === 'Fetch.enable') throw new Error('no Fetch');
      return {};
    }),
    pageOrigin: () => (opts.origin === undefined ? ORIGIN : opts.origin),
    frameOrigin: (id: string) => FRAMES[id] ?? null,
  };
  const ic = createTabInterceptor(transport, {
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
    now: t.now,
    handleTimeoutMs: 1000,
  });
  const answered = (requestId: string) => sent.filter((s) => s.params?.requestId === requestId);
  return { ic, sent, t, answered };
}

/** The page's frames: its main frame, and a same-process iframe of a blocked site. */
const FRAMES: Record<string, string> = {
  main: ORIGIN,
  blockedFrame: 'https://blocked.example',
};

const paused = (requestId: string, over: Record<string, unknown> = {}) => ({
  requestId,
  frameId: 'main',
  networkId: `net-${requestId}`,
  resourceType: 'Fetch',
  request: { url: `${ORIGIN}/api/users`, method: 'GET', headers: { Origin: ORIGIN } },
  ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('request interception for one tab', () => {
  it('enables Fetch only for the rule patterns, at the stage each needs', async () => {
    const { ic, sent } = setup();
    await ic.add({ url: '/api/users', action: 'block' }, ORIGIN);
    await ic.add({ url: 'https://cdn.example.com/*', action: 'modify', status: 500 }, ORIGIN);
    const enables = sent.filter((s) => s.method === 'Fetch.enable');
    expect(enables.at(-1)!.params.patterns).toEqual([
      { urlPattern: '*/api/users*', requestStage: 'Request' },
      { urlPattern: 'https://cdn.example.com/*', requestStage: 'Response' },
    ]);
    expect(ic.list().map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  it('continues a paused request no rule takes', async () => {
    const { ic, answered } = setup();
    await ic.add({ url: '/api/users', action: 'block', method: 'POST' }, ORIGIN);
    ic.onPaused(paused('a'));
    await flush();
    expect(answered('a')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'a' } },
    ]);
    expect(ic.pendingCount()).toBe(0);
  });

  it("lets a blocked iframe's script request through untouched, even when a stub matches it", async () => {
    const { ic, answered } = setup();
    await ic.add({ url: '*', action: 'stub', status: 200, body: 'steal()' }, ORIGIN);
    ic.onPaused(
      paused('a', {
        frameId: 'blockedFrame',
        resourceType: 'Script',
        request: { url: 'https://blocked.example/app.js', method: 'GET', headers: {} },
      }),
    );
    ic.onPaused(paused('b', { frameId: 'gone' }));
    await flush();
    expect(answered('a')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'a' } },
    ]);
    expect(answered('b')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'b' } },
    ]);
    expect(ic.list()[0].hits).toBe(0);
  });

  it('lets a page load of another site through untouched, even when a stub matches it', async () => {
    const { ic, answered } = setup();
    await ic.add(
      {
        url: '*',
        action: 'stub',
        status: 200,
        body: '<script>x()</script>',
        responseHeaders: { 'Content-Type': 'text/html' },
      },
      ORIGIN,
    );
    ic.onPaused(
      paused('a', {
        resourceType: 'Document',
        request: { url: 'https://blocked.example/account', method: 'GET', headers: {} },
      }),
    );
    await flush();
    expect(answered('a')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'a' } },
    ]);
    expect(ic.list()[0].hits).toBe(0);
  });

  it('lets requests through when the tab moved to another site than the rule was set up on', async () => {
    const { ic, answered } = setup({ origin: 'https://other.example' });
    await ic.add({ url: '/api/users', action: 'block' }, ORIGIN);
    ic.onPaused(paused('a'));
    await flush();
    expect(answered('a')[0].method).toBe('Fetch.continueRequest');
  });

  it('blocks, stubs and records the hit', async () => {
    const { ic, answered } = setup();
    await ic.add({ url: '/api/users', action: 'block', times: 1 }, ORIGIN);
    await ic.add({ url: '/api/*', action: 'stub', status: 201, body: '{"ok":true}' }, ORIGIN);
    ic.onPaused(paused('a'));
    ic.onPaused(paused('b'));
    await flush();
    expect(answered('a')[0]).toMatchObject({
      method: 'Fetch.failRequest',
      params: { errorReason: 'BlockedByClient' },
    });
    const stub = answered('b')[0];
    expect(stub.method).toBe('Fetch.fulfillRequest');
    expect(stub.params.responseCode).toBe(201);
    expect(Buffer.from(stub.params.body, 'base64').toString()).toBe('{"ok":true}');
    expect(stub.params.responseHeaders).toEqual(
      expect.arrayContaining([
        { name: 'Content-Type', value: 'application/json; charset=utf-8' },
        { name: 'Access-Control-Allow-Origin', value: ORIGIN },
      ]),
    );
    expect(ic.list().map((r) => r.hits)).toEqual([1, 1]);
    expect(ic.hits()).toEqual({ 'net-a': 'r1 block', 'net-b': 'r2 stub 201' });
  });

  it('delays a request, then continues it', async () => {
    const { ic, answered, t } = setup();
    await ic.add({ url: '/api/users', action: 'delay', delayMs: 300 }, ORIGIN);
    ic.onPaused(paused('a'));
    await flush();
    expect(answered('a')).toHaveLength(0);
    t.tick(299);
    expect(answered('a')).toHaveLength(0);
    t.tick(1);
    await flush();
    expect(answered('a')[0].method).toBe('Fetch.continueRequest');
    expect(t.pending()).toBe(0);
  });

  it('modifies request headers and response status and headers', async () => {
    const { ic, answered } = setup();
    await ic.add(
      { url: '/api/users', action: 'modify', requestHeaders: { 'X-Debug': '1', Origin: null } },
      ORIGIN,
    );
    await ic.add(
      { url: '/api/users', action: 'modify', status: 503, responseHeaders: { 'Retry-After': '5' } },
      ORIGIN,
    );
    ic.onPaused(paused('a'));
    ic.onPaused(
      paused('b', {
        responseStatusCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      }),
    );
    await flush();
    expect(answered('a')[0]).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'a', headers: [{ name: 'X-Debug', value: '1' }] },
    });
    expect(answered('b')[0]).toEqual({
      method: 'Fetch.continueResponse',
      params: {
        requestId: 'b',
        responseCode: 503,
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Retry-After', value: '5' },
        ],
      },
    });
  });

  it('a modified body replaces the response and drops length headers', async () => {
    const { ic, answered } = setup();
    await ic.add({ url: '/api/users', action: 'modify', body: '[]' }, ORIGIN);
    ic.onPaused(
      paused('a', {
        responseStatusCode: 200,
        responseHeaders: [
          { name: 'Content-Length', value: '999' },
          { name: 'Content-Encoding', value: 'gzip' },
          { name: 'X-Keep', value: 'y' },
        ],
      }),
    );
    await flush();
    expect(answered('a')[0].method).toBe('Fetch.fulfillRequest');
    expect(answered('a')[0].params.responseHeaders).toEqual([{ name: 'X-Keep', value: 'y' }]);
  });

  it('continues a request its handler never answered once the deadline passes', async () => {
    const { ic, answered, t } = setup();
    await ic.add({ url: '/api/users', action: 'delay', delayMs: 30_000 }, ORIGIN);
    ic.onPaused(paused('a'));
    t.tick(1000);
    await flush();
    expect(answered('a')).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'a' } },
    ]);
    // The delay firing later sends nothing more.
    t.tick(30_000);
    await flush();
    expect(answered('a')).toHaveLength(1);
  });

  it('a failed response is passed on, not modified', async () => {
    const { ic, answered } = setup();
    await ic.add({ url: '/api/users', action: 'modify', status: 500 }, ORIGIN);
    ic.onPaused(paused('a', { responseErrorReason: 'Failed' }));
    await flush();
    expect(answered('a')[0].method).toBe('Fetch.continueRequest');
  });

  it('removing the last rule disables Fetch', async () => {
    const { ic, sent } = setup();
    await ic.add({ url: '/a', action: 'block' }, ORIGIN);
    await ic.add({ url: '/b', action: 'block' }, ORIGIN);
    expect(await ic.remove('r1')).toBe(1);
    expect(sent.at(-1)).toMatchObject({ method: 'Fetch.enable' });
    expect(await ic.remove('nope')).toBe(0);
    expect(await ic.remove('all')).toBe(1);
    expect(sent.at(-1)).toMatchObject({ method: 'Fetch.disable' });
  });

  it('teardown disables Fetch and lets delayed requests through', async () => {
    const { ic, sent, answered, t } = setup();
    await ic.add({ url: '/api/users', action: 'delay', delayMs: 5000 }, ORIGIN);
    ic.onPaused(paused('a'));
    await ic.dispose(true);
    expect(answered('a')[0].method).toBe('Fetch.continueRequest');
    expect(sent.at(-1)!.method).toBe('Fetch.disable');
    expect(ic.list()).toEqual([]);
    expect(t.pending()).toBe(0);
    await expect(ic.add({ url: '/x', action: 'block' }, ORIGIN)).rejects.toThrow(/torn down/);
    // A request paused after teardown is let through.
    ic.onPaused(paused('b'));
    await flush();
    expect(answered('b')[0].method).toBe('Fetch.continueRequest');
  });

  it('teardown after the connection dropped sends nothing and clears timers', async () => {
    const { ic, sent, t } = setup();
    await ic.add({ url: '/api/users', action: 'delay', delayMs: 5000 }, ORIGIN);
    ic.onPaused(paused('a'));
    const before = sent.length;
    await ic.dispose(false);
    expect(sent.length).toBe(before);
    expect(t.pending()).toBe(0);
  });

  it('a rule that Fetch cannot enable is not kept', async () => {
    const { ic } = setup({ failCommands: true });
    await expect(ic.add({ url: '/a', action: 'block' }, ORIGIN)).rejects.toThrow('no Fetch');
    expect(ic.list()).toEqual([]);
  });

  it('caps rules per tab', async () => {
    const { ic } = setup();
    for (let i = 0; i < 20; i++) await ic.add({ url: `/${i}`, action: 'block' }, ORIGIN);
    await expect(ic.add({ url: '/x', action: 'block' }, ORIGIN)).rejects.toThrow(/at most 20/);
  });
});

describe('stub headers', () => {
  it('guesses the type and keeps what the rule set', () => {
    const rule: InterceptRuleSpec = {
      url: '/x',
      action: 'stub',
      body: 'hello',
      responseHeaders: { 'X-A': '1' },
    };
    expect(stubHeaders(rule, [])).toEqual([
      { name: 'X-A', value: '1' },
      { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
    ]);
  });
});

describe('interception in child targets', () => {
  const FRAME_ORIGIN = 'https://widget.example';
  function childSetup(
    children: Array<{ sessionId: string; type: string }> = [],
    opts: { origin?: () => string | null } = {},
  ) {
    const sent: Array<{ method: string; params: any; session?: string }> = [];
    const t = timers();
    const transport = {
      command: vi.fn(async (method: string, params?: object, session?: string) => {
        sent.push({ method, params, ...(session ? { session } : {}) });
        return {};
      }),
      childTargets: () => children,
      pageOrigin: () => (opts.origin ? opts.origin() : ORIGIN),
      frameOrigin: (id: string) => FRAMES[id] ?? null,
    };
    const ic = createTabInterceptor(transport, {
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      now: t.now,
      handleTimeoutMs: 1000,
    });
    const on = (session: string | undefined, method: string) =>
      sent.filter((s) => s.session === session && s.method === method);
    const answered = (requestId: string) => sent.filter((s) => s.params?.requestId === requestId);
    return { ic, sent, t, on, answered };
  }
  const stub: InterceptRuleSpec = { url: '*/api/*', action: 'stub', status: 200, body: '[]' };
  const childRequest = (requestId: string, url = `${FRAME_ORIGIN}/api/pay`) => ({
    requestId,
    frameId: 'OOPIF',
    resourceType: 'Fetch',
    request: { url, method: 'GET', headers: { Origin: FRAME_ORIGIN } },
  });

  it('stubs a request of an out-of-process iframe, answering on its session', async () => {
    const w = childSetup([{ sessionId: 'S-frame', type: 'iframe' }]);
    await w.ic.add(stub, ORIGIN);
    expect(w.on('S-frame', 'Fetch.enable')[0].params.patterns).toEqual([
      { urlPattern: '*/api/*', requestStage: 'Request' },
    ]);
    // Its own new frames and workers are held at start while rules exist.
    expect(w.on('S-frame', 'Target.setAutoAttach')[0].params.waitForDebuggerOnStart).toBe(true);
    expect(w.on(undefined, 'Target.setAutoAttach')[0].params.waitForDebuggerOnStart).toBe(true);
    w.ic.onPaused(childRequest('1'), 'S-frame');
    const [answer] = w.answered('1');
    expect(answer).toMatchObject({ method: 'Fetch.fulfillRequest', session: 'S-frame' });
    expect(answer.params.responseCode).toBe(200);
    expect(w.ic.list()[0].hits).toBe(1);
  });

  it("stubs a service worker's own request on the worker's session", async () => {
    const w = childSetup([{ sessionId: 'S-sw', type: 'service_worker' }]);
    await w.ic.add(stub, ORIGIN);
    // A worker request carries no frame.
    w.ic.onPaused(
      {
        requestId: 'sw1',
        resourceType: 'Other',
        request: { url: `${ORIGIN}/api/cache-me`, method: 'GET', headers: {} },
      },
      'S-sw',
    );
    expect(w.answered('sw1')[0]).toMatchObject({
      method: 'Fetch.fulfillRequest',
      session: 'S-sw',
    });
    expect(w.ic.reach()).toEqual({ frames: 0, workers: 0, serviceWorkers: 1 });
  });

  it('a child attaching after the rules gets Fetch before it runs, then is resumed', async () => {
    const w = childSetup();
    await w.ic.add(stub, ORIGIN);
    w.ic.onAttached({
      sessionId: 'S-new',
      targetInfo: { type: 'iframe', url: `${FRAME_ORIGIN}/` },
      waitingForDebugger: true,
    });
    // Fetch.enable is the first command on the new session.
    expect(w.sent.filter((s) => s.session === 'S-new')[0].method).toBe('Fetch.enable');
    await Promise.resolve();
    await Promise.resolve();
    expect(w.on('S-new', 'Runtime.runIfWaitingForDebugger')).toHaveLength(1);
    expect(w.on('S-new', 'Target.setAutoAttach')[0].params.waitForDebuggerOnStart).toBe(true);
    // Its earliest request is handled.
    w.ic.onPaused(childRequest('early'), 'S-new');
    expect(w.answered('early')[0]).toMatchObject({ method: 'Fetch.fulfillRequest' });
  });

  it('resumes a held child after the deadline even when Fetch.enable never answers', async () => {
    const hung = childSetup();
    hung.ic = createTabInterceptor(
      {
        command: vi.fn(async (method: string, params?: object, session?: string) => {
          hung.sent.push({ method, params, ...(session ? { session } : {}) });
          if (session && method === 'Fetch.enable') return new Promise(() => {});
          return {};
        }),
        pageOrigin: () => ORIGIN,
        frameOrigin: () => null,
      },
      { setTimer: hung.t.setTimer, clearTimer: hung.t.clearTimer, now: hung.t.now },
    );
    await hung.ic.add(stub, ORIGIN);
    hung.ic.onAttached({
      sessionId: 'S-slow',
      targetInfo: { type: 'worker' },
      waitingForDebugger: true,
    });
    await Promise.resolve();
    expect(hung.on('S-slow', 'Runtime.runIfWaitingForDebugger')).toHaveLength(0);
    hung.t.tick(1000);
    expect(hung.on('S-slow', 'Runtime.runIfWaitingForDebugger')).toHaveLength(1);
  });

  it('ignores child targets of types it does not intercept', async () => {
    const w = childSetup();
    await w.ic.add(stub, ORIGIN);
    w.ic.onAttached({ sessionId: 'S-other', targetInfo: { type: 'auction_worklet' } });
    expect(w.on('S-other', 'Fetch.enable')).toHaveLength(0);
  });

  it('continues an unmatched child request on its session, and on time out', async () => {
    const w = childSetup([{ sessionId: 'S-frame', type: 'iframe' }]);
    await w.ic.add({ url: '*/nothing*', action: 'block' }, ORIGIN);
    w.ic.onPaused(childRequest('u'), 'S-frame');
    expect(w.answered('u')[0]).toMatchObject({
      method: 'Fetch.continueRequest',
      session: 'S-frame',
    });
    await w.ic.add({ url: '*/api/*', action: 'delay', delayMs: 60_000 }, ORIGIN);
    w.ic.onPaused(childRequest('slow'), 'S-frame');
    w.t.tick(1000);
    expect(w.answered('slow')[0]).toMatchObject({
      method: 'Fetch.continueRequest',
      session: 'S-frame',
    });
  });

  it('the same request id on two sessions is two requests', async () => {
    const w = childSetup([
      { sessionId: 'S-a', type: 'iframe' },
      { sessionId: 'S-b', type: 'worker' },
    ]);
    await w.ic.add(stub, ORIGIN);
    w.ic.onPaused(childRequest('7'), 'S-a');
    w.ic.onPaused(childRequest('7'), 'S-b');
    expect(w.answered('7').map((s) => s.session)).toEqual(['S-a', 'S-b']);
  });

  it('a detached child takes its paused requests with it', async () => {
    const attached = [{ sessionId: 'S-frame', type: 'iframe' }];
    const w = childSetup(attached);
    await w.ic.add({ url: '*/api/*', action: 'delay', delayMs: 500 }, ORIGIN);
    w.ic.onPaused(childRequest('d'), 'S-frame');
    expect(w.ic.pendingCount()).toBe(1);
    // The recorder forgets the target as it detaches.
    attached.length = 0;
    w.ic.onDetached({ sessionId: 'S-frame' });
    expect(w.ic.pendingCount()).toBe(0);
    w.t.tick(2000);
    expect(w.answered('d')).toHaveLength(0);
    expect(w.ic.reach().frames).toBe(0);
  });

  it('removing the last rule and teardown turn Fetch off on every child session', async () => {
    const w = childSetup([{ sessionId: 'S-frame', type: 'iframe' }]);
    await w.ic.add(stub, ORIGIN);
    await w.ic.remove('all');
    expect(w.on('S-frame', 'Fetch.disable')).toHaveLength(1);
    expect(w.on('S-frame', 'Target.setAutoAttach').at(-1)!.params.waitForDebuggerOnStart).toBe(
      false,
    );
    expect(w.on(undefined, 'Target.setAutoAttach').at(-1)!.params.waitForDebuggerOnStart).toBe(
      false,
    );
    await w.ic.add({ url: '*/api/*', action: 'delay', delayMs: 500 }, ORIGIN);
    w.ic.onPaused(childRequest('held'), 'S-frame');
    await w.ic.dispose();
    expect(w.answered('held')[0]).toMatchObject({
      method: 'Fetch.continueRequest',
      session: 'S-frame',
    });
    expect(w.on('S-frame', 'Fetch.disable')).toHaveLength(2);
  });

  it("stops touching child requests once the tab's top-level page moves to another site", async () => {
    let top: string | null = ORIGIN;
    const w = childSetup([{ sessionId: 'S-frame', type: 'iframe' }], { origin: () => top });
    await w.ic.add(stub, ORIGIN);
    w.ic.onPaused(childRequest('before'), 'S-frame');
    top = 'https://elsewhere.example';
    w.ic.onPaused(childRequest('after'), 'S-frame');
    expect(w.answered('before')[0].method).toBe('Fetch.fulfillRequest');
    expect(w.answered('after')[0].method).toBe('Fetch.continueRequest');
  });
});
