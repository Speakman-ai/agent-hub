import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __registerBrowserSessionForTests,
  __resetBrowserRegistryForTests,
  __unregisterBrowserSessionForTests,
  browserToolOpsInFlight,
  type BrowserSession,
} from './browser.js';
import {
  CLOUD_CAPTURE_EVENTS,
  CLOUD_CAPTURE_LIMITS,
  CLOUD_MAX_RECORDERS,
  CLOUD_NETWORK_BODY_BUFFERS,
  CLOUD_CAPTURE_START_TIMEOUT_MS,
  __resetCloudCaptureForTests,
  cloudCaptureStats,
  createPlaywrightCaptureTarget,
  installCloudCapture,
  runCloudInspectStep,
  startCloudCapture,
} from './browser-devtools.js';
import type { BrowserDomainGate } from './browser-domain-policy.js';
import { parseDevtoolsAction, type DevtoolsAction } from '../shared/utils/devtoolsTool.js';
import { parseReActBlock } from './chat.js';

type Handler = (params: unknown) => void;

/** Stands in for a Playwright CDPSession: records commands, answers from fixtures, emits events. */
class FakeCdp {
  handlers = new Map<string, Set<Handler>>();
  sent: Array<{ method: string; params: any }> = [];
  responses: Record<string, (params: any) => unknown> = {};
  detach = vi.fn(async () => {});

  on(event: string, h: Handler) {
    const set = this.handlers.get(event) ?? new Set();
    set.add(h);
    this.handlers.set(event, set);
  }
  off(event: string, h: Handler) {
    this.handlers.get(event)?.delete(h);
  }
  send(method: string, params?: object): Promise<unknown> {
    this.sent.push({ method, params });
    const r = this.responses[method];
    return Promise.resolve().then(() => (r ? r(params) : {}));
  }
  emit(method: string, params: unknown) {
    for (const h of [...(this.handlers.get(method) ?? [])]) h(params);
  }
  methods(): string[] {
    return this.sent.map((c) => c.method);
  }
}

/** Stands in for a Playwright Page. */
class FakePage {
  closed = false;
  private closeListeners = new Set<() => void>();
  constructor(public href = 'https://app.example.com/') {}
  url() {
    return this.href;
  }
  isClosed() {
    return this.closed;
  }
  on(_e: 'close', fn: () => void) {
    this.closeListeners.add(fn);
  }
  off(_e: 'close', fn: () => void) {
    this.closeListeners.delete(fn);
  }
  close() {
    this.closed = true;
    for (const fn of [...this.closeListeners]) fn();
  }
}

const ORIGIN = 'https://app.example.com';

function pageFixtures(cdp: FakeCdp, origin = ORIGIN) {
  cdp.responses['Page.getFrameTree'] = () => ({
    frameTree: {
      frame: { id: 'main', url: `${origin}/`, securityOrigin: origin },
      childFrames: [],
    },
  });
}

function fakeSession(id: string, href = `${ORIGIN}/`) {
  const page = new FakePage(href);
  const cdp = new FakeCdp();
  pageFixtures(cdp, new URL(href).origin);
  const newCDPSession = vi.fn(async () => cdp);
  const session: BrowserSession = {
    id,
    page,
    context: { newCDPSession },
    createdAt: Date.now(),
    timeoutMs: 1000,
    close: async () => {},
  };
  return { session, page, cdp, newCDPSession };
}

/** Lets fire-and-forget enables and promise chains settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

async function recorded(id: string, href?: string) {
  const f = fakeSession(id, href);
  __registerBrowserSessionForTests(f.session);
  const entry = await startCloudCapture(f.session);
  expect(entry).not.toBeNull();
  await flush();
  return f;
}

function act(raw: Record<string, unknown>): DevtoolsAction {
  const p = parseDevtoolsAction(raw);
  if (!p.ok) throw new Error(p.detail);
  return p.action;
}

function allowGate() {
  const fn = vi.fn(async (_req: unknown) => ({ proceed: true as const, host: null }));
  return Object.assign(fn, {
    blockedBy: (_url: string): string | null => null,
  }) satisfies BrowserDomainGate;
}

const audit = vi.fn();

function consoleEvent(text: string, level = 'error') {
  return {
    type: level,
    args: [{ type: 'string', value: text }],
    executionContextId: 1,
    timestamp: Date.now() + 1000,
  };
}

function contextCreated(cdp: FakeCdp, origin = ORIGIN) {
  cdp.emit('Runtime.executionContextCreated', { context: { id: 1, origin } });
}

function request(cdp: FakeCdp, id: string, url: string, headers: Record<string, string> = {}) {
  cdp.emit('Network.requestWillBeSent', {
    requestId: id,
    loaderId: 'L1',
    documentURL: `${ORIGIN}/`,
    request: { url, method: 'GET', headers },
    timestamp: 1,
    wallTime: Date.now() / 1000,
    type: 'Fetch',
    initiator: { type: 'script' },
  });
}

function respond(cdp: FakeCdp, id: string, url: string, status: number, headers = {}) {
  cdp.emit('Network.responseReceived', {
    requestId: id,
    type: 'Fetch',
    timestamp: 2,
    response: {
      url,
      status,
      statusText: status === 200 ? 'OK' : 'Server Error',
      headers,
      mimeType: 'application/json',
      protocol: 'h2',
    },
  });
  cdp.emit('Network.loadingFinished', { requestId: id, timestamp: 3, encodedDataLength: 42 });
}

beforeEach(() => {
  __resetCloudCaptureForTests();
  __resetBrowserRegistryForTests();
  audit.mockReset();
});

afterEach(() => {
  __resetCloudCaptureForTests();
  __resetBrowserRegistryForTests();
});

describe('Playwright capture transport', () => {
  it('enables the recorder domains on its own CDP session, keeps Page on, sends no auto-attach', async () => {
    const { cdp } = await recorded('s-transport');
    const methods = cdp.methods();
    expect(methods).toEqual(
      expect.arrayContaining(['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']),
    );
    expect(methods).not.toContain('Target.setAutoAttach');
    expect(cdp.sent.find((c) => c.method === 'Network.enable')?.params).toEqual(
      CLOUD_NETWORK_BODY_BUFFERS,
    );
    for (const m of [
      'Runtime.consoleAPICalled',
      'Network.requestWillBeSent',
      'Page.frameNavigated',
    ])
      expect(cdp.handlers.get(m)?.size).toBe(1);
  });

  it('answers Page enable and disable itself and refuses child sessions', async () => {
    const page = new FakePage();
    const cdp = new FakeCdp();
    const wc = createPlaywrightCaptureTarget(page, cdp as never);
    wc.debugger.attach('1.3');
    await flush();
    const before = cdp.sent.length;
    await wc.debugger.sendCommand('Page.disable', {});
    await wc.debugger.sendCommand('Page.enable', {});
    await wc.debugger.sendCommand('Target.setAutoAttach', {});
    expect(cdp.sent.length).toBe(before);
    await expect(wc.debugger.sendCommand('Runtime.enable', {}, 'child-1')).rejects.toThrow(
      /Child targets/,
    );
  });

  it('turns main-frame Page events into navigations and page close into destroyed', async () => {
    const page = new FakePage();
    const cdp = new FakeCdp();
    const wc = createPlaywrightCaptureTarget(page, cdp as never);
    const nav = vi.fn();
    const inPage = vi.fn();
    const destroyed = vi.fn();
    wc.on('did-navigate', nav);
    wc.on('did-navigate-in-page', inPage);
    wc.on('destroyed', destroyed);
    wc.debugger.attach();
    cdp.emit('Page.frameNavigated', { frame: { id: 'm', url: `${ORIGIN}/a` } });
    cdp.emit('Page.frameNavigated', { frame: { id: 'c', parentId: 'm', url: `${ORIGIN}/frame` } });
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'm', url: `${ORIGIN}/a#x` });
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'c', url: `${ORIGIN}/frame#y` });
    expect(nav).toHaveBeenCalledTimes(1);
    expect(nav.mock.calls[0][1]).toBe(`${ORIGIN}/a`);
    expect(inPage).toHaveBeenCalledTimes(1);
    page.close();
    expect(destroyed).toHaveBeenCalled();
    expect(wc.isDestroyed()).toBe(true);
  });

  it('subscribes every event the inspector watches', () => {
    for (const m of [
      'Page.frameNavigated',
      'Page.navigatedWithinDocument',
      'Page.documentOpened',
      'Page.frameAttached',
      'Page.frameDetached',
    ]) {
      expect(CLOUD_CAPTURE_EVENTS).toContain(m);
    }
  });
});

describe('inspection ops on the cloud browser', () => {
  it('console: lists messages with the browser heading and the web surface trailer, and audits counts only', async () => {
    const { cdp } = await recorded('s-console');
    contextCreated(cdp);
    cdp.emit('Runtime.consoleAPICalled', consoleEvent('boom: cannot read user'));
    const out = await runCloudInspectStep(
      'browser',
      's-console',
      's-console',
      act({ op: 'console' }),
      {
        audit,
      },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('## Browser: console');
    expect(out.markdown).toContain('boom: cannot read user');
    expect(out.markdown).toContain('Surface: web');
    const line = audit.mock.calls.at(-1)?.[0];
    expect(line).toMatchObject({ op: 'browser:console', ok: true });
    expect(String(line.detail)).toMatch(/^shown=1 total=1/);
    expect(JSON.stringify(line)).not.toContain('boom');
  });

  it('errors: lists uncaught exceptions with their stack', async () => {
    const { cdp } = await recorded('s-errors');
    contextCreated(cdp);
    cdp.emit('Runtime.exceptionThrown', {
      timestamp: Date.now() + 1000,
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        executionContextId: 1,
        exception: { type: 'object', subtype: 'error', description: 'TypeError: x is undefined' },
        stackTrace: {
          callFrames: [
            { functionName: 'render', url: `${ORIGIN}/app.js`, lineNumber: 9, columnNumber: 4 },
          ],
        },
      },
    });
    const out = await runCloudInspectStep(
      'browser',
      's-errors',
      's-errors',
      act({ op: 'errors' }),
      {
        audit,
      },
    );
    expect(out.markdown).toContain('TypeError: x is undefined');
    expect(out.markdown).toContain('render (https://app.example.com/app.js:10:5)');
  });

  it('network and network_detail: filters failures and masks credential headers', async () => {
    const { cdp } = await recorded('s-net');
    request(cdp, 'r1', `${ORIGIN}/api/me`, {
      Authorization: 'Bearer secret-token',
      Cookie: 'sid=abc',
    });
    respond(cdp, 'r1', `${ORIGIN}/api/me`, 500, { 'set-cookie': 'sid=new; HttpOnly' });
    request(cdp, 'r2', `${ORIGIN}/ok`);
    respond(cdp, 'r2', `${ORIGIN}/ok`, 200);
    const gate = allowGate();
    const list = await runCloudInspectStep(
      'browser',
      's-net',
      's-net',
      act({ op: 'network', status: 'error' }),
      { audit, gate },
    );
    expect(list.markdown).toContain('/api/me');
    expect(list.markdown).not.toContain(`${ORIGIN}/ok`);
    expect(list.markdown).toContain('Details: {"tool":"browser","op":"network_detail"');
    const id = Number(/#(\d+) \S+ GET 500/.exec(list.markdown)?.[1]);
    const detail = await runCloudInspectStep(
      'browser',
      's-net',
      's-net',
      act({ op: 'network_detail', id, body: 'none' }),
      { audit, gate },
    );
    expect(detail.markdown).toContain('Authorization: Bearer [masked]');
    expect(detail.markdown).toContain('Cookie: sid=[masked]');
    expect(detail.markdown).toContain('set-cookie: sid=[masked]; HttpOnly');
    expect(detail.markdown).not.toContain('secret-token');
    expect(gate).not.toHaveBeenCalled();
  });

  it('network_detail with a body asks the site policy on the web surface, then fetches it', async () => {
    const { cdp } = await recorded('s-body');
    request(cdp, 'r1', `${ORIGIN}/api/me`);
    respond(cdp, 'r1', `${ORIGIN}/api/me`, 200);
    cdp.responses['Network.getResponseBody'] = () => ({
      body: '{"name":"Ana"}',
      base64Encoded: false,
    });
    const gate = allowGate();
    const out = await runCloudInspectStep(
      'browser',
      's-body',
      's-body',
      act({ op: 'network_detail', id: 'r1' }),
      { audit, gate },
    );
    expect(gate).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'devtools_body', gated: true, url: `${ORIGIN}/api/me` }),
    );
    expect(String((gate.mock.calls[0][0] as { description?: string }).description)).toContain(
      'the agent browser',
    );
    expect(out.markdown).toContain('{"name":"Ana"}');
  });

  it('a denied approval refuses storage and halts the batch', async () => {
    await recorded('s-deny');
    const deny = Object.assign(
      vi.fn(async () => ({
        proceed: false as const,
        markdown: '## Browser: storage refused',
        hostDetail: 'approval_denied',
        summary: 'Denied',
        halt: 'denied',
      })),
      { blockedBy: () => null },
    );
    const out = await runCloudInspectStep('browser', 's-deny', 's-deny', act({ op: 'storage' }), {
      audit,
      gate: deny,
    });
    expect(deny).toHaveBeenCalledWith(expect.objectContaining({ op: 'devtools_storage' }));
    expect(out.hostExit).toBe(1);
    expect(out.haltRemaining).toBe('denied');
  });

  it('storage on the preview: no approval, cookie values and secret-looking values masked', async () => {
    const { cdp } = await recorded('preview:s-store', 'http://127.0.0.1:5173/');
    pageFixtures(cdp, 'http://127.0.0.1:5173');
    cdp.responses['Network.getCookies'] = () => ({
      cookies: [{ name: 'sid', value: 'abc123', domain: '127.0.0.1', path: '/', session: true }],
    });
    cdp.responses['DOMStorage.getDOMStorageItems'] = (p: any) => ({
      entries: p.storageId.isLocalStorage
        ? [
            ['authToken', 'eyJhbGciOi.eyJzdWIi.sig'],
            ['theme', 'dark'],
          ]
        : [],
    });
    cdp.responses['IndexedDB.requestDatabaseNames'] = () => ({ databaseNames: ['app-db'] });
    const out = await runCloudInspectStep(
      'preview',
      's-store',
      'preview:s-store',
      act({ op: 'storage' }),
      { audit, pinnedOrigin: 'http://127.0.0.1:5173' },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('## Preview: storage');
    expect(out.markdown).toContain('sid=[masked]');
    expect(out.markdown).toContain('authToken = [masked]');
    expect(out.markdown).toContain('theme = dark');
    expect(out.markdown).toContain('app-db');
    expect(out.markdown).not.toContain('abc123');
    expect(out.markdown).toContain('Surface: preview');
  });

  it('dom: outer HTML, box model and computed styles over the CDP session', async () => {
    const { cdp } = await recorded('s-dom');
    cdp.responses['DOM.getDocument'] = () => ({ root: { nodeId: 1 } });
    cdp.responses['DOM.querySelectorAll'] = () => ({ nodeIds: [7] });
    cdp.responses['DOM.getOuterHTML'] = () => ({ outerHTML: '<div id="app" hidden></div>' });
    cdp.responses['DOM.getBoxModel'] = () => ({
      model: {
        content: [0, 0, 100, 0, 100, 50, 0, 50],
        padding: [0, 0, 100, 0, 100, 50, 0, 50],
        border: [0, 0, 100, 0, 100, 50, 0, 50],
        margin: [0, 0, 100, 0, 100, 50, 0, 50],
      },
    });
    cdp.responses['CSS.getComputedStyleForNode'] = () => ({
      computedStyle: [
        { name: 'display', value: 'none' },
        { name: 'font-family', value: 'serif' },
      ],
    });
    const out = await runCloudInspectStep(
      'browser',
      's-dom',
      's-dom',
      act({ op: 'dom', selector: '#app' }),
      {
        audit,
      },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('<div id="app" hidden></div>');
    expect(out.markdown).toContain('display: none');
    expect(out.markdown).toContain('border x=0 y=0 w=100 h=50');
    // Domains a read enables are released again on the recorder's session.
    expect(cdp.methods()).toEqual(
      expect.arrayContaining(['DOM.enable', 'DOM.disable', 'CSS.disable']),
    );
  });

  it('accessibility: renders the tree', async () => {
    const { cdp } = await recorded('s-ax');
    cdp.responses['Accessibility.getFullAXTree'] = () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shop' }, childIds: ['2'] },
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Buy' } },
      ],
    });
    const out = await runCloudInspectStep('browser', 's-ax', 's-ax', act({ op: 'accessibility' }), {
      audit,
    });
    expect(out.markdown).toContain('RootWebArea "Shop"');
    expect(out.markdown).toContain('  button "Buy"');
  });

  it('withholds records made on a site the policy blocks', async () => {
    const { cdp } = await recorded('s-block');
    request(cdp, 'r1', 'https://tracker.blocked.test/p');
    respond(cdp, 'r1', 'https://tracker.blocked.test/p', 200);
    const gate = Object.assign(allowGate(), {
      blockedBy: (u: string) => (u.includes('blocked.test') ? 'blocked.test' : null),
    });
    const out = await runCloudInspectStep('browser', 's-block', 's-block', act({ op: 'network' }), {
      audit,
      gate,
    });
    expect(out.markdown).not.toContain('tracker.blocked.test');
    expect(out.markdown).toMatch(/1 record\(s\) made on sites this browser may not read/);
  });
});

describe('preview origin pin', () => {
  const PIN = 'http://127.0.0.1:5173';

  it('refuses every read with no ready preview to pin to', async () => {
    await recorded('preview:s-nopin', `${PIN}/`);
    const out = await runCloudInspectStep(
      'preview',
      's-nopin',
      'preview:s-nopin',
      act({ op: 'errors' }),
      { audit },
    );
    expect(out.hostDetail).toBe('no_preview');
  });

  it.each([
    ['a public site', 'https://evil.example/'],
    ['another loopback port', 'http://127.0.0.1:9999/'],
  ])('refuses a page that escaped to %s, and reads nothing from it', async (_label, href) => {
    const { cdp } = await recorded('preview:s-escape', href);
    cdp.responses['Network.getCookies'] = () => ({
      cookies: [{ name: 'sid', value: 'theirs', domain: 'x', path: '/' }],
    });
    const out = await runCloudInspectStep(
      'preview',
      's-escape',
      'preview:s-escape',
      act({ op: 'storage' }),
      { audit, pinnedOrigin: PIN },
    );
    expect(out.hostExit).toBe(1);
    expect(out.hostDetail).toBe('outside_preview');
    expect(out.markdown).toContain("outside this session's preview");
    expect(cdp.methods()).not.toContain('Network.getCookies');
  });

  it("withholds records produced by a document outside the preview, keeps the preview page's own", async () => {
    const { cdp } = await recorded('preview:s-mixed', `${PIN}/`);
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, origin: PIN } });
    cdp.emit('Runtime.executionContextCreated', {
      context: { id: 2, origin: 'https://ads.example' },
    });
    cdp.emit('Runtime.consoleAPICalled', consoleEvent('preview says hi'));
    cdp.emit('Runtime.consoleAPICalled', { ...consoleEvent('ad says hi'), executionContextId: 2 });
    const out = await runCloudInspectStep(
      'preview',
      's-mixed',
      'preview:s-mixed',
      act({ op: 'console' }),
      { audit, pinnedOrigin: PIN },
    );
    expect(out.markdown).toContain('preview says hi');
    expect(out.markdown).not.toContain('ad says hi');
    expect(out.markdown).toContain("made by pages outside this session's preview were withheld");
    expect(out.markdown).toContain(`pinned to ${PIN}`);
  });
});

function browserLog(cdp: FakeCdp, text: string) {
  cdp.emit('Log.entryAdded', {
    entry: { source: 'network', level: 'error', text, timestamp: Date.now() + 1000 },
  });
}

function navigateTo(page: FakePage, cdp: FakeCdp, href: string) {
  page.href = href;
  cdp.emit('Page.frameNavigated', { frame: { id: 'main', url: href } });
}

describe('first page load from about:blank', () => {
  function documentRequest(cdp: FakeCdp, id: string, url: string) {
    cdp.emit('Network.requestWillBeSent', {
      requestId: id,
      loaderId: id,
      documentURL: url,
      request: { url, method: 'GET', headers: {} },
      timestamp: 1,
      wallTime: Date.now() / 1000,
      type: 'Document',
      initiator: { type: 'other' },
    });
    cdp.emit('Network.responseReceived', {
      requestId: id,
      type: 'Document',
      timestamp: 2,
      response: {
        url,
        status: 500,
        statusText: 'Server Error',
        headers: {},
        mimeType: 'text/html',
      },
    });
    cdp.emit('Network.loadingFinished', { requestId: id, timestamp: 3, encodedDataLength: 10 });
  }

  it.each([
    ['preview', 'http://127.0.0.1:5173'],
    ['browser', ORIGIN],
  ] as const)(
    '%s: the main-document request sent before the page commits stays readable',
    async (kind, origin) => {
      const browserId = kind === 'preview' ? 'preview:s-first' : 's-first';
      const { page, cdp } = await recorded(browserId, 'about:blank');
      documentRequest(cdp, 'doc1', `${origin}/`);
      // Production stamps it with the pre-commit page and target.
      expect(page.url()).toBe('about:blank');
      navigateTo(page, cdp, `${origin}/`);
      pageFixtures(cdp, origin);
      // Production always passes the site policy gate on the web surface.
      const deps =
        kind === 'preview' ? { audit, pinnedOrigin: origin } : { audit, gate: allowGate() };
      const list = await runCloudInspectStep(
        kind,
        's-first',
        browserId,
        act({ op: 'network', status: 'error' }),
        deps,
      );
      expect(list.hostExit).toBe(0);
      expect(list.markdown).toMatch(/GET 500 Document/);
      const detail = await runCloudInspectStep(
        kind,
        's-first',
        browserId,
        act({ op: 'network_detail', id: 'doc1', body: 'none' }),
        deps,
      );
      expect(detail.hostExit).toBe(0);
      expect(detail.markdown).toContain('Status: 500 Server Error');
    },
  );
});

describe('redirected first page load', () => {
  /** A navigation from about:blank: first hop, a 302 to `to`, then the final response. */
  function redirectedLoad(cdp: FakeCdp, id: string, from: string, to: string, status: number) {
    const sent = (url: string, extra: Record<string, unknown> = {}) =>
      cdp.emit('Network.requestWillBeSent', {
        requestId: id,
        loaderId: id,
        documentURL: from,
        request: { url, method: 'GET', headers: {} },
        timestamp: 1,
        wallTime: Date.now() / 1000,
        type: 'Document',
        initiator: { type: 'other' },
        ...extra,
      });
    sent(from);
    sent(to, {
      redirectResponse: { url: from, status: 302, statusText: 'Found', headers: { location: to } },
    });
    cdp.emit('Network.responseReceived', {
      requestId: id,
      type: 'Document',
      timestamp: 2,
      response: { url: to, status, statusText: 'Server Error', headers: {}, mimeType: 'text/html' },
    });
    cdp.emit('Network.loadingFinished', { requestId: id, timestamp: 3, encodedDataLength: 10 });
  }

  it('an allowed same-origin redirect stays readable under the production site policy', async () => {
    const { page, cdp } = await recorded('s-redir', 'about:blank');
    redirectedLoad(cdp, 'nav1', `${ORIGIN}/start`, `${ORIGIN}/home`, 500);
    expect(page.url()).toBe('about:blank');
    navigateTo(page, cdp, `${ORIGIN}/home`);
    pageFixtures(cdp, ORIGIN);
    const deps = { audit, gate: allowGate() };
    const list = await runCloudInspectStep(
      'browser',
      's-redir',
      's-redir',
      act({ op: 'network', status: 'error' }),
      deps,
    );
    expect(list.hostExit).toBe(0);
    expect(list.markdown).toContain(`${ORIGIN}/home`);
    const detail = await runCloudInspectStep(
      'browser',
      's-redir',
      's-redir',
      act({ op: 'network_detail', id: 'nav1', body: 'none' }),
      deps,
    );
    expect(detail.hostExit).toBe(0);
    expect(detail.markdown).toContain(`Redirect: 302 from ${ORIGIN}/start`);
  });

  it('a hop to a local address still keeps the load out', async () => {
    const { page, cdp } = await recorded('s-redir-local', 'about:blank');
    redirectedLoad(cdp, 'nav2', `${ORIGIN}/go`, 'http://127.0.0.1:3051/admin', 200);
    navigateTo(page, cdp, `${ORIGIN}/`);
    pageFixtures(cdp, ORIGIN);
    const deps = { audit, gate: allowGate() };
    const list = await runCloudInspectStep(
      'browser',
      's-redir-local',
      's-redir-local',
      act({ op: 'network' }),
      deps,
    );
    expect(list.markdown).not.toContain('127.0.0.1:3051');
    const detail = await runCloudInspectStep(
      'browser',
      's-redir-local',
      's-redir-local',
      act({ op: 'network_detail', id: 'nav2', body: 'none' }),
      deps,
    );
    expect(detail.hostExit).toBe(1);
  });
});

describe('web surface requests to local addresses', () => {
  it("withholds a public page's request to the Hub's loopback and refuses its body", async () => {
    const { cdp } = await recorded('s-req');
    request(cdp, 'r-hub', 'http://127.0.0.1:3051/api/config');
    respond(cdp, 'r-hub', 'http://127.0.0.1:3051/api/config', 200);
    request(cdp, 'r-pub', `${ORIGIN}/api/me`);
    respond(cdp, 'r-pub', `${ORIGIN}/api/me`, 200);
    cdp.responses['Network.getResponseBody'] = () => ({
      body: '{"apiKey":"x"}',
      base64Encoded: false,
    });
    const list = await runCloudInspectStep('browser', 's-req', 's-req', act({ op: 'network' }), {
      audit,
    });
    expect(list.markdown).toContain(`${ORIGIN}/api/me`);
    expect(list.markdown).not.toContain('127.0.0.1:3051');
    const body = await runCloudInspectStep(
      'browser',
      's-req',
      's-req',
      act({ op: 'network_detail', id: 'r-hub' }),
      { audit },
    );
    expect(body.hostExit).toBe(1);
    expect(body.hostDetail).toBe('local_target');
    expect(cdp.methods()).not.toContain('Network.getResponseBody');
  });

  it('the preview still shows its own requests to other origins', async () => {
    const PIN = 'http://127.0.0.1:5173';
    const { cdp } = await recorded('preview:s-api', `${PIN}/`);
    pageFixtures(cdp, PIN);
    cdp.emit('Network.requestWillBeSent', {
      requestId: 'x1',
      loaderId: 'L1',
      documentURL: `${PIN}/`,
      request: { url: 'https://api.example.com/v1/items', method: 'GET', headers: {} },
      timestamp: 1,
      wallTime: Date.now() / 1000,
      type: 'Fetch',
      initiator: { type: 'script' },
    });
    respond(cdp, 'x1', 'https://api.example.com/v1/items', 502);
    const out = await runCloudInspectStep(
      'preview',
      's-api',
      'preview:s-api',
      act({ op: 'network' }),
      { audit, pinnedOrigin: PIN },
    );
    expect(out.markdown).toContain('api.example.com/v1/items');
  });
});

describe('browser log lines under a document rule', () => {
  it('preview: a browser log recorded while the page was off the pin stays withheld after it returns', async () => {
    const PIN = 'http://127.0.0.1:5173';
    const { page, cdp } = await recorded('preview:s-log', 'https://evil.example/');
    browserLog(cdp, 'evil secret log');
    navigateTo(page, cdp, `${PIN}/`);
    pageFixtures(cdp, PIN);
    browserLog(cdp, 'preview own log');
    const out = await runCloudInspectStep(
      'preview',
      's-log',
      'preview:s-log',
      act({ op: 'console' }),
      { audit, pinnedOrigin: PIN },
    );
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('preview own log');
    expect(out.markdown).not.toContain('evil secret log');
    expect(out.markdown).toContain("outside this session's preview were withheld");
  });

  it('web: a browser log recorded on a private page stays withheld after the page moves on', async () => {
    const { page, cdp } = await recorded('s-weblog', 'http://127.0.0.1:3051/');
    browserLog(cdp, 'hub internal log');
    navigateTo(page, cdp, `${ORIGIN}/`);
    pageFixtures(cdp, ORIGIN);
    browserLog(cdp, 'public log');
    const out = await runCloudInspectStep(
      'browser',
      's-weblog',
      's-weblog',
      act({ op: 'console' }),
      { audit },
    );
    expect(out.markdown).toContain('public log');
    expect(out.markdown).not.toContain('hub internal log');
  });
});

describe('web surface document rule', () => {
  it.each(['http://127.0.0.1:3051/', 'http://169.254.169.254/'])(
    'does not read a page a click took to %s, even with no site policy',
    async (href) => {
      const { cdp } = await recorded('s-local', href);
      cdp.responses['DOM.getDocument'] = () => ({ root: { nodeId: 1 } });
      const out = await runCloudInspectStep(
        'browser',
        's-local',
        's-local',
        act({ op: 'dom', selector: 'body' }),
        { audit },
      );
      expect(out.hostExit).toBe(1);
      expect(out.hostDetail).toBe('local_target');
      expect(out.markdown).toContain('local or private address');
      expect(cdp.methods()).not.toContain('DOM.getDocument');
    },
  );
});

describe('desktop-only ops and missing browsers', () => {
  it.each(['intercept', 'set_breakpoint', 'performance_trace', 'heap_snapshot'])(
    '%s says it is desktop-only and does nothing',
    async (op) => {
      const out = await runCloudInspectStep('browser', 's', 's', { op }, { audit });
      expect(out.hostExit).toBe(2);
      expect(out.hostDetail).toBe('desktop_only');
      expect(out.markdown).toContain('desktop-only');
      expect(out.markdown).toContain('debug browser');
    },
  );

  it('does not launch a browser just to inspect it', async () => {
    const out = await runCloudInspectStep('preview', 's', 'preview:s', act({ op: 'errors' }), {
      audit,
      pinnedOrigin: 'http://127.0.0.1:5173',
    });
    expect(out.hostDetail).toBe('no_browser');
    expect(out.markdown).toContain('{"tool":"preview","op":"navigate"');
  });
});

describe('lifecycle and limits', () => {
  it('records from registration and frees everything when the browser closes', async () => {
    installCloudCapture();
    const f = fakeSession('s-life');
    __registerBrowserSessionForTests(f.session);
    await flush();
    await flush();
    expect(f.newCDPSession).toHaveBeenCalledTimes(1);
    expect(cloudCaptureStats().recorders).toBe(1);
    __unregisterBrowserSessionForTests('s-life');
    await flush();
    expect(cloudCaptureStats().recorders).toBe(0);
    expect(f.cdp.detach).toHaveBeenCalled();
    for (const set of f.cdp.handlers.values()) expect(set.size).toBe(0);
  });

  it('the launch hook and the registration share one start', async () => {
    const f = fakeSession('s-once');
    __registerBrowserSessionForTests(f.session);
    const [a, b] = await Promise.all([startCloudCapture(f.session), startCloudCapture(f.session)]);
    expect(a).toBe(b);
    expect(f.newCDPSession).toHaveBeenCalledTimes(1);
    // Ready means the enables were answered: a round trip followed them.
    const methods = f.cdp.methods();
    expect(methods.lastIndexOf('Page.getFrameTree')).toBeGreaterThan(
      methods.indexOf('Network.enable'),
    );
  });

  it('a CDP session that closes under an open page is replaced on the next read, with a notice', async () => {
    const f = await recorded('s-lost');
    f.cdp.emit('close', f.cdp);
    expect(cloudCaptureStats().recorders).toBe(0);
    for (const [event, set] of f.cdp.handlers) if (event !== 'close') expect(set.size).toBe(0);
    const out = await runCloudInspectStep('browser', 's-lost', 's-lost', act({ op: 'console' }), {
      audit,
    });
    expect(f.newCDPSession).toHaveBeenCalledTimes(2);
    expect(out.hostExit).toBe(0);
    expect(out.markdown).toContain('its DevTools connection closed');
    expect(cloudCaptureStats().recorders).toBe(1);
  });

  it('does not record design surfaces', async () => {
    installCloudCapture();
    const f = fakeSession('design:abc');
    __registerBrowserSessionForTests(f.session);
    await flush();
    expect(f.newCDPSession).not.toHaveBeenCalled();
  });

  it('keeps at most CLOUD_MAX_RECORDERS recorders; an evicted one restarts on use and says so', async () => {
    const first = await recorded('s-0');
    for (let i = 1; i <= CLOUD_MAX_RECORDERS; i++) await recorded(`s-${i}`);
    expect(cloudCaptureStats().recorders).toBe(CLOUD_MAX_RECORDERS);
    expect(first.cdp.detach).toHaveBeenCalled();
    const out = await runCloudInspectStep('browser', 's-0', 's-0', act({ op: 'console' }), {
      audit,
    });
    expect(out.markdown).toContain('Recording of this browser started just now');
    expect(cloudCaptureStats().recorders).toBe(CLOUD_MAX_RECORDERS);
  });

  it('a restarted recorder never reuses record ids an agent already holds', async () => {
    const first = await recorded('s-ids');
    request(first.cdp, 'old', `${ORIGIN}/api/old`);
    respond(first.cdp, 'old', `${ORIGIN}/api/old`, 500);
    const before = await runCloudInspectStep('browser', 's-ids', 's-ids', act({ op: 'network' }), {
      audit,
    });
    const oldId = Number(/#(\d+) \S+ GET 500/.exec(before.markdown)?.[1]);
    expect(oldId).toBeGreaterThan(0);
    for (let i = 1; i <= CLOUD_MAX_RECORDERS; i++) await recorded(`s-ids-${i}`);
    // Evicted; the next read restarts it.
    await runCloudInspectStep('browser', 's-ids', 's-ids', act({ op: 'console' }), { audit });
    await flush();
    request(first.cdp, 'new', `${ORIGIN}/api/new`);
    respond(first.cdp, 'new', `${ORIGIN}/api/new`, 200);
    const since = await runCloudInspectStep(
      'browser',
      's-ids',
      's-ids',
      act({ op: 'network', since: oldId }),
      { audit },
    );
    expect(since.markdown).toContain('/api/new');
    const stale = await runCloudInspectStep(
      'browser',
      's-ids',
      's-ids',
      act({ op: 'network_detail', id: oldId, body: 'none' }),
      { audit },
    );
    expect(stale.hostExit).toBe(1);
    expect(stale.markdown).not.toContain('/api/new');
  });

  it('marks reads as agent steps on the browser, but not an approval wait', async () => {
    const { cdp } = await recorded('s-busy');
    let duringRead = -1;
    cdp.responses['Network.getCookies'] = () => {
      duringRead = browserToolOpsInFlight('s-busy');
      return { cookies: [] };
    };
    let duringApproval = -1;
    const gate = Object.assign(
      vi.fn(async () => {
        duringApproval = browserToolOpsInFlight('s-busy');
        return { proceed: true as const, host: null };
      }),
      { blockedBy: () => null },
    );
    const out = await runCloudInspectStep(
      'browser',
      's-busy',
      's-busy',
      act({ op: 'storage', kind: 'cookies' }),
      { audit, gate },
    );
    expect(out.hostExit).toBe(0);
    expect(duringRead).toBe(1);
    expect(duringApproval).toBe(0);
    expect(browserToolOpsInFlight('s-busy')).toBe(0);
  });

  it('a CDP session that never opens fails the read in bounded time and is detached if it arrives late', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const f = fakeSession('s-stall');
      let arrive: (c: FakeCdp) => void = () => {};
      f.newCDPSession.mockImplementation(() => new Promise((r) => (arrive = r as never)));
      __registerBrowserSessionForTests(f.session);
      const out = runCloudInspectStep('browser', 's-stall', 's-stall', act({ op: 'errors' }), {
        audit,
      });
      await vi.advanceTimersByTimeAsync(CLOUD_CAPTURE_START_TIMEOUT_MS + 10);
      await expect(out).resolves.toMatchObject({ hostExit: 1, hostDetail: 'not_attached' });
      arrive(f.cdp);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.cdp.detach).toHaveBeenCalled();
      expect(cloudCaptureStats().recorders).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a page that never answers the ready check still starts recording in bounded time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const f = fakeSession('s-mute');
      f.cdp.responses['Page.getFrameTree'] = () => new Promise(() => {});
      __registerBrowserSessionForTests(f.session);
      const started = startCloudCapture(f.session);
      await vi.advanceTimersByTimeAsync(CLOUD_CAPTURE_START_TIMEOUT_MS + 10);
      await expect(started).resolves.not.toBeNull();
      expect(cloudCaptureStats().recorders).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds each page by the cloud limits', async () => {
    const { cdp } = await recorded('s-cap');
    contextCreated(cdp);
    const n = CLOUD_CAPTURE_LIMITS.buffers.console.maxEntries + 50;
    for (let i = 0; i < n; i++) cdp.emit('Runtime.consoleAPICalled', consoleEvent(`m${i}`, 'log'));
    const out = await runCloudInspectStep(
      'browser',
      's-cap',
      's-cap',
      act({ op: 'console', limit: 1 }),
      { audit },
    );
    expect(out.markdown).toMatch(/· 50 dropped from the buffer/);
    expect(cloudCaptureStats().totalBytes).toBeLessThanOrEqual(CLOUD_CAPTURE_LIMITS.maxTotalBytes);
  });
});

describe('ReAct parsing', () => {
  it('routes inspection ops on browser and preview to the shared op parser', () => {
    for (const tool of ['browser', 'preview']) {
      const r = parseReActBlock(
        `<agenthub:react>{"actions":[{"tool":"${tool}","op":"network","status":"4xx","url":"/api/*"}]}</agenthub:react>`,
      );
      expect('error' in r).toBe(false);
      if (!('error' in r)) {
        expect(r.actions[0]).toMatchObject({
          tool,
          op: 'network',
          inspect: { op: 'network', status: [4], url: '/api/*' },
        });
      }
    }
  });

  it('reports a bad inspection argument under the tool name', () => {
    const r = parseReActBlock(
      `<agenthub:react>{"actions":[{"tool":"browser","op":"dom"}]}</agenthub:react>`,
    );
    expect(r).toMatchObject({ error: 'malformed', detail: 'browser dom requires selector (CSS)' });
  });

  it('accepts desktop-only ops so they can be answered', () => {
    const r = parseReActBlock(
      `<agenthub:react>{"actions":[{"tool":"preview","op":"intercept"}]}</agenthub:react>`,
    );
    expect('error' in r).toBe(false);
    if (!('error' in r))
      expect(r.actions[0]).toMatchObject({ op: 'intercept', inspect: { op: 'intercept' } });
  });
});
