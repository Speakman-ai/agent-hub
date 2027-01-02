import { EventEmitter } from 'node:events';
import { withBrowserDialogs } from './browser-dialogs.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __registerBrowserSessionForTests,
  __resetBrowserRegistryForTests,
  __unregisterBrowserSessionForTests,
  browserToolOpsInFlight,
  incrementBrowserToolOpEntered,
  notifyBrowserSessionPageChanged,
  notifyBrowserToolOpEnded,
  DEFAULT_TIMEOUT_MS,
  type BrowserSession,
} from './browser.js';
import {
  __resetBrowserScreencastForTests,
  attachBrowserScreencastViewer,
  dispatchBrowserViewerInput,
  getBrowserScreencastState,
  navigateBrowserViewer,
  playwrightKeyFromDomKey,
  type ScreencastFrame,
  type ScreencastState,
} from './browser-screencast.js';
import { browserDemoRecorder } from './browser-demo-recorder.js';
import { PAGE_READ_MARKER } from './browser-demo-element.js';

/** Answer a demo page read like the real script: {doc, target} from one document. */
function pageRead(script: string, target: (mode: string) => unknown, doc = 'doc-1') {
  const mode = script.slice(PAGE_READ_MARKER.length, script.indexOf('*/'));
  return { doc, target: mode === 'none' ? null : target(mode) };
}

class FakeCdp {
  readonly sent: Array<{ method: string; params?: object }> = [];
  readonly handlers = new Map<string, Set<(p: unknown) => void>>();
  detached = 0;
  /** When set, `Page.captureScreenshot` resolves with this base64 payload. */
  captureScreenshotData: string | null = null;
  async send(method: string, params?: object): Promise<unknown> {
    this.sent.push({ method, params });
    if (method === 'Page.captureScreenshot' && this.captureScreenshotData) {
      return { data: this.captureScreenshotData };
    }
    return {};
  }
  on(event: string, handler: (p: unknown) => void): void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }
  off(event: string, handler: (p: unknown) => void): void {
    this.handlers.get(event)?.delete(handler);
  }
  async detach(): Promise<void> {
    this.detached += 1;
  }
  emit(event: string, params: unknown): void {
    for (const h of Array.from(this.handlers.get(event) ?? [])) h(params);
  }
}

function makeFakeSession(id: string, startUrl = 'https://example.com/') {
  const cdp = new FakeCdp();
  let url = startUrl;
  const page = {
    url: () => url,
    goto: vi.fn(async (u: string) => {
      url = u;
    }),
    screenshot: vi.fn(async () => Buffer.from('')),
    locator: () => ({ click: async () => {}, fill: async () => {} }),
    evaluate: async () => '',
    viewportSize: () => ({ width: 1280, height: 720 }),
    mouse: {
      wheel: vi.fn(async () => {}),
      move: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
    },
    keyboard: {
      press: vi.fn(async () => {}),
      type: vi.fn(async () => {}),
      insertText: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
    },
  };
  const context = { newCDPSession: vi.fn(async () => cdp) };
  const session: BrowserSession = {
    id,
    page,
    context,
    createdAt: Date.now(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    close: async () => {},
  };
  return { session, page, cdp, context };
}

function makeViewer(id: string) {
  const frames: ScreencastFrame[] = [];
  const states: ScreencastState[] = [];
  return {
    frames,
    states,
    viewer: {
      id,
      onFrame: (f: ScreencastFrame) => frames.push(f),
      onState: (s: ScreencastState) => states.push(s),
    },
  };
}

beforeEach(async () => {
  await __resetBrowserScreencastForTests();
  __resetBrowserRegistryForTests();
});

afterEach(async () => {
  await __resetBrowserScreencastForTests();
  __resetBrowserRegistryForTests();
});

describe('browser screencast feed', () => {
  it('restarts the screencast on the new page when the script browser switches pages', async () => {
    const first = makeFakeSession('script:chat-1', 'http://localhost:4200/');
    const second = makeFakeSession('unused', 'http://localhost:4200/series/3');
    let current: unknown = first.page;
    const session: BrowserSession = {
      ...first.session,
      get page() {
        return current;
      },
      context: {
        newCDPSession: vi.fn(async (p: unknown) => (p === first.page ? first.cdp : second.cdp)),
      },
    };
    __registerBrowserSessionForTests(session);
    const a = makeViewer('a');
    attachBrowserScreencastViewer('chat-1', a.viewer);
    await vi.waitFor(() => expect(a.states.at(-1)?.status).toBe('live'));
    expect(a.states.at(-1)?.surface).toBe('script');
    expect(first.cdp.sent.map((c) => c.method)).toContain('Page.startScreencast');

    current = second.page;
    notifyBrowserSessionPageChanged('script:chat-1');

    await vi.waitFor(() =>
      expect(second.cdp.sent.map((c) => c.method)).toContain('Page.startScreencast'),
    );
    expect(first.cdp.sent.map((c) => c.method)).toContain('Page.stopScreencast');
    await vi.waitFor(() => expect(a.states.at(-1)?.url).toBe('http://localhost:4200/series/3'));
  });

  it('refuses URL-bar navigation on the script browser', async () => {
    const { session } = makeFakeSession('script:chat-1', 'http://localhost:4200/');
    __registerBrowserSessionForTests(session);
    const a = makeViewer('a');
    attachBrowserScreencastViewer('chat-1', a.viewer);
    await vi.waitFor(() => expect(a.states.at(-1)?.status).toBe('live'));

    const r = await navigateBrowserViewer('chat-1', 'https://example.com/');

    expect(r).toMatchObject({ ok: false, code: 'refused' });
  });

  it('starts a CDP screencast for the first viewer, fans frames out, and acks each one', async () => {
    const { session, cdp } = makeFakeSession('chat-1');
    __registerBrowserSessionForTests(session);
    const a = makeViewer('a');
    const detachA = attachBrowserScreencastViewer('chat-1', a.viewer);
    await vi.waitFor(() => expect(a.states.at(-1)?.status).toBe('live'));

    expect(cdp.sent.map((c) => c.method)).toContain('Page.startScreencast');
    expect(a.states.at(-1)).toMatchObject({
      status: 'live',
      url: 'https://example.com/',
      viewport: { width: 1280, height: 720 },
    });

    cdp.emit('Page.screencastFrame', {
      data: 'AAAA',
      metadata: { deviceWidth: 640, deviceHeight: 360 },
      sessionId: 7,
    });
    expect(a.frames).toHaveLength(1);
    expect(a.frames[0]).toMatchObject({
      data: 'AAAA',
      width: 640,
      height: 360,
      viewportWidth: 1280,
      viewportHeight: 720,
      url: 'https://example.com/',
    });
    await vi.waitFor(() =>
      expect(cdp.sent).toContainEqual({
        method: 'Page.screencastFrameAck',
        params: { sessionId: 7 },
      }),
    );

    // A late viewer joins the existing feed: no second screencast, gets the last frame.
    const b = makeViewer('b');
    const detachB = attachBrowserScreencastViewer('chat-1', b.viewer);
    expect(cdp.sent.filter((c) => c.method === 'Page.startScreencast')).toHaveLength(1);
    expect(b.states.at(-1)?.status).toBe('live');
    expect(b.frames).toHaveLength(1);

    detachA();
    // Feed still alive for b — no stop yet.
    expect(cdp.sent.map((c) => c.method)).not.toContain('Page.stopScreencast');
    detachB();
    await vi.waitFor(() => expect(cdp.sent.map((c) => c.method)).toContain('Page.stopScreencast'));
    await vi.waitFor(() => expect(cdp.detached).toBe(1));
  });

  it('seeds one captured frame on attach so a static, already-loaded page is not blank', async () => {
    const { session, cdp } = makeFakeSession('chat-seed');
    cdp.captureScreenshotData = 'SEEDFRAME';
    __registerBrowserSessionForTests(session);
    const v = makeViewer('seed');
    attachBrowserScreencastViewer('chat-seed', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));

    // No Page.screencastFrame event is ever emitted (the page is static), yet
    // the viewer must still paint from the forced capture.
    await vi.waitFor(() => expect(v.frames).toHaveLength(1));
    expect(cdp.sent.map((c) => c.method)).toContain('Page.captureScreenshot');
    expect(v.frames[0]).toMatchObject({
      data: 'SEEDFRAME',
      viewportWidth: 1280,
      viewportHeight: 720,
      url: 'https://example.com/',
    });

    // A real screencast frame supersedes the seed rather than duplicating it.
    cdp.emit('Page.screencastFrame', {
      data: 'REALFRAME',
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
      sessionId: 3,
    });
    expect(v.frames).toHaveLength(2);
    expect(v.frames[1]).toMatchObject({ data: 'REALFRAME' });
  });

  it('does not seed a frame when CDP cannot produce a screenshot (no capture data)', async () => {
    const { session, cdp } = makeFakeSession('chat-noseed');
    // captureScreenshotData stays null → send() returns {} with no data.
    __registerBrowserSessionForTests(session);
    const v = makeViewer('noseed');
    attachBrowserScreencastViewer('chat-noseed', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    // Give any pending seed a chance to run, then assert it produced nothing.
    await Promise.resolve();
    expect(v.frames).toHaveLength(0);
    void cdp;
  });

  it('holds the browser open while a viewer is attached and releases on detach', async () => {
    const { session } = makeFakeSession('chat-hold');
    __registerBrowserSessionForTests(session);
    const v = makeViewer('v');
    const detach = attachBrowserScreencastViewer('chat-hold', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    expect(browserToolOpsInFlight('chat-hold')).toBe(1);
    detach();
    expect(browserToolOpsInFlight('chat-hold')).toBe(0);
  });

  it('reports waiting before the agent opens a browser, then goes live when it launches', async () => {
    const v = makeViewer('early');
    attachBrowserScreencastViewer('chat-2', v.viewer);
    expect(v.states).toEqual([{ status: 'waiting', url: null, viewport: null, surface: null }]);
    expect(getBrowserScreencastState('chat-2').status).toBe('waiting');

    const { session, cdp } = makeFakeSession('chat-2');
    __registerBrowserSessionForTests(session);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    expect(cdp.sent.map((c) => c.method)).toContain('Page.startScreencast');

    // Session goes away (idle close / explicit close op): viewers learn, feed
    // falls back to waiting so a relaunch re-attaches.
    __unregisterBrowserSessionForTests('chat-2');
    expect(v.states.at(-1)?.status).toBe('closed');
    expect(getBrowserScreencastState('chat-2').status).toBe('waiting');
    expect(browserToolOpsInFlight('chat-2')).toBe(0);
  });

  it('mirrors the preview-drive Chromium when that is the live session', async () => {
    const { session, cdp } = makeFakeSession('preview:chat-3');
    __registerBrowserSessionForTests(session);
    const v = makeViewer('v');
    attachBrowserScreencastViewer('chat-3', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    expect(v.states.at(-1)).toMatchObject({
      status: 'live',
      surface: 'preview',
      url: 'https://example.com/',
    });
    expect(cdp.sent.map((c) => c.method)).toContain('Page.startScreencast');
  });

  it('goes live when preview Chromium launches after the pane attached', async () => {
    const v = makeViewer('early-preview');
    attachBrowserScreencastViewer('chat-4', v.viewer);
    expect(v.states.at(-1)?.status).toBe('waiting');

    const { session, cdp } = makeFakeSession('preview:chat-4');
    __registerBrowserSessionForTests(session);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    expect(v.states.at(-1)?.surface).toBe('preview');
    expect(cdp.sent.map((c) => c.method)).toContain('Page.startScreencast');
  });

  it('switches from public-web to preview when the agent starts driving preview', async () => {
    const web = makeFakeSession('chat-5', 'https://example.com/web');
    const preview = makeFakeSession('preview:chat-5', 'http://127.0.0.1:4123/app');
    __registerBrowserSessionForTests(web.session);
    __registerBrowserSessionForTests(preview.session);

    const v = makeViewer('switch');
    attachBrowserScreencastViewer('chat-5', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));
    // Both idle → prefer preview so verify is visible.
    expect(v.states.at(-1)?.surface).toBe('preview');

    incrementBrowserToolOpEntered('chat-5');
    await vi.waitFor(() => expect(v.states.at(-1)?.surface).toBe('web'));
    notifyBrowserToolOpEnded('chat-5');

    incrementBrowserToolOpEntered('preview:chat-5');
    await vi.waitFor(() => expect(v.states.at(-1)?.surface).toBe('preview'));
    notifyBrowserToolOpEnded('preview:chat-5');
  });
});

describe('human input forwarding', () => {
  it('maps mouse / wheel / key / text input onto the Playwright page', async () => {
    const { session, page } = makeFakeSession('chat-in');
    __registerBrowserSessionForTests(session);

    expect(
      await dispatchBrowserViewerInput('chat-in', { kind: 'mouse', type: 'click', x: 10, y: 20 }),
    ).toEqual({ ok: true });
    expect(page.mouse.click).toHaveBeenCalledWith(10, 20, { button: 'left', clickCount: 1 });

    await dispatchBrowserViewerInput('chat-in', {
      kind: 'wheel',
      x: 1,
      y: 2,
      deltaX: 0,
      deltaY: 120,
    });
    expect(page.mouse.wheel).toHaveBeenCalledWith(0, 120);

    await dispatchBrowserViewerInput('chat-in', { kind: 'key', type: 'press', key: 'a' });
    expect(page.keyboard.type).toHaveBeenCalledWith('a');

    await dispatchBrowserViewerInput('chat-in', { kind: 'key', type: 'press', key: 'Enter' });
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');

    await dispatchBrowserViewerInput('chat-in', {
      kind: 'key',
      type: 'press',
      key: 'a',
      modifiers: { ctrl: true },
    });
    expect(page.keyboard.press).toHaveBeenCalledWith('Control+a');

    await dispatchBrowserViewerInput('chat-in', { kind: 'text', text: 'hello' });
    expect(page.keyboard.insertText).toHaveBeenCalledWith('hello');
  });

  it('refuses input while an agent step is in flight, but not for the feed keepalive hold', async () => {
    const { session, page } = makeFakeSession('chat-busy');
    __registerBrowserSessionForTests(session);
    const v = makeViewer('v');
    attachBrowserScreencastViewer('chat-busy', v.viewer);
    await vi.waitFor(() => expect(v.states.at(-1)?.status).toBe('live'));

    // Only the feed hold: input allowed.
    expect(
      await dispatchBrowserViewerInput('chat-busy', { kind: 'mouse', type: 'click', x: 1, y: 1 }),
    ).toEqual({ ok: true });

    incrementBrowserToolOpEntered('chat-busy');
    const r = await dispatchBrowserViewerInput('chat-busy', {
      kind: 'mouse',
      type: 'click',
      x: 1,
      y: 1,
    });
    expect(r).toMatchObject({ ok: false, code: 'agent_busy' });
    expect(page.mouse.click).toHaveBeenCalledTimes(1);
    notifyBrowserToolOpEnded('chat-busy');
  });

  it('reports no_browser when the agent has not opened one', async () => {
    expect(
      await dispatchBrowserViewerInput('nope', { kind: 'mouse', type: 'click', x: 1, y: 1 }),
    ).toMatchObject({ ok: false, code: 'no_browser' });
    expect(await navigateBrowserViewer('nope', 'https://example.com')).toMatchObject({
      ok: false,
      code: 'no_browser',
    });
  });

  it('human URL-bar navigation runs the same egress policy as the agent navigate op', async () => {
    const { session, page } = makeFakeSession('chat-nav');
    __registerBrowserSessionForTests(session);

    const refused = await navigateBrowserViewer('chat-nav', 'http://localhost:3000/');
    expect(refused).toMatchObject({ ok: false, code: 'refused' });
    expect((refused as { message: string }).message).toContain('localhost is not allowed');
    expect(page.goto).not.toHaveBeenCalled();

    const ok = await navigateBrowserViewer('chat-nav', 'https://example.org/docs');
    expect(ok).toEqual({ ok: true, url: 'https://example.org/docs' });
    expect(page.goto).toHaveBeenCalled();
  });

  it('lets the human stay on the preview origin and refuses leaving it', async () => {
    const { session, page } = makeFakeSession('preview:chat-nav-p', 'http://127.0.0.1:4123/');
    __registerBrowserSessionForTests(session);

    const ok = await navigateBrowserViewer('chat-nav-p', 'http://127.0.0.1:4123/make');
    expect(ok).toEqual({ ok: true, url: 'http://127.0.0.1:4123/make' });
    expect(page.goto).toHaveBeenCalled();

    const refused = await navigateBrowserViewer('chat-nav-p', 'https://example.org/');
    expect(refused).toMatchObject({ ok: false, code: 'refused' });
  });

  it('translates DOM key names to Playwright key chords', () => {
    expect(playwrightKeyFromDomKey('a')).toBe('a');
    expect(playwrightKeyFromDomKey(' ')).toBe('Space');
    expect(playwrightKeyFromDomKey('Enter')).toBe('Enter');
    expect(playwrightKeyFromDomKey('ArrowLeft', { shift: true })).toBe('Shift+ArrowLeft');
    expect(playwrightKeyFromDomKey('c', { ctrl: true, alt: true })).toBe('Control+Alt+c');
    expect(playwrightKeyFromDomKey('')).toBeNull();
  });
});

describe('demo recording of human input', () => {
  it('records accepted human input on the pane surface, and nothing while the agent drives', async () => {
    const { session, page } = makeFakeSession('chat-rec');
    (page as { evaluate: unknown }).evaluate = vi.fn(async (script: string) =>
      pageRead(script, (mode) =>
        mode === 'focus'
          ? { selector: '#q', text: 'Search', tag: 'input', sensitive: false }
          : { selector: 'a#docs', text: 'Docs', tag: 'a', sensitive: false },
      ),
    );
    __registerBrowserSessionForTests(session);
    const saved: unknown[] = [];
    browserDemoRecorder.configure({
      save: async (r) => {
        saved.push(r);
        return { id: 'a', filename: 'f.json', url: '/u' };
      },
    });
    try {
      browserDemoRecorder.start('chat-rec');
      await dispatchBrowserViewerInput('chat-rec', { kind: 'mouse', type: 'down', x: 5, y: 6 });
      await dispatchBrowserViewerInput('chat-rec', { kind: 'text', text: 'vitest' });
      incrementBrowserToolOpEntered('chat-rec');
      await dispatchBrowserViewerInput('chat-rec', { kind: 'key', type: 'press', key: 'Enter' });
      notifyBrowserToolOpEnded('chat-rec');
      expect(await navigateBrowserViewer('chat-rec', 'https://example.org/')).toMatchObject({
        ok: true,
      });
      const out = await browserDemoRecorder.stop('chat-rec');
      expect(out?.startUrl).toBe('https://example.com/');
      expect(out?.steps).toEqual([
        expect.objectContaining({ type: 'click', selector: 'a#docs', text: 'Docs', x: 5, y: 6 }),
        expect.objectContaining({ type: 'type', selector: '#q', text: 'vitest', masked: false }),
        expect.objectContaining({
          type: 'navigate',
          url: 'https://example.org/',
          source: 'url_bar',
        }),
      ]);
      expect(saved).toHaveLength(1);
    } finally {
      browserDemoRecorder.resetForTests();
    }
  });

  it('refuses queued human input when an agent step starts while it waits on inspection', async () => {
    const { session, page } = makeFakeSession('chat-race');
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((r) => (releaseInspect = r));
    const inspecting = vi.fn();
    (page as { evaluate: unknown }).evaluate = vi.fn(async (script: string) => {
      inspecting();
      await inspectGate;
      return pageRead(script, () => ({
        selector: 'button#buy',
        text: 'Buy',
        tag: 'button',
        sensitive: false,
      }));
    });
    __registerBrowserSessionForTests(session);
    browserDemoRecorder.configure({
      save: async () => ({ id: 'a', filename: 'f.json', url: '/u' }),
    });
    try {
      browserDemoRecorder.start('chat-race');
      const pending = dispatchBrowserViewerInput('chat-race', {
        kind: 'mouse',
        type: 'down',
        x: 1,
        y: 1,
      });
      await vi.waitFor(() => expect(inspecting).toHaveBeenCalled());
      incrementBrowserToolOpEntered('chat-race');
      releaseInspect();
      expect(await pending).toMatchObject({ ok: false, code: 'agent_busy' });
      expect(page.mouse.down).not.toHaveBeenCalled();
      notifyBrowserToolOpEnded('chat-race');
      expect((await browserDemoRecorder.stop('chat-race'))?.steps).toEqual([]);
    } finally {
      browserDemoRecorder.resetForTests();
    }
  });

  it('credits an agent navigation between polls to the agent (op activity wiring)', async () => {
    const { session, page } = makeFakeSession('chat-agentnav');
    __registerBrowserSessionForTests(session);
    browserDemoRecorder.configure({
      save: async () => ({ id: 'a', filename: 'f.json', url: '/u' }),
    });
    try {
      browserDemoRecorder.start('chat-agentnav');
      // The whole agent op happens well inside one poll interval.
      incrementBrowserToolOpEntered('chat-agentnav');
      await page.goto('https://example.com/agent-did-this');
      notifyBrowserToolOpEnded('chat-agentnav');
      const out = await browserDemoRecorder.stop('chat-agentnav');
      expect(out?.steps).toEqual([]);
    } finally {
      browserDemoRecorder.resetForTests();
    }
  });

  it('queues URL-bar navigation behind input still waiting on inspection', async () => {
    const { session, page } = makeFakeSession('chat-navq');
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((r) => (releaseInspect = r));
    const order: string[] = [];
    (page as { evaluate: unknown }).evaluate = vi.fn(async (script: string) => {
      await inspectGate;
      return pageRead(script, () => ({
        selector: 'button#add',
        text: 'Add to cart',
        tag: 'button',
        sensitive: false,
      }));
    });
    page.mouse.down.mockImplementation(async () => {
      order.push(`down@${page.url()}`);
    });
    page.goto.mockImplementation(async (u: string) => {
      order.push('goto');
      (page as { url: () => string }).url = () => u;
    });
    __registerBrowserSessionForTests(session);
    browserDemoRecorder.configure({
      save: async () => ({ id: 'a', filename: 'f.json', url: '/u' }),
    });
    try {
      browserDemoRecorder.start('chat-navq');
      const clicked = dispatchBrowserViewerInput('chat-navq', {
        kind: 'mouse',
        type: 'down',
        x: 1,
        y: 1,
      });
      const navigated = navigateBrowserViewer('chat-navq', 'https://example.org/');
      await new Promise((r) => setTimeout(r, 10));
      expect(order).toEqual([]);
      releaseInspect();
      await Promise.all([clicked, navigated]);
      expect(order).toEqual(['down@https://example.com/', 'goto']);
      const out = await browserDemoRecorder.stop('chat-navq');
      expect(out?.steps).toEqual([
        expect.objectContaining({
          type: 'click',
          url: 'https://example.com/',
          selector: 'button#add',
        }),
        expect.objectContaining({ type: 'navigate', source: 'url_bar' }),
      ]);
    } finally {
      browserDemoRecorder.resetForTests();
    }
  });

  it('does not trust an inspection the agent invalidated before it resolved', async () => {
    const { session, page } = makeFakeSession('chat-stale');
    let focused = { selector: '#q', text: 'Search', tag: 'input', sensitive: false };
    let first = true;
    (page as { evaluate: unknown }).evaluate = vi.fn(async (script: string) => {
      const seen = focused;
      if (first) {
        first = false;
        // A whole agent op runs (and ends) while the first inspection is in flight.
        incrementBrowserToolOpEntered('chat-stale');
        focused = { selector: '#pw', text: 'Password', tag: 'input', sensitive: true };
        notifyBrowserToolOpEnded('chat-stale');
      }
      return pageRead(script, () => seen);
    });
    __registerBrowserSessionForTests(session);
    browserDemoRecorder.configure({
      save: async () => ({ id: 'a', filename: 'f.json', url: '/u' }),
    });
    try {
      browserDemoRecorder.start('chat-stale');
      expect(
        await dispatchBrowserViewerInput('chat-stale', { kind: 'text', text: 'hunter2' }),
      ).toEqual({
        ok: true,
      });
      const out = await browserDemoRecorder.stop('chat-stale');
      expect(out?.steps).toEqual([expect.objectContaining({ type: 'type', masked: true })]);
      expect(JSON.stringify(out)).not.toContain('hunter2');
    } finally {
      browserDemoRecorder.resetForTests();
    }
  });
});

it('streams an open dialog to existing and late viewers, then clears both', async () => {
  const f = makeFakeSession('chat-dialog');
  const context = Object.assign(new EventEmitter(), f.context);
  f.session.context = context;
  __registerBrowserSessionForTests(f.session);
  const first = makeViewer('first');
  attachBrowserScreencastViewer('chat-dialog', first.viewer);
  await vi.waitFor(() => expect(first.states.at(-1)?.status).toBe('live'));
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const answered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const step = withBrowserDialogs(f.session, {}, async () => {
      context.emit('dialog', {
        type: () => 'confirm',
        message: () => 'Proceed?',
        page: () => f.page,
        dismiss: async () => finish(),
      });
      await answered;
      return { markdown: 'Clicked' };
    });
    expect(first.states.at(-1)?.dialog).toEqual({ type: 'confirm', message: 'Proceed?' });
    const late = makeViewer('late');
    attachBrowserScreencastViewer('chat-dialog', late.viewer);
    expect(late.states.at(-1)?.dialog).toEqual(first.states.at(-1)?.dialog);
    await vi.advanceTimersByTimeAsync(10_000);
    await step;
    expect(first.states.at(-1)?.dialog).toBeNull();
    expect(late.states.at(-1)?.dialog).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
