import { describe, expect, it, vi } from 'vitest';
import {
  NO_BROWSER_MESSAGE,
  createDebugBrowserInspector,
  handleDevtoolsOpMessage,
  type InspectorBrowser,
  type InspectorCapture,
} from './debug-browser-inspect.js';
import type { BrowserTabState } from './debug-browser.js';
import { holdDomain } from './debug-browser-control.js';
import type {
  CaptureAttachState,
  CaptureRecord,
  NetworkRecord,
} from '../shared/utils/devtoolsCapture.js';
import type { DevtoolsRequest, DevtoolsResult } from '../shared/utils/devtoolsTool.js';

const HUB = 'https://hub.example.com';

function tab(id: number, url: string): BrowserTabState {
  return {
    id,
    title: `Tab ${id}`,
    url,
    favicon: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    crashed: null,
  };
}

function net(id: number, over: Partial<NetworkRecord> = {}): NetworkRecord {
  return {
    id,
    ts: 1000 + id,
    pageUrl: 'http://localhost:3000/',
    kind: 'network',
    requestId: `r${id}`,
    method: 'GET',
    url: `http://localhost:3000/api/${id}`,
    resourceType: 'Fetch',
    state: 'finished',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    mimeType: 'application/json',
    requestHeaders: { authorization: 'Bearer [masked]' },
    responseHeaders: {},
    initiator: null,
    timing: null,
    fromCache: false,
    fromServiceWorker: false,
    encodedSize: 20,
    hasPostData: false,
    failure: null,
    redirects: [],
    documentUrl: 'http://localhost:3000/',
    target: { sessionId: null, type: 'page', url: '' },
    ...over,
  };
}

type Handler = (params: any, sessionId?: string) => unknown;
type Watcher = (method: string, params: any, sessionId?: string) => void;

function setup(
  opts: {
    tabs?: BrowserTabState[];
    activeId?: number | null;
    attach?: CaptureAttachState;
    records?: Partial<Record<string, CaptureRecord[]>>;
    commands?: Record<string, Handler>;
    masked?: boolean;
    noWindow?: boolean;
    noCapture?: boolean;
    childTargets?: Array<{ sessionId: string; type: string; url: string }>;
    perf?: NonNullable<Parameters<typeof createDebugBrowserInspector>[0]['perf']>;
    control?: { conditionsFor(tabId: number): any };
  } = {},
) {
  const tabs = opts.tabs ?? [tab(1, 'http://localhost:3000/'), tab(2, 'https://shop.example.com/')];
  const browser: InspectorBrowser = {
    listTabs: () => tabs,
    state: () => ({
      tabs,
      activeId: opts.activeId === undefined ? 1 : opts.activeId,
      message: null,
    }),
  };
  const attach = opts.attach ?? { state: 'recording', since: 0 };
  const sent: Array<{ method: string; params: unknown; sessionId?: string }> = [];
  const watchers = new Set<Watcher>();
  /** A protocol event on the tab, as the recorder's client would see it. */
  const emit = (method: string, params: unknown = {}, sessionId?: string) => {
    for (const w of [...watchers]) w(method, params, sessionId);
  };
  const command = vi.fn(
    async (_tabId: number, method: string, params?: object, sessionId?: string) => {
      sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
      const h = opts.commands?.[method];
      if (attach.state !== 'recording')
        throw new Error(`The tab's DevTools connection is ${attach.state}.`);
      if (h) return h(params, sessionId);
      if (method.endsWith('.enable') || method.endsWith('.disable')) return {};
      throw new Error(`unexpected ${method}`);
    },
  );
  const capture: InspectorCapture = {
    query: vi.fn((_id, buffer) => ({
      records: opts.records?.[buffer] ?? [],
      dropped: 3,
      lastId: 99,
      cut: false,
      attach,
    })) as never,
    getRequest: vi.fn((_t, id) =>
      id === 7 || id === 'r7' ? net(7, { hasPostData: true }) : null,
    ) as never,
    getBody: vi.fn(async () => ({
      status: 'ok' as const,
      body: '{"a":1}',
      mimeType: 'application/json',
      size: 7,
      truncated: false,
    })),
    attachState: vi.fn(() => attach),
    command: command as never,
    isMasked: vi.fn(() => opts.masked ?? true),
    watchProtocol: vi.fn((_tabId: number, w: Watcher) => {
      watchers.add(w);
      return () => watchers.delete(w);
    }) as never,
    childTargets: vi.fn(() => opts.childTargets ?? []),
    onState: vi.fn(() => () => {}),
  };
  const resolve = vi.fn((_sessionId: string, _hubUrl: string | null) =>
    opts.noWindow
      ? null
      : { browser, capture: opts.noCapture ? null : capture, control: opts.control ?? null },
  );
  const inspector = createDebugBrowserInspector({
    resolve,
    timeoutMs: 200,
    ...(opts.perf ? { perf: opts.perf } : {}),
  });
  const run = (action: Record<string, unknown>, extra: Partial<DevtoolsRequest> = {}) =>
    inspector.run({ sessionId: 's-1', hubUrl: HUB, action: action as never, ...extra });
  return { run, resolve, capture, sent, command, emit, attach, tabs };
}

const okData = (r: DevtoolsResult) => {
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  return r.data;
};

describe('debug browser inspector: routing and errors', () => {
  it("looks up the asking session's window on its Hub", async () => {
    const t = setup();
    await t.run({ op: 'tabs' });
    expect(t.resolve).toHaveBeenCalledWith('s-1', HUB);
    await t.run({ op: 'tabs' }, { hubUrl: null });
    expect(t.resolve).toHaveBeenLastCalledWith('s-1', null);
  });

  it('names the tab that opened a popup in the tabs list', async () => {
    const t = setup({
      tabs: [
        tab(1, 'http://localhost:3000/'),
        { ...tab(2, 'http://localhost:3000/help'), openerId: 1 },
      ],
    });
    const data = okData(await t.run({ op: 'tabs' })) as {
      tabs: Array<{ id: number; openerId?: number }>;
    };
    expect(data.tabs.map((x) => x.openerId)).toEqual([undefined, 1]);
  });

  it('says to open the Browser view when the session has no window', async () => {
    const t = setup({ noWindow: true });
    expect(await t.run({ op: 'console' })).toEqual({
      ok: false,
      op: 'console',
      code: 'no_window',
      error: NO_BROWSER_MESSAGE,
    });
    expect(NO_BROWSER_MESSAGE).toContain('switch to Code');
    expect(NO_BROWSER_MESSAGE).toContain('Browser pane');
  });

  it('reports a missing tab, a tab that changed site, and a paused recorder', async () => {
    expect(await setup({ tabs: [] }).run({ op: 'console' })).toMatchObject({ code: 'no_tab' });
    expect(await setup().run({ op: 'console', tab: 9 })).toMatchObject({
      code: 'no_tab',
      error: expect.stringContaining('Open tabs: 1'),
    });
    expect(
      await setup().run({ op: 'console' }, { expectOrigin: 'https://shop.example.com' }),
    ).toMatchObject({ code: 'tab_changed' });
    expect(
      await setup({ attach: { state: 'paused', since: 1 } }).run({ op: 'dom', selector: 'p' }),
    ).toMatchObject({ code: 'not_attached', error: expect.stringContaining('paused') });
    expect(await setup({ noCapture: true }).run({ op: 'console' })).toMatchObject({
      code: 'not_attached',
    });
  });

  it('re-validates the action', async () => {
    expect(await setup().run({ op: 'dom' })).toMatchObject({ code: 'bad_request' });
    expect(await setup().run({ op: 'evaluate' })).toMatchObject({ code: 'bad_request' });
    expect(await setup().run({ op: 'tabs' }, { sessionId: '../x' })).toMatchObject({
      code: 'bad_request',
    });
  });

  it('times out a protocol read that never answers', async () => {
    const t = setup({ commands: { 'Page.getLayoutMetrics': () => new Promise(() => {}) } });
    expect(await t.run({ op: 'screenshot' })).toMatchObject({
      code: 'timeout',
      error: expect.stringContaining('not on screen'),
    });
  });
});

describe('debug browser inspector: buffer ops', () => {
  it('lists tabs with the active one and capture state', async () => {
    const data = okData(await setup().run({ op: 'tabs' }));
    expect(data).toMatchObject({
      op: 'tabs',
      tabs: [
        { id: 1, active: true, capture: { state: 'recording' } },
        { id: 2, active: false },
      ],
    });
  });

  it('filters network records and reports totals and drops', async () => {
    const t = setup({
      records: { network: [net(1, { status: 404 }), net(2), net(3, { status: 500 })] },
    });
    const data = okData(await t.run({ op: 'network', status: 'error', limit: 1 }));
    expect(data).toMatchObject({ op: 'network', total: 2, dropped: 3, lastId: 99 });
    expect((data as { records: CaptureRecord[] }).records.map((r) => r.id)).toEqual([3]);
    // The agent view: masked by the recorder.
    expect(t.capture.query).toHaveBeenCalledWith(1, 'network', {}, 'agent');
  });

  it('reads the errors buffer for errors', async () => {
    const t = setup();
    okData(await t.run({ op: 'errors', tab: 2 }));
    expect(t.capture.query).toHaveBeenCalledWith(2, 'exceptions', {}, 'agent');
  });

  it('returns request detail with the body, or why there is none', async () => {
    const t = setup();
    expect(okData(await t.run({ op: 'network_detail', id: 7 }))).toMatchObject({
      record: { id: 7 },
      body: { status: 'ok', body: '{"a":1}' },
      bodyPart: 'response',
    });
    expect(t.capture.getBody).toHaveBeenCalledWith(1, 7, { part: 'response', maxBytes: 16384 });
    expect(okData(await t.run({ op: 'network_detail', id: 7, body: 'none' }))).toMatchObject({
      body: null,
    });
    expect(await t.run({ op: 'network_detail', id: 8 })).toMatchObject({ code: 'unknown_request' });
  });
});

describe('debug browser inspector: page reads', () => {
  const dom = {
    'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
    'DOM.querySelectorAll': (p: { selector: string }) => {
      if (p.selector === '!!') throw new Error('DOM Error while querying');
      return { nodeIds: p.selector === '.none' ? [] : [11, 12] };
    },
    'DOM.getOuterHTML': () => ({ outerHTML: `<div class="card">${'x'.repeat(5000)}</div>` }),
    'DOM.getBoxModel': () => ({
      model: {
        content: [10, 20, 110, 20, 110, 60, 10, 60],
        padding: [5, 15, 115, 15, 115, 65, 5, 65],
        border: [5, 15, 115, 15, 115, 65, 5, 65],
        margin: [0, 10, 120, 10, 120, 70, 0, 70],
      },
    }),
    'DOM.describeNode': () => ({ node: { backendNodeId: 30 } }),
    'CSS.getComputedStyleForNode': () => ({
      computedStyle: [
        { name: 'display', value: 'none' },
        { name: 'color', value: 'red' },
        { name: 'cursor', value: 'auto' },
      ],
    }),
    'CSS.getMatchedStylesForNode': () => ({
      matchedCSSRules: [
        {
          rule: {
            selectorList: { text: 'div' },
            origin: 'user-agent',
            style: { cssProperties: [] },
          },
        },
        {
          rule: {
            selectorList: { text: '.card' },
            origin: 'regular',
            style: { cssProperties: [{ name: 'display', value: 'none' }], range: { startLine: 4 } },
          },
        },
      ],
    }),
  };

  it('returns capped HTML, box model, default styles and matched rules', async () => {
    const t = setup({ commands: dom });
    const data = okData(await t.run({ op: 'dom', selector: '.card', index: 1, rules: true }));
    expect(data).toMatchObject({
      op: 'dom',
      matches: 2,
      index: 1,
      htmlChars: 5024,
      box: { content: [10, 20, 100, 40], margin: [0, 10, 120, 60] },
      styles: { display: 'none', color: 'red' },
      styleCount: 3,
      rules: [{ selector: '.card', origin: 'regular', source: 'line 5', css: 'display: none' }],
    });
    expect((data as { html: string }).html.length).toBe(4000);
    expect(t.sent.find((s) => s.method === 'DOM.getOuterHTML')?.params).toEqual({ nodeId: 12 });
    // Domains are turned off again.
    const methods = t.sent.map((s) => s.method);
    expect(methods).toContain('CSS.disable');
    expect(methods.filter((m) => !m.startsWith('Page.')).at(-1)).toBe('DOM.disable');
    expect(methods.at(-1)).toBe('Page.getFrameTree');
    expect(methods).toContain('Page.disable');
  });

  it("leaves Page on when the agent's control ops hold it for dialogs", async () => {
    const t = setup({ commands: dom });
    holdDomain(t.capture, 1, 'Page', true);
    okData(await t.run({ op: 'dom', selector: '.card' }));
    const methods = t.sent.map((s) => s.method);
    expect(methods).toContain('DOM.disable');
    expect(methods).not.toContain('Page.disable');
    holdDomain(t.capture, 1, 'Page', false);
  });

  it('reports no match, a bad index and invalid CSS', async () => {
    const t = setup({ commands: dom });
    expect(await t.run({ op: 'dom', selector: '.none' })).toMatchObject({ code: 'no_match' });
    expect(await t.run({ op: 'dom', selector: '.card', index: 5 })).toMatchObject({
      code: 'no_match',
      error: expect.stringContaining('0 to 1'),
    });
    expect(await t.run({ op: 'dom', selector: '!!' })).toMatchObject({ code: 'bad_request' });
  });

  it('renders the accessibility tree, whole or for a selector', async () => {
    const nodes = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['2'] },
      {
        nodeId: '2',
        parentId: '1',
        role: { value: 'button' },
        name: { value: 'Go' },
        backendDOMNodeId: 30,
      },
    ];
    const t = setup({
      commands: {
        ...dom,
        'Page.getFrameTree': () => ({
          frameTree: { frame: { id: 'main', securityOrigin: 'http://localhost:3000' } },
        }),
        'Accessibility.getFullAXTree': () => ({ nodes }),
      },
    });
    expect(okData(await t.run({ op: 'accessibility' }))).toMatchObject({
      text: 'RootWebArea "App"\n  button "Go"',
      nodes: 2,
    });
    expect(okData(await t.run({ op: 'accessibility', selector: '.card' }))).toMatchObject({
      text: 'button "Go"',
      nodes: 1,
    });
  });

  it('reads storage with cookie values and secret-looking values masked', async () => {
    const t = setup({
      activeId: 2,
      commands: {
        'Network.getCookies': () => ({
          cookies: [
            {
              name: 'sid',
              value: 'abc',
              domain: 'shop.example.com',
              path: '/',
              expires: -1,
              session: true,
              httpOnly: true,
              secure: true,
              sameSite: 'Lax',
              size: 6,
            },
          ],
        }),
        'DOMStorage.getDOMStorageItems': (p: { storageId: { isLocalStorage: boolean } }) => ({
          entries: p.storageId.isLocalStorage
            ? [
                ['theme', 'dark'],
                ['authToken', 'tok'],
              ]
            : [],
        }),
        'IndexedDB.requestDatabaseNames': () => ({ databaseNames: ['cache'] }),
      },
    });
    const data = okData(await t.run({ op: 'storage' }));
    expect(data).toMatchObject({
      origin: 'https://shop.example.com',
      masked: true,
      cookies: [{ name: 'sid', value: '[masked]', httpOnly: true, expires: -1 }],
      local: [
        { key: 'theme', value: 'dark' },
        { key: 'authToken', value: '[masked]' },
      ],
      session: [],
      indexeddb: ['cache'],
      totals: { cookies: 1, local: 2, session: 0, indexeddb: 1 },
    });
    expect(t.sent.find((s) => s.method === 'Network.getCookies')?.params).toEqual({
      urls: ['https://shop.example.com/'],
    });
  });

  it('shows values when masking is off for the site, and reports a kind it could not read', async () => {
    const t = setup({
      masked: false,
      commands: {
        'Network.getCookies': () => ({ cookies: [{ name: 'sid', value: 'abc' }] }),
        'IndexedDB.requestDatabaseNames': () => {
          throw new Error('no idb');
        },
      },
    });
    const data = okData(await t.run({ op: 'storage', kind: ['cookies', 'indexeddb'] }));
    expect(data).toMatchObject({
      masked: false,
      cookies: [{ value: 'abc' }],
      errors: { indexeddb: 'no idb' },
    });
  });

  it('captures viewport, full-page and element screenshots with the visible text', async () => {
    const shots: unknown[] = [];
    const t = setup({
      commands: {
        ...dom,
        'Page.getLayoutMetrics': () => ({
          cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 100 },
          cssContentSize: { width: 800, height: 20_000 },
        }),
        'DOM.scrollIntoViewIfNeeded': () => ({}),
        'Page.captureScreenshot': (p: unknown) => {
          shots.push(p);
          return { data: 'QUJD' };
        },
        'Runtime.evaluate': () => ({ result: { value: 'Hello page' } }),
      },
    });
    expect(okData(await t.run({ op: 'screenshot' }))).toMatchObject({
      mode: 'viewport',
      width: 800,
      height: 600,
      imageBase64: 'QUJD',
      text: 'Hello page',
    });
    expect(okData(await t.run({ op: 'screenshot', mode: 'full' }))).toMatchObject({
      mode: 'full',
      height: 8000,
      clipped: true,
    });
    expect(shots[1]).toMatchObject({
      clip: { x: 0, y: 0, width: 800, height: 8000, scale: 1 },
      captureBeyondViewport: true,
    });
    expect(okData(await t.run({ op: 'screenshot', selector: '.card' }))).toMatchObject({
      mode: 'element',
      width: 110,
      height: 50,
    });
    expect(shots[2]).toMatchObject({ clip: { x: 5, y: 115, width: 110, height: 50 } });
  });
});

describe('handleDevtoolsOpMessage', () => {
  it('answers with the same id and ignores other messages', async () => {
    const replies: unknown[] = [];
    const inspector = {
      run: vi.fn(
        async (): Promise<DevtoolsResult> => ({
          ok: true,
          tab: null,
          data: { op: 'tabs', tabs: [] },
        }),
      ),
    };
    const channels = { op: 'op', result: 'res' };
    expect(
      handleDevtoolsOpMessage({ type: 'other' }, inspector, (m) => replies.push(m), channels),
    ).toBe(false);
    expect(
      handleDevtoolsOpMessage(
        {
          type: 'op',
          id: 'x1',
          request: { sessionId: 's-1', hubUrl: HUB, action: { op: 'tabs' } },
        },
        inspector,
        (m) => replies.push(m),
        channels,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ type: 'res', id: 'x1', result: { ok: true } });
    expect(inspector.run).toHaveBeenCalledWith({
      sessionId: 's-1',
      hubUrl: HUB,
      action: { op: 'tabs' },
    });
  });
});

/** A window whose page reads hang until released, with a navigable tab. */
function fakeWindow(url = 'http://localhost:3000/') {
  const tabs = [tab(1, url)];
  let nav = 1;
  let hang = false;
  let watching = 0;
  const calls: string[] = [];
  const browser: InspectorBrowser = {
    listTabs: () => tabs,
    state: () => ({ tabs, activeId: 1, message: null }),
  };
  const capture: InspectorCapture = {
    query: vi.fn((_id, buffer) =>
      buffer === 'navigations'
        ? {
            records: [],
            dropped: 0,
            lastId: nav,
            cut: false,
            attach: { state: 'recording', since: 0 },
          }
        : {
            records: [],
            dropped: 0,
            lastId: 0,
            cut: false,
            attach: { state: 'recording', since: 0 },
          },
    ) as never,
    getRequest: vi.fn(() => null) as never,
    getBody: vi.fn() as never,
    attachState: vi.fn(() => ({ state: 'recording' as const, since: 0 })),
    command: vi.fn(async (_t: number, method: string) => {
      calls.push(method);
      if (hang && method === 'DOM.getDocument') return new Promise(() => {});
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [5] };
      if (method === 'DOM.getOuterHTML') return { outerHTML: '<p>hi</p>' };
      return {};
    }) as never,
    isMasked: vi.fn(() => true),
    watchProtocol: vi.fn(() => {
      watching++;
      return () => {
        watching--;
      };
    }) as never,
    childTargets: vi.fn(() => []),
  };
  return {
    browser,
    capture,
    calls,
    watching: () => watching,
    hang: (v: boolean) => {
      hang = v;
    },
    navigate: (to: string) => {
      tabs[0] = { ...tabs[0], url: to };
      nav++;
    },
  };
}

const domRead = { op: 'dom', selector: 'p', styles: 'none', box: false };

describe('debug browser inspector: stalled reads and navigation', () => {
  it('retires a hung read so later reads in the same and other windows still run', async () => {
    const a = fakeWindow();
    const b = fakeWindow();
    const inspector = createDebugBrowserInspector({
      resolve: (sessionId) => (sessionId === 'a' ? a : b),
      timeoutMs: 100,
    });
    const run = (sessionId: string) =>
      inspector.run({ sessionId, hubUrl: HUB, action: domRead as never });
    a.hang(true);
    const hung = run('a');
    // Another window's first tab (also id 1) is not stuck behind it.
    expect(await run('b')).toMatchObject({ ok: true, data: { html: '<p>hi</p>' } });
    expect(await hung).toMatchObject({ ok: false, code: 'timeout' });
    // The hung read's command never settles, yet its watcher is gone and the
    // domains it enabled were turned off before the queue moved on.
    expect(a.watching()).toBe(0);
    expect(a.calls).toEqual(expect.arrayContaining(['Page.disable', 'DOM.disable']));
    a.hang(false);
    expect(await run('a')).toMatchObject({ ok: true, data: { html: '<p>hi</p>' } });
    expect(a.watching()).toBe(0);
    expect(b.watching()).toBe(0);
  });

  it('discards a read when the tab navigates while it waits or runs', async () => {
    const w = fakeWindow();
    let release!: () => void;
    const base = (w.capture.command as ReturnType<typeof vi.fn>).getMockImplementation() as (
      tabId: number,
      method: string,
      params?: object,
    ) => unknown;
    (w.capture.command as ReturnType<typeof vi.fn>).mockImplementation(
      (tabId: number, method: string, params?: object) =>
        method === 'DOM.enable' && !release
          ? new Promise((resolve) => {
              release = () => resolve({});
            })
          : base(tabId, method, params),
    );
    const inspector = createDebugBrowserInspector({ resolve: () => w, timeoutMs: 1000 });
    const pending = inspector.run({
      sessionId: 's-1',
      hubUrl: HUB,
      action: domRead as never,
      expectOrigin: 'http://localhost:3000',
    });
    // The first protocol command (DOM.enable) is in flight.
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // The human navigates to another site between authorization and the read.
    w.navigate('https://blocked.example.com/');
    release();
    expect(await pending).toMatchObject({ ok: false, code: 'tab_changed' });
    // A same-origin navigation is a different page too.
    const w2 = fakeWindow();
    const second = createDebugBrowserInspector({ resolve: () => w2, timeoutMs: 1000 });
    const p2 = second.run({ sessionId: 's-1', hubUrl: HUB, action: domRead as never });
    w2.navigate('http://localhost:3000/other');
    expect(await p2).toMatchObject({ ok: false, code: 'tab_changed' });
  });
});

describe('debug browser inspector: approved request identity', () => {
  it('reads the body only of the request URL the server approved', async () => {
    const t = setup();
    const approved = 'http://localhost:3000/api/7';
    expect(
      okData(await t.run({ op: 'network_detail', id: 7 }, { expectRequestUrl: approved })),
    ).toMatchObject({ body: { status: 'ok' } });
    t.capture.getBody = vi.fn();
    expect(
      await t.run({ op: 'network_detail', id: 7 }, { expectRequestUrl: 'https://x.example.com/' }),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(t.capture.getBody).not.toHaveBeenCalled();
  });

  it('discards a body when the request redirected while it was fetched', async () => {
    const t = setup();
    let url = 'http://localhost:3000/api/7';
    t.capture.getRequest = vi.fn(() => net(7, { url, hasPostData: true })) as never;
    t.capture.getBody = vi.fn(async () => {
      url = 'https://elsewhere.example.com/';
      return { status: 'ok' as const, body: 'x', mimeType: null, size: 1, truncated: false };
    });
    expect(
      await t.run(
        { op: 'network_detail', id: 7 },
        { expectRequestUrl: 'http://localhost:3000/api/7' },
      ),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
  });
});

describe('debug browser inspector: document origin', () => {
  const popup = () =>
    setup({
      tabs: [tab(1, 'about:blank')],
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: { frame: { securityOrigin: 'https://evil.example.com' } },
        }),
        'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
        'DOM.querySelectorAll': () => ({ nodeIds: [2] }),
        'DOM.getOuterHTML': () => ({ outerHTML: '<h1>secret</h1>' }),
      },
    });
  const read = { op: 'dom', selector: 'h1', styles: 'none', box: false };

  it("reports an about:blank popup's real origin, from Chromium", async () => {
    expect(okData(await popup().run({ op: 'tabs' }))).toMatchObject({
      tabs: [{ url: 'about:blank', documentOrigin: 'https://evil.example.com' }],
    });
  });

  it('refuses a read checked for another origin, or for none', async () => {
    expect(await popup().run(read, { expectOrigin: null })).toMatchObject({
      ok: false,
      code: 'tab_changed',
    });
    expect(await popup().run(read, { expectOrigin: 'http://localhost:3000' })).toMatchObject({
      ok: false,
      code: 'tab_changed',
    });
    // Checked for the document's own origin, the read goes ahead.
    expect(
      okData(await popup().run(read, { expectOrigin: 'https://evil.example.com' })),
    ).toMatchObject({ html: '<h1>secret</h1>' });
  });
});

describe('debug browser inspector: frame origins', () => {
  it('lists the security origin of every child frame', async () => {
    const t = setup({
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: {
            frame: { securityOrigin: 'http://localhost:3000' },
            childFrames: [
              {
                frame: { securityOrigin: 'https://ads.example.com' },
                childFrames: [{ frame: { securityOrigin: 'null' } }],
              },
            ],
          },
        }),
      },
    });
    expect(okData(await t.run({ op: 'tabs' }))).toMatchObject({
      tabs: [
        {
          documentOrigin: 'http://localhost:3000',
          frameOrigins: ['https://ads.example.com', 'null'],
        },
        {},
      ],
    });
  });

  it('reports frames as unknown when the frame tree cannot be read', async () => {
    const data = okData(await setup().run({ op: 'tabs' }));
    expect(data).toMatchObject({ tabs: [{ documentOrigin: null, frameOrigins: null }, {}] });
  });
});

describe('debug browser inspector: complete frame tree', () => {
  const nested = (depth: number, leaf: string): any =>
    depth === 0
      ? { frame: { securityOrigin: leaf } }
      : {
          frame: { securityOrigin: 'http://localhost:3000' },
          childFrames: [nested(depth - 1, leaf)],
        };

  it('lists a blocked frame nested deep under allowed ones', async () => {
    const t = setup({
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: { ...nested(15, 'https://evil.example.com') },
        }),
      },
    });
    const data = okData(await t.run({ op: 'tabs' })) as { tabs: Array<{ frameOrigins: string[] }> };
    expect(data.tabs[0].frameOrigins).toHaveLength(15);
    expect(data.tabs[0].frameOrigins.at(-1)).toBe('https://evil.example.com');
  });

  it('reports frames as unknown when there are too many to list', async () => {
    const t = setup({
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: {
            frame: { securityOrigin: 'http://localhost:3000' },
            childFrames: Array.from({ length: 600 }, () => ({
              frame: { securityOrigin: 'http://localhost:3000' },
            })),
          },
        }),
      },
    });
    expect(okData(await t.run({ op: 'tabs' }))).toMatchObject({
      tabs: [{ documentOrigin: 'http://localhost:3000', frameOrigins: null }, {}],
    });
  });
});

describe('debug browser inspector: the page is watched for the whole read', () => {
  const metrics = {
    cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
  };
  const clean = () => ({
    frameTree: { frame: { securityOrigin: 'http://localhost:3000' }, childFrames: [] },
  });

  it('discards a screenshot when a frame came and went during the capture', async () => {
    let t!: ReturnType<typeof setup>;
    t = setup({
      commands: {
        'Page.getFrameTree': clean,
        'Page.getLayoutMetrics': () => metrics,
        'Runtime.evaluate': () => ({ result: { value: '' } }),
        'Page.captureScreenshot': () => {
          // A blocked iframe is attached, painted, then removed: the frame
          // tree looks clean both before and after.
          t.emit('Page.frameAttached', { frameId: 'f2', parentFrameId: 'main' });
          t.emit('Target.attachedToTarget', {
            sessionId: 'oopif',
            targetInfo: { type: 'iframe', url: 'https://evil.example.com/' },
          });
          t.emit('Target.detachedFromTarget', { sessionId: 'oopif' });
          t.emit('Page.frameDetached', { frameId: 'f2' });
          return { data: 'QUJD' };
        },
      },
    });
    expect(await t.run({ op: 'screenshot' })).toMatchObject({
      ok: false,
      code: 'tab_changed',
      error: expect.stringContaining('Page.frameAttached'),
    });
  });

  it('enables Page on the main session and on each out-of-process iframe', async () => {
    const t = setup({
      childTargets: [
        { sessionId: 'oopif-1', type: 'iframe', url: 'http://localhost:4000/' },
        { sessionId: 'worker-1', type: 'worker', url: 'http://localhost:3000/w.js' },
      ],
      commands: {
        'Page.getFrameTree': clean,
        'Page.getLayoutMetrics': () => metrics,
        'Runtime.evaluate': () => ({ result: { value: '' } }),
        'Page.captureScreenshot': () => ({ data: 'QUJD' }),
      },
    });
    okData(await t.run({ op: 'screenshot' }));
    const enables = t.sent.filter((c) => c.method === 'Page.enable');
    expect(enables.map((c) => c.sessionId ?? 'main')).toEqual(['main', 'oopif-1']);
    const disables = t.sent.filter((c) => c.method === 'Page.disable');
    expect(disables.map((c) => c.sessionId ?? 'main').sort()).toEqual(['main', 'oopif-1']);
  });

  it('keeps a dom read through child-frame churn but not through a main navigation', async () => {
    const dom = (event: [string, unknown, string?]) => {
      let t!: ReturnType<typeof setup>;
      t = setup({
        commands: {
          'Page.getFrameTree': clean,
          'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
          'DOM.querySelectorAll': () => ({ nodeIds: [2] }),
          'DOM.getOuterHTML': () => {
            t.emit(...event);
            return { outerHTML: '<p>x</p>' };
          },
        },
      });
      return t.run({ op: 'dom', selector: 'p', styles: 'none', box: false });
    };
    expect(await dom(['Page.frameAttached', { frameId: 'ad' }])).toMatchObject({ ok: true });
    expect(
      await dom([
        'Page.frameNavigated',
        { frame: { id: 'main', url: 'https://evil.example.com/' } },
      ]),
    ).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(await dom(['Page.documentOpened', { frame: { id: 'main' } }])).toMatchObject({
      ok: false,
      code: 'tab_changed',
    });
  });

  it('discards a read when the DevTools connection dropped and came back during it', async () => {
    let t!: ReturnType<typeof setup>;
    t = setup({
      commands: {
        'Page.getFrameTree': clean,
        'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
        'DOM.querySelectorAll': () => ({ nodeIds: [2] }),
        'DOM.getOuterHTML': () => {
          // Reattached: events in between were missed.
          (t.attach as { since: number }).since = 5;
          return { outerHTML: '<p>x</p>' };
        },
      },
    });
    expect(await t.run({ op: 'dom', selector: 'p', styles: 'none', box: false })).toMatchObject({
      ok: false,
      code: 'tab_changed',
    });
  });
});

describe('debug browser inspector: out-of-process iframes', () => {
  const trees: Record<string, unknown> = {
    main: { frameTree: { frame: { securityOrigin: 'http://localhost:3000' }, childFrames: [] } },
    'oopif-evil': {
      frameTree: {
        frame: { securityOrigin: 'https://evil.example.com' },
        childFrames: [{ frame: { securityOrigin: 'https://evil.example.com' } }],
      },
    },
    'oopif-nested': { frameTree: { frame: { securityOrigin: 'https://ads.example.com' } } },
  };
  const inventory = async (
    targets: Array<{ sessionId: string; type: string; url: string }>,
    fail?: string,
  ) => {
    const t = setup({
      childTargets: targets,
      commands: {
        'Page.getFrameTree': (_p: unknown, sessionId?: string) => {
          if (sessionId && sessionId === fail) throw new Error('target gone');
          return trees[sessionId ?? 'main'];
        },
      },
    });
    const data = okData(await t.run({ op: 'tabs' })) as {
      tabs: Array<{ frameOrigins: string[] | null }>;
    };
    return data.tabs[0].frameOrigins;
  };

  it('lists the frames of each child target the main tree does not show', async () => {
    expect(
      await inventory([
        { sessionId: 'oopif-evil', type: 'iframe', url: 'https://evil.example.com/' },
        { sessionId: 'oopif-nested', type: 'iframe', url: 'https://ads.example.com/' },
        { sessionId: 'w', type: 'service_worker', url: 'http://localhost:3000/sw.js' },
      ]),
    ).toEqual(['https://evil.example.com', 'https://evil.example.com', 'https://ads.example.com']);
  });

  it('reports frames as unknown when a child target cannot be read', async () => {
    expect(
      await inventory(
        [{ sessionId: 'oopif-evil', type: 'iframe', url: 'https://evil.example.com/' }],
        'oopif-evil',
      ),
    ).toBeNull();
    expect(
      await inventory([{ sessionId: '', type: 'iframe', url: 'https://x.example.com/' }]),
    ).toBeNull();
  });
});

describe('debug browser inspector: frame evidence comes from the watched read', () => {
  it('reports a frame present during the read even if it is gone after cleanup', async () => {
    let present = true;
    const t = setup({
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: {
            frame: { securityOrigin: 'http://localhost:3000' },
            childFrames: present ? [{ frame: { securityOrigin: 'https://evil.example.com' } }] : [],
          },
        }),
        // The page removes the iframe while the read's domains are turned off.
        'Page.disable': () => {
          present = false;
          return {};
        },
        'Accessibility.getFullAXTree': () => ({
          nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' } }],
        }),
      },
    });
    const r = await t.run({ op: 'accessibility' });
    expect(r).toMatchObject({ ok: true });
    // The page is clean now, but the content was read with the frame there.
    expect(present).toBe(false);
    expect(r.ok && r.tab?.frameOrigins).toEqual(['https://evil.example.com']);
  });
});

describe('debug browser inspector: accessibility across frames', () => {
  const node = (id: string, role: string, name: string, childIds: string[] = []) => ({
    nodeId: id,
    role: { value: role },
    name: { value: name },
    childIds,
  });
  it('reads every frame, in-process and out-of-process, on the session that owns it', async () => {
    const t = setup({
      childTargets: [{ sessionId: 'oopif', type: 'iframe', url: 'http://localhost:4000/' }],
      commands: {
        'Page.getFrameTree': (_p: unknown, sessionId?: string) =>
          sessionId === 'oopif'
            ? { frameTree: { frame: { id: 'pay', securityOrigin: 'http://localhost:4000' } } }
            : {
                frameTree: {
                  frame: { id: 'main', securityOrigin: 'http://localhost:3000' },
                  childFrames: [{ frame: { id: 'chat', securityOrigin: 'http://localhost:3000' } }],
                },
              },
        'Accessibility.getFullAXTree': (p: { frameId?: string }, sessionId?: string) => {
          if (sessionId === 'oopif') return { nodes: [node('p1', 'button', 'Pay now')] };
          if (p.frameId === 'chat') return { nodes: [node('c1', 'textbox', 'Message')] };
          return { nodes: [node('m1', 'RootWebArea', 'Shop')] };
        },
      },
    });
    const data = okData(await t.run({ op: 'accessibility' })) as { text: string; nodes: number };
    expect(data.text).toBe(
      [
        'RootWebArea "Shop"',
        '--- frame http://localhost:3000 ---',
        'textbox "Message"',
        '--- frame http://localhost:4000 ---',
        'button "Pay now"',
      ].join('\n'),
    );
    expect(data.nodes).toBe(3);
    const asks = t.sent.filter((c) => c.method === 'Accessibility.getFullAXTree');
    expect(asks.map((c) => [c.params, c.sessionId ?? 'main'])).toEqual([
      [{}, 'main'],
      [{ frameId: 'chat' }, 'main'],
      [{ frameId: 'pay' }, 'oopif'],
    ]);
  });
});

describe('debug browser inspector: a retired read has no effects', () => {
  it('does not touch the next read after its pending command resolves', async () => {
    let releaseEnable!: () => void;
    let first = true;
    const t = setup({
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: { frame: { id: 'main', securityOrigin: 'http://localhost:3000' } },
        }),
        'Page.enable': () =>
          first
            ? ((first = false),
              new Promise((resolve) => {
                releaseEnable = () => resolve({});
              }))
            : {},
        'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
        'DOM.querySelectorAll': () => ({ nodeIds: [2] }),
        'DOM.getOuterHTML': async () => {
          // The first read's enable resolves while this (second) read runs.
          releaseEnable();
          await new Promise((r) => setTimeout(r, 20));
          return { outerHTML: '<p>second</p>' };
        },
      },
    });
    const read = { op: 'dom', selector: 'p', styles: 'none', box: false };
    const firstRead = t.run(read);
    expect(await firstRead).toMatchObject({ ok: false, code: 'timeout' });
    const before = t.sent.length;
    const second = await t.run(read);
    expect(second).toMatchObject({ ok: true, data: { html: '<p>second</p>' } });
    // Between the second read's own enables and disables, nothing came from
    // the first read: no DOM.disable while the second read held DOM.
    const during = t.sent.slice(before).map((c) => c.method);
    const domEnable = during.indexOf('DOM.enable');
    const domDisable = during.indexOf('DOM.disable');
    expect(domEnable).toBeGreaterThanOrEqual(0);
    expect(during.filter((m) => m === 'DOM.disable')).toHaveLength(1);
    expect(domDisable).toBeGreaterThan(during.indexOf('DOM.getOuterHTML'));
  });
});

describe('measuring ops', () => {
  const frameTree = (origin: string) => () => ({
    frameTree: { frame: { id: 'F', securityOrigin: origin }, childFrames: [] },
  });
  /** A perf runner whose `run` answers with data recorded on the asked tab (or `tabId`). */
  const perf = (
    over: Partial<Record<'run' | 'holds' | 'endTurn' | 'discard' | 'cancel', unknown>> & {
      tabId?: number;
    } = {},
  ) => {
    const { tabId, run: inner, ...rest } = over as Record<string, any>;
    const answer =
      inner ??
      (async () => ({ op: 'trace' as const, state: 'started' as const, stopsInMs: 15000 }));
    return {
      cancel: vi.fn(async (_o: string, op: string) => ({ op, state: 'cancelled', stopped: true })),
      holds: vi.fn(() => false),
      endTurn: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      ...rest,
      run: vi.fn(async (req: any) => ({
        data: await answer(req),
        tabId: tabId ?? req.tabId,
        capture: req.capture,
      })),
    };
  };

  it('hands trace, heap and coverage to the perf runner with the session as owner', async () => {
    const p = perf();
    const t = setup({
      perf: p as never,
      commands: { 'Page.getFrameTree': frameTree('http://localhost:3000') },
    });
    const r = await t.run({ op: 'trace', mode: 'start' });
    expect(r).toMatchObject({ ok: true, data: { op: 'trace', state: 'started' }, tab: { id: 1 } });
    expect(p.run).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: `${HUB}|s-1`,
        tabId: 1,
        capture: t.capture,
        action: { op: 'trace', mode: 'start' },
      }),
    );
  });

  it('reports the tab as it is after a run that navigated', async () => {
    const tabs = [tab(1, 'http://localhost:3000/')];
    const p = perf({
      run: vi.fn(async () => {
        tabs[0].url = 'http://localhost:4000/next';
        return { op: 'coverage', state: 'cancelled', stopped: false };
      }),
    });
    const t = setup({
      perf: p as never,
      tabs,
      commands: { 'Page.getFrameTree': () => frameTree(new URL(tabs[0].url).origin)() },
    });
    const r = await t.run({ op: 'coverage', mode: 'navigate', url: 'http://localhost:4000/next' });
    expect(r).toMatchObject({
      ok: true,
      tab: { url: 'http://localhost:4000/next', documentOrigin: 'http://localhost:4000' },
    });
  });

  it('reports the tab the data was recorded on, not the tab a stop named', async () => {
    const tabs = [tab(1, 'http://localhost:3000/'), tab(2, 'http://localhost:4000/')];
    const p = perf({
      tabId: 2,
      run: async () => ({ op: 'coverage', state: 'cancelled', stopped: false }),
    });
    const t = setup({
      perf: p as never,
      tabs,
      activeId: 1,
      commands: {
        'Page.getFrameTree': (_p: unknown) => frameTree('http://localhost:4000')(),
      },
    });
    const r = await t.run({ op: 'coverage', mode: 'stop' });
    expect(r).toMatchObject({ ok: true, tab: { id: 2, url: 'http://localhost:4000/' } });
  });

  it('a recording tab that is gone is reported with nothing known about it', async () => {
    const p = perf({
      tabId: 7,
      run: async () => ({ op: 'trace', state: 'cancelled', stopped: false }),
    });
    const t = setup({
      perf: p as never,
      commands: { 'Page.getFrameTree': frameTree('http://localhost:3000') },
    });
    const r = await t.run({ op: 'trace', mode: 'stop' });
    expect(r).toMatchObject({ ok: true, tab: { id: 7, url: '', frameOrigins: null } });
  });

  it('discards a heap snapshot when the tab moved to another site meanwhile', async () => {
    const tabs = [tab(1, 'http://localhost:3000/')];
    const heap = { op: 'heap', gc: true, summary: {}, file: { path: '/x' } };
    const p = perf({
      run: vi.fn(async () => {
        tabs[0].url = 'http://127.0.0.1:9999/';
        return heap;
      }),
    });
    const t = setup({
      perf: p as never,
      tabs,
      commands: { 'Page.getFrameTree': () => frameTree(new URL(tabs[0].url).origin)() },
    });
    expect(await t.run({ op: 'heap' })).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(p.discard).toHaveBeenCalledWith(heap);
  });

  it('maps runner errors to result codes', async () => {
    const { PerfOpError } = await import('./debug-browser-perf.js');
    const p = perf({
      run: vi.fn(async () => {
        throw new PerfOpError('busy', 'Another session is tracing.');
      }),
    });
    const t = setup({
      perf: p as never,
      commands: { 'Page.getFrameTree': frameTree('http://localhost:3000') },
    });
    expect(await t.run({ op: 'trace' })).toMatchObject({
      ok: false,
      code: 'busy',
      error: 'Another session is tracing.',
    });
    expect(await setup().run({ op: 'heap' })).toMatchObject({ ok: false, code: 'failed' });
  });

  it('end_turn stops the session\u2019s runs even without a window', async () => {
    const p = perf();
    const t = setup({ perf: p as never, noWindow: true });
    expect(await t.run({ op: 'end_turn' })).toMatchObject({ ok: true });
    expect(p.endTurn).toHaveBeenCalledWith(`${HUB}|s-1`);
    expect(await t.run({ op: 'coverage', mode: 'cancel' })).toMatchObject({
      ok: true,
      data: { op: 'coverage', state: 'cancelled', stopped: true },
    });
    expect(p.cancel).toHaveBeenCalledWith(`${HUB}|s-1`, 'coverage');
    expect(t.resolve).not.toHaveBeenCalled();
  });

  it('a page read leaves a domain a run holds enabled', async () => {
    const p = perf({ holds: vi.fn((_c: unknown, _t: number, d: string) => d === 'DOM') });
    const t = setup({
      perf: p as never,
      commands: {
        'Page.getFrameTree': frameTree('http://localhost:3000'),
        'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
        'DOM.querySelectorAll': () => ({ nodeIds: [5] }),
        'DOM.getOuterHTML': () => ({ outerHTML: '<p></p>' }),
        'DOM.getBoxModel': () => ({ model: {} }),
      },
    });
    expect(await t.run({ op: 'dom', selector: 'p', styles: 'none' })).toMatchObject({ ok: true });
    const methods = t.sent.map((x) => x.method);
    expect(methods).toContain('DOM.enable');
    expect(methods).not.toContain('DOM.disable');
    expect(methods).toContain('Page.disable');
  });
});

describe('heap snapshot frame guard', () => {
  it('discards a snapshot when a frame changed while it was taken', async () => {
    const heap = { op: 'heap', gc: true, summary: {}, file: { path: '/x' } };
    let emit: (m: string, p?: unknown, s?: string) => void = () => {};
    const p = {
      cancel: vi.fn(),
      holds: vi.fn(() => false),
      endTurn: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      run: vi.fn(async (req: any) => {
        emit('Page.frameAttached', { frameId: 'child' });
        return { data: heap, tabId: req.tabId, capture: req.capture };
      }),
    };
    const t = setup({
      perf: p as never,
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: {
            frame: { id: 'F', securityOrigin: 'http://localhost:3000' },
            childFrames: [],
          },
        }),
      },
    });
    emit = t.emit;
    expect(await t.run({ op: 'heap' })).toMatchObject({ ok: false, code: 'tab_changed' });
    expect(p.discard).toHaveBeenCalledWith(heap);
  });
});

describe('measuring steps own the tab queue until they finish', () => {
  it('a page read never runs while a stalled perf cleanup is still sending commands', async () => {
    let finishDisable: () => void = () => {};
    const perfDone = { value: false };
    const p = {
      cancel: vi.fn(),
      holds: vi.fn(() => false),
      endTurn: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      run: vi.fn(async (req: any) => {
        // A cleanup whose CSS.disable answers long after any read deadline.
        await req.queue(async () => {
          await req.capture.command(req.tabId, 'CSS.disable', {});
          await req.capture.command(req.tabId, 'DOM.disable', {});
        });
        perfDone.value = true;
        return {
          data: { op: 'coverage', state: 'cancelled', stopped: true },
          tabId: req.tabId,
          capture: req.capture,
        };
      }),
    };
    const t = setup({
      perf: p as never,
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: {
            frame: { id: 'F', securityOrigin: 'http://localhost:3000' },
            childFrames: [],
          },
        }),
        'CSS.disable': () => new Promise<object>((r) => (finishDisable = () => r({}))),
        'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
        'DOM.querySelectorAll': () => ({ nodeIds: [5] }),
        'DOM.getOuterHTML': () => ({ outerHTML: '<p></p>' }),
        'DOM.getBoxModel': () => ({ model: {} }),
      },
    });
    const perfOp = t.run({ op: 'coverage', mode: 'stop' });
    await vi.waitFor(() => expect(t.sent.map((x) => x.method)).toContain('CSS.disable'));
    // The read waits behind the stalled step and gives up (timeoutMs 200) without running.
    const read = await t.run({ op: 'dom', selector: 'p', styles: 'none' });
    expect(read).toMatchObject({ ok: false, code: 'timeout' });
    expect(t.sent.map((x) => x.method)).not.toContain('DOM.getDocument');
    expect(t.sent.map((x) => x.method)).not.toContain('DOM.enable');
    // The disable finally answers: the step finishes alone, then reads run again.
    finishDisable();
    await perfOp;
    expect(perfDone.value).toBe(true);
    const methods = t.sent.map((x) => x.method);
    expect(methods.indexOf('DOM.disable')).toBeGreaterThan(methods.indexOf('CSS.disable'));
    expect(methods).not.toContain('DOM.enable');
    expect(await t.run({ op: 'dom', selector: 'p', styles: 'none' })).toMatchObject({ ok: true });
  });
});

describe('measuring ops read the control conditions through the runner', () => {
  it('hands the runner a reader for what the control ops set on the tab', async () => {
    const run = vi.fn(async (req: any) => ({
      data: { op: 'trace', state: 'started', stopsInMs: 15000 },
      tabId: req.tabId,
      capture: req.capture,
    }));
    const control = {
      conditionsFor: vi.fn(() => ({ emulation: {}, throttle: { cpuRate: 2 }, interceptRules: 0 })),
    };
    const t = setup({
      perf: {
        run,
        holds: vi.fn(() => false),
        endTurn: vi.fn(),
        discard: vi.fn(),
        cancel: vi.fn(),
      } as never,
      control,
      commands: {
        'Page.getFrameTree': () => ({
          frameTree: { frame: { id: 'F', securityOrigin: 'http://localhost:3000' } },
        }),
      },
    });
    await t.run({ op: 'trace', mode: 'start' });
    const passed = run.mock.calls[0][0];
    expect(passed.conditions(1)).toEqual({
      emulation: {},
      throttle: { cpuRate: 2 },
      interceptRules: 0,
    });
    expect(control.conditionsFor).toHaveBeenCalledWith(1);
  });
});
