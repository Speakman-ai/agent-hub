import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  DEBUG_BROWSER_PARTITION,
  DEBUG_BROWSER_WEB_PREFERENCES,
  INTERNAL_PORT_MESSAGE,
  MAX_BROWSER_TABS,
  SCHEME_MESSAGE,
  FILE_MESSAGE,
  pageNavigationRefusal,
  configureDebugBrowserSession,
  createDebugBrowser,
  debugBrowserPermission,
  debugBrowserUserAgent,
  createInternalAddressFilter,
  fetchFaviconDataUrl,
  newWindowLoadOptions,
  isInternalAddress,
  isLocalIp,
  isLoopbackHost,
  normalizeBrowserInput,
  parseBrowserCommand,
  refusalFor,
  type BrowserState,
  type DebugBrowserSession,
  type TabView,
} from './debug-browser.js';
import { stripComments } from '../shared/sourceComments.js';

const here = path.dirname(fileURLToPath(import.meta.url));

class FakeTabContents extends EventEmitter {
  static nextId = 100;
  id = FakeTabContents.nextId++;
  url = '';
  title = '';
  loading = false;
  destroyed = false;
  focused = 0;
  devtools: unknown[] = [];
  openHandler: ((d: any) => any) | null = null;
  loadURL = vi.fn(async (url: string) => {
    this.url = url;
  });
  reload = vi.fn();
  stop = vi.fn();
  history: string[] = [];
  navigationHistory = {
    canGoBack: () => this.history.length > 0,
    canGoForward: () => false,
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  isLoading() {
    return this.loading;
  }
  isDestroyed() {
    return this.destroyed;
  }
  isCrashed() {
    return false;
  }
  focus() {
    this.focused += 1;
  }
  close() {
    this.destroyed = true;
  }
  openDevTools(options: unknown) {
    this.devtools.push(options);
  }
  isDevToolsOpened() {
    return this.devtools.length > 0;
  }
  setWindowOpenHandler(h: (d: any) => any) {
    this.openHandler = h;
  }
}

function setup(opts: { ports?: number[] } = {}) {
  const views: Array<TabView & { webContents: FakeTabContents; adopted: unknown }> = [];
  const attached = new Set<TabView>();
  const states: BrowserState[] = [];
  const browser = createDebugBrowser({
    createView: (adopt) => {
      const wc = (adopt as FakeTabContents | undefined) ?? new FakeTabContents();
      const view = {
        webContents: wc,
        adopted: adopt,
        bounds: null as unknown,
        setBounds(b: unknown) {
          this.bounds = b;
        },
        setVisible: vi.fn(),
      };
      views.push(view as never);
      return view as never;
    },
    attach: (v) => attached.add(v),
    detach: (v) => attached.delete(v),
    internalPorts: () => opts.ports ?? [4100, 4200, 3051],
    onState: (s) => states.push(s),
  });
  browser.setBounds({ x: 0, y: 72, width: 600, height: 500 });
  browser.setVisible(true);
  return { browser, views, attached, states, last: () => states.at(-1)! };
}

function fire(wc: EventEmitter, event: string, ...args: unknown[]) {
  wc.emit(event, ...args);
}

describe('address bar input', () => {
  it('takes bare hosts and dev server addresses', () => {
    expect(normalizeBrowserInput('localhost:3000')).toEqual({
      ok: true,
      url: 'http://localhost:3000/',
    });
    expect(normalizeBrowserInput('127.0.0.1:5173/app')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:5173/app',
    });
    expect(normalizeBrowserInput('example.com')).toEqual({ ok: true, url: 'https://example.com' });
    expect(normalizeBrowserInput('  https://example.com/a?b=1 ')).toEqual({
      ok: true,
      url: 'https://example.com/a?b=1',
    });
    expect(normalizeBrowserInput('localhost')).toEqual({ ok: true, url: 'http://localhost/' });
    expect(normalizeBrowserInput('myapp.localhost:8080')).toMatchObject({ ok: true });
  });

  it('refuses text that is not an address, with a hint, and never searches', () => {
    for (const text of ['', 'how do I center a div', 'foo', 'http://']) {
      const out = normalizeBrowserInput(text);
      expect(out.ok, text).toBe(false);
    }
  });

  it('refuses typed file and other non-web schemes', () => {
    for (const text of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'chrome://settings',
      'data:text/html,x',
    ]) {
      expect(normalizeBrowserInput(text)).toEqual({ ok: false, message: SCHEME_MESSAGE });
    }
  });
});

describe('what the browser refuses to load', () => {
  const ports = [4100, 4200, 3051];
  it("refuses the app's own loopback ports under every loopback name", () => {
    for (const url of [
      'http://127.0.0.1:4100/',
      'http://localhost:4200/login',
      'http://[::1]:3051/api',
      'http://0.0.0.0:3051/',
      'http://127.0.0.2:4100/',
    ]) {
      expect(refusalFor(url, ports), url).toBe(INTERNAL_PORT_MESSAGE);
    }
  });

  it('loads other local dev servers and public sites', () => {
    expect(refusalFor('http://localhost:3000/', ports)).toBeNull();
    expect(refusalFor('https://example.com:4100/', ports)).toBeNull();
    expect(refusalFor('about:blank', ports)).toBeNull();
  });

  it('refuses non-web schemes typed or sent by the agent, and only files from pages', () => {
    expect(refusalFor('file:///Users/me/.ssh/id_rsa', ports)).toBe(SCHEME_MESSAGE);
    expect(refusalFor('vscode://file/x', ports)).toBe(SCHEME_MESSAGE);
    expect(pageNavigationRefusal('file:///Users/me/.ssh/id_rsa', ports)).toBe(FILE_MESSAGE);
    expect(pageNavigationRefusal('http://127.0.0.1:4100/', ports)).toBe(INTERNAL_PORT_MESSAGE);
    expect(pageNavigationRefusal('chrome-extension://abc/index.html', ports)).toBeNull();
    expect(pageNavigationRefusal('blob:https://example.com/1', ports)).toBeNull();
  });
});

describe('which addresses are this machine', () => {
  it('knows loopback and unspecified addresses in every IPv4 and IPv6 form', () => {
    for (const ip of [
      '127.0.0.1',
      '127.9.8.7',
      '0.0.0.0',
      '::1',
      '::',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:0:0',
      '::7f00:1',
      '::ffff:7f01:203',
    ]) {
      expect(isLocalIp(ip), ip).toBe(true);
    }
    for (const ip of ['128.0.0.1', '10.0.0.1', '::2', '2001:db8::1', '::ffff:808:808']) {
      expect(isLocalIp(ip), ip).toBe(false);
    }
    expect(isLocalIp('example.com')).toBeNull();
    expect(isLocalIp('1.2.3')).toBeNull();
  });

  it("counts this machine's interface addresses, in any IPv6 spelling", () => {
    expect(isLocalIp('192.168.1.20', ['192.168.1.20'])).toBe(true);
    expect(isLocalIp('::ffff:c0a8:114', ['192.168.1.20'])).toBe(true);
    expect(isLocalIp('fe80:0:0:0:0:0:0:5', ['fe80::5'])).toBe(true);
    expect(isLocalIp('192.168.1.21', ['192.168.1.20'])).toBe(false);
  });

  it('reads URL host names as the URL parser writes them', () => {
    for (const host of ['[::1]', '[::ffff:7f00:1]', 'localhost.', 'app.localhost', 'LOCALHOST']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    expect(new URL('http://[::ffff:127.0.0.1]:4100/').hostname).toBe('[::ffff:7f00:1]');
    expect(refusalFor('http://[::ffff:127.0.0.1]:4100/', [4100])).toBe(INTERNAL_PORT_MESSAGE);
    expect(refusalFor('http://2130706433:4100/', [4100])).toBe(INTERNAL_PORT_MESSAGE);
    expect(refusalFor('http://192.168.1.20:4100/', [4100], ['192.168.1.20'])).toBe(
      INTERNAL_PORT_MESSAGE,
    );
  });

  it('resolves names on the app ports only, and refuses when a name does not resolve', async () => {
    const resolveHost = vi.fn(async (host: string) => {
      if (host === 'down.example') throw new Error('ERR_NAME_NOT_RESOLVED');
      return { endpoints: [{ address: host === 'local.example' ? '::1' : '203.0.113.5' }] };
    });
    const blocked = createInternalAddressFilter({
      internalPorts: () => [4100],
      localAddresses: () => [],
      resolveHost,
    });
    expect(await blocked('https://local.example:4100/')).toBe(true);
    expect(await blocked('https://far.example:4100/')).toBe(false);
    expect(await blocked('https://down.example:4100/')).toBe(true);
    expect(await blocked('http://203.0.113.5:4100/')).toBe(false);
    expect(resolveHost).toHaveBeenCalledTimes(3);
    expect(await blocked('https://local.example/')).toBe(false);
    expect(resolveHost).toHaveBeenCalledTimes(3);
  });
});

describe('requests to the app itself', () => {
  it('covers http, https, ws and wss with their default ports', () => {
    expect(isInternalAddress('ws://127.0.0.1:4100/', [4100])).toBe(true);
    expect(isInternalAddress('wss://[::1]:4100/', [4100])).toBe(true);
    expect(isInternalAddress('ws://localhost/', [80])).toBe(true);
    expect(isInternalAddress('wss://localhost/', [443])).toBe(true);
    expect(isInternalAddress('http://localhost/', [443])).toBe(false);
    expect(isInternalAddress('ws://example.com:4100/', [4100])).toBe(false);
    expect(isInternalAddress('data:text/plain,4100', [4100])).toBe(false);
    expect(isInternalAddress('not a url', [4100])).toBe(false);
  });
});

describe('favicons', () => {
  const png = (bytes: number[], type = 'image/png', status = 200) =>
    new Response(new Uint8Array(bytes), { status, headers: { 'content-type': type } });

  it('fetches a favicon through the given fetch and returns it as a data URL', async () => {
    const fetchImpl = vi.fn(async () => png([1, 2, 3]));
    await expect(
      fetchFaviconDataUrl(fetchImpl, 'https://example.com/favicon.ico', async () => false),
    ).resolves.toBe('data:image/png;base64,AQID');
    expect(fetchImpl).toHaveBeenCalledWith('https://example.com/favicon.ico', {
      signal: expect.any(AbortSignal),
    });
  });

  it('never fetches internal ports or non-web URLs, and drops what is not a small image', async () => {
    const fetchImpl = vi.fn(async () => png([1]));
    const blocked = async (u: string) => u.includes(':4100');
    for (const url of ['http://127.0.0.1:4100/favicon.ico', 'file:///etc/hosts', 'ftp://x/y']) {
      await expect(fetchFaviconDataUrl(fetchImpl, url, blocked)).resolves.toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    const html = vi.fn(async () => png([1], 'text/html'));
    await expect(fetchFaviconDataUrl(html, 'https://e.com/f', blocked)).resolves.toBeNull();
    const missing = vi.fn(async () => png([1], 'image/png', 404));
    await expect(fetchFaviconDataUrl(missing, 'https://e.com/f', blocked)).resolves.toBeNull();
    const huge = vi.fn(async () => png(new Array(70_000).fill(0)));
    await expect(fetchFaviconDataUrl(huge, 'https://e.com/f', blocked)).resolves.toBeNull();
    await expect(
      fetchFaviconDataUrl(fetchImpl, 'data:image/png;base64,AQID', blocked),
    ).resolves.toBe('data:image/png;base64,AQID');
  });

  it('cancels an oversized or endless favicon stream instead of reading it all', async () => {
    let pulls = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(16 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(endless, { headers: { 'content-type': 'image/png' } });
    await expect(
      fetchFaviconDataUrl(
        async () => res,
        'https://e.com/f',
        async () => false,
      ),
    ).resolves.toBeNull();
    expect(cancelled).toBe(true);
    // The cap is 64 KB: a handful of 16 KB chunks, not the whole stream.
    expect(pulls).toBeLessThanOrEqual(7);

    // A declared length over the cap is refused before reading.
    const declared = vi.fn();
    const big = new Response(
      new ReadableStream({
        pull: declared,
      }),
      { headers: { 'content-type': 'image/png', 'content-length': String(10 * 1024 * 1024) } },
    );
    await expect(
      fetchFaviconDataUrl(
        async () => big,
        'https://e.com/f',
        async () => false,
      ),
    ).resolves.toBeNull();
  });

  it('gives up on a favicon server that stalls', async () => {
    const stalled = (_url: string, init: { signal: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    const started = performance.now();
    await expect(
      fetchFaviconDataUrl(stalled, 'https://e.com/f', async () => false, 20),
    ).resolves.toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('puts only data URLs in tab state, never the URL the page named', async () => {
    const loadFavicon = vi.fn(async () => 'data:image/png;base64,AQID');
    const states: BrowserState[] = [];
    const wc = new FakeTabContents();
    const browser = createDebugBrowser({
      createView: () => ({ webContents: wc, setBounds() {}, setVisible() {} }) as never,
      attach() {},
      detach() {},
      internalPorts: () => [],
      onState: (st) => states.push(st),
      loadFavicon,
    });
    browser.open('example.com');
    wc.emit('page-favicon-updated', {}, ['https://example.com/favicon.ico']);
    expect(states.at(-1)!.tabs[0].favicon).toBeNull();
    await vi.waitFor(() =>
      expect(states.at(-1)!.tabs[0].favicon).toBe('data:image/png;base64,AQID'),
    );
    expect(loadFavicon).toHaveBeenCalledWith('https://example.com/favicon.ico');
    expect(states.some((st) => st.tabs.some((t) => t.favicon?.startsWith('http')))).toBe(false);
  });

  it("the window page's CSP allows data: images only", () => {
    const html = readFileSync(path.join(here, 'code-mode-shell.html'), 'utf8');
    const csp = /content="([^"]*default-src[^"]*)"/.exec(html)![1];
    expect(csp).toContain('img-src data:');
    expect(csp).not.toMatch(/img-src[^;]*https?:/);
  });

  it('main fetches favicons through the browser partition', () => {
    const main = stripComments('main.ts', readFileSync(path.join(here, 'main.ts'), 'utf8'));
    expect(main).toMatch(
      /\.fromPartition\(DEBUG_BROWSER_PARTITION\)\s*\.fetch\(u, \{ credentials: 'omit', redirect: 'error', signal: init\.signal \}\)/,
    );
  });
});

describe('the browser profile', () => {
  it('is its own persistent partition, never the default session or the editor partition', () => {
    expect(DEBUG_BROWSER_PARTITION).toBe('persist:agent-hub-debug-browser');
    expect(DEBUG_BROWSER_PARTITION).not.toBe('persist:code-mode');
  });

  it('hardens every tab and attaches no preload', () => {
    expect(DEBUG_BROWSER_WEB_PREFERENCES).toMatchObject({
      partition: DEBUG_BROWSER_PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    });
    expect('preload' in DEBUG_BROWSER_WEB_PREFERENCES).toBe(false);
  });

  it('denies permission requests, except sanitized clipboard writes', () => {
    for (const p of [
      'media',
      'geolocation',
      'notifications',
      'clipboard-read',
      'midi',
      'openExternal',
    ]) {
      expect(debugBrowserPermission(p), p).toBe(false);
    }
    expect(debugBrowserPermission('clipboard-sanitized-write')).toBe(true);
  });

  it('drops the Electron and app tokens from the user agent', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) agent-hub/1.2.3 Chrome/140.0.0.0 Electron/42.1.0 Safari/537.36';
    expect(debugBrowserUserAgent(ua, 'agent-hub')).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    );
  });

  it('sets up permissions, downloads and the request filter on the partition', async () => {
    let request: ((wc: unknown, p: string, cb: (g: boolean) => void) => void) | null = null;
    let check: ((wc: unknown, p: string) => boolean) | null = null;
    let download: ((e: unknown, item: any) => void) | null = null;
    let filter: ((d: { url: string }, cb: (r: { cancel?: boolean }) => void) => void) | null = null;
    const ses: DebugBrowserSession = {
      setPermissionRequestHandler: (h) => (request = h),
      setPermissionCheckHandler: (h) => (check = h),
      getUserAgent: () => 'UA Electron/42.0.0',
      setUserAgent: vi.fn(),
      on: (_e, l) => (download = l),
      resolveHost: async (host) => ({
        endpoints: [{ address: host === 'rebind.example' ? '127.0.0.1' : '93.184.216.34' }],
      }),
      webRequest: { onBeforeRequest: (l) => (filter = l) },
    };
    configureDebugBrowserSession(ses, {
      internalPorts: () => [4100],
      localAddresses: () => ['192.168.1.20'],
      downloadsDir: '/Users/me/Downloads',
      appName: 'agent-hub',
    });
    const granted = vi.fn();
    request!(null, 'media', granted);
    expect(granted).toHaveBeenCalledWith(false);
    expect(check!(null, 'geolocation')).toBe(false);
    expect(ses.setUserAgent).toHaveBeenCalledWith('UA');

    const item = { getFilename: () => 'report.pdf', setSaveDialogOptions: vi.fn() };
    download!({}, item);
    expect(item.setSaveDialogOptions).toHaveBeenCalledWith({
      title: 'Save download',
      defaultPath: '/Users/me/Downloads/report.pdf',
    });

    const decide = (url: string) =>
      new Promise<boolean | undefined>((resolve) => filter!({ url }, (r) => resolve(r.cancel)));
    expect(await decide('http://127.0.0.1:4100/static/app.js')).toBe(true);
    // WebSockets to the app's own listeners are cancelled too.
    expect(await decide('ws://127.0.0.1:4100/stable-x')).toBe(true);
    expect(await decide('wss://localhost:4100/')).toBe(true);
    // Other spellings of this machine.
    expect(await decide('http://[::ffff:127.0.0.1]:4100/')).toBe(true);
    expect(await decide('ws://[::ffff:7f00:1]:4100/')).toBe(true);
    expect(await decide('http://localhost.:4100/')).toBe(true);
    expect(await decide('http://192.168.1.20:4100/')).toBe(true);
    expect(await decide('http://rebind.example:4100/')).toBe(true);
    // Not this machine, or not one of the app's ports.
    expect(await decide('http://public.example:4100/')).toBe(false);
    expect(await decide('ws://localhost:3000/hmr')).toBe(false);
    expect(await decide('http://localhost:3000/')).toBe(false);
    expect(await decide('data:image/png;base64,AAAA')).toBe(false);
  });

  it('grants geolocation only to a tab main allows it for', () => {
    let check: ((wc: unknown, p: string) => boolean) | null = null;
    let request: ((wc: unknown, p: string, cb: (g: boolean) => void) => void) | null = null;
    const ses = {
      setPermissionRequestHandler: (h: typeof request) => (request = h),
      setPermissionCheckHandler: (h: typeof check) => (check = h),
      getUserAgent: () => 'UA',
      setUserAgent: vi.fn(),
      on: vi.fn(),
      resolveHost: async () => ({ endpoints: [] }),
      webRequest: { onBeforeRequest: vi.fn() },
    } as unknown as DebugBrowserSession;
    configureDebugBrowserSession(ses, {
      internalPorts: () => [],
      downloadsDir: '/d',
      appName: 'a',
      allowPermission: (id, p) => id === 7 && p === 'geolocation',
    });
    expect(check!({ id: 7 }, 'geolocation')).toBe(true);
    expect(check!({ id: 8 }, 'geolocation')).toBe(false);
    expect(check!({ id: 7 }, 'media')).toBe(false);
    const granted = vi.fn();
    request!({ id: 7 }, 'geolocation', granted);
    expect(granted).toHaveBeenCalledWith(true);
  });

  it('main injects no Hub credentials into any browser session', () => {
    const main = stripComments('main.ts', readFileSync(path.join(here, 'main.ts'), 'utf8'));
    expect(main.match(/[\w.]+\.webRequest\.onBeforeSendHeaders/g) ?? []).toEqual([]);
    expect(main).toContain('session.fromPartition(DEBUG_BROWSER_PARTITION)');
  });
});

describe('tab bookkeeping', () => {
  it('opens typed text in a new tab, attaches only the active page, and follows navigation', () => {
    const { browser, views, attached, last } = setup();
    expect(browser.open('localhost:3000')).toEqual({ ok: true, tabId: 1 });
    expect(views[0].webContents.loadURL).toHaveBeenCalledWith('http://localhost:3000/');
    expect(attached.has(views[0])).toBe(true);
    views[0].webContents.title = 'My app';
    fire(views[0].webContents, 'did-navigate', {});
    expect(last().tabs).toEqual([
      expect.objectContaining({ id: 1, title: 'My app', url: 'http://localhost:3000/' }),
    ]);

    // A second tab becomes active; only one page is attached at a time.
    expect(browser.open('example.com', { newTab: true })).toMatchObject({ ok: true, tabId: 2 });
    expect(attached.has(views[0])).toBe(false);
    expect(attached.has(views[1])).toBe(true);
    browser.activate(1);
    expect([...attached]).toEqual([views[0]]);
    expect(last().activeId).toBe(1);
  });

  it('a new tab shows the hint until something loads', () => {
    const { browser, attached, last } = setup();
    expect(browser.newTab()).toBe(1);
    expect(attached.size).toBe(0);
    expect(last().tabs[0]).toMatchObject({ title: 'New Tab', url: '' });
    browser.open('localhost:5173');
    expect(attached.size).toBe(1);
  });

  it('closing the active tab activates its neighbour and frees its process', () => {
    const { browser, views, last } = setup();
    browser.open('localhost:3000');
    browser.open('localhost:3001', { newTab: true });
    browser.open('localhost:3002', { newTab: true });
    browser.activate(2);
    const events: unknown[] = [];
    browser.events.on('tab-closed', (e) => events.push(e));
    browser.closeTab(2);
    expect(views[1].webContents.destroyed).toBe(true);
    expect(last().activeId).toBe(3);
    expect(last().tabs.map((t) => t.id)).toEqual([1, 3]);
    expect(events).toEqual([{ id: 2 }]);
  });

  it(`caps the browser at ${MAX_BROWSER_TABS} tabs`, () => {
    const { browser, last } = setup();
    for (let i = 0; i < MAX_BROWSER_TABS; i++) browser.newTab();
    expect(browser.newTab()).toBeNull();
    expect(browser.open('localhost:3000', { newTab: true })).toMatchObject({ ok: false });
    expect(last().message).toContain(`${MAX_BROWSER_TABS} tabs`);
    expect(last().tabs).toHaveLength(MAX_BROWSER_TABS);
  });

  it('loads a new-window link that comes without a page, with its referrer and form data', () => {
    const { browser, views, attached, last } = setup();
    browser.open('https://app.example.com');
    const referrer = {
      url: 'https://app.example.com/form',
      policy: 'strict-origin-when-cross-origin',
    };
    const postBody = {
      contentType: 'multipart/form-data',
      boundary: 'XYZ',
      data: [{ type: 'rawData', bytes: Buffer.from('a=1') }],
    };
    const response = views[0].webContents.openHandler!({
      url: 'https://app.example.com/result',
      disposition: 'background-tab',
      referrer,
      postBody,
    });
    const created = response.createWindow({});
    expect(created).toBe(views[1].webContents);
    expect(views[1].webContents.loadURL).toHaveBeenCalledWith('https://app.example.com/result', {
      httpReferrer: referrer,
      postData: postBody.data,
      extraHeaders: 'content-type: multipart/form-data; boundary=XYZ',
    });
    expect(last().activeId).toBe(2);
    expect(attached.has(views[1])).toBe(true);
    expect(newWindowLoadOptions(undefined, undefined)).toEqual({});
  });

  it('cycles through tabs both ways', () => {
    const { browser, last } = setup();
    browser.open('localhost:3000');
    browser.open('localhost:3001', { newTab: true });
    browser.open('localhost:3002', { newTab: true });
    browser.cycle(1);
    expect(last().activeId).toBe(1);
    browser.cycle(-1);
    expect(last().activeId).toBe(3);
    browser.cycle(-1);
    expect(last().activeId).toBe(2);
  });

  it('caps the title and URL a page can put in the tab strip', () => {
    const { browser, views, last } = setup();
    browser.open('localhost:3000');
    views[0].webContents.title = 'x'.repeat(100_000);
    views[0].webContents.url = `http://localhost:3000/${'a'.repeat(100_000)}`;
    views[0].webContents.emit('page-title-updated');
    expect(last().tabs[0].title.length).toBeLessThanOrEqual(300);
    expect(last().tabs[0].url.length).toBeLessThanOrEqual(4096);
  });

  it('opens a popup as a tab that keeps its opener', () => {
    const { browser, views, last } = setup();
    browser.open('https://app.example.com');
    const popup = new FakeTabContents();
    const response = views[0].webContents.openHandler!({ url: 'https://auth.example.com/login' });
    expect(response.action).toBe('allow');
    expect(response.createWindow({ webContents: popup })).toBe(popup);
    expect(views[1].adopted).toBe(popup);
    expect(last().tabs).toHaveLength(2);
    expect(last().activeId).toBe(2);
    // The popup names the tab that opened it; the person's own tabs name none.
    expect(last().tabs.map((t) => t.openerId)).toEqual([null, 1]);
    const created: unknown[] = [];
    browser.events.on('tab-created', (e: unknown) => created.push(e));
    browser.open('https://other.example.com', { newTab: true });
    expect(created).toEqual([{ id: 3, openerId: null }]);
  });

  it('shows an adopted popup that Chromium fills without navigating', () => {
    const { browser, views, attached, last } = setup();
    browser.open('https://app.example.com');
    const popup = new FakeTabContents();
    views[0].webContents.openHandler!({ url: 'about:blank' }).createWindow({ webContents: popup });
    // No did-navigate: window.open('') followed by document.write().
    expect(attached.has(views[1])).toBe(true);
    expect(attached.has(views[0])).toBe(false);
    expect(last().activeId).toBe(2);
  });

  it('drops a tab its own page closed, and the next tab becomes active', () => {
    const { browser, views, attached, last } = setup();
    browser.open('https://app.example.com');
    const popup = new FakeTabContents();
    views[0].webContents.openHandler!({ url: 'https://auth.example.com/login' }).createWindow({
      webContents: popup,
    });
    expect(last().activeId).toBe(2);
    const closed: unknown[] = [];
    browser.events.on('tab-closed', (e) => closed.push(e));
    // The popup calls window.close(): Electron destroys it without closeTab.
    popup.destroyed = true;
    popup.emit('destroyed');
    expect(last().tabs.map((t) => t.id)).toEqual([1]);
    expect(last().activeId).toBe(1);
    expect([...attached]).toEqual([views[0]]);
    expect(closed).toEqual([{ id: 2 }]);
    // Idempotent: a second destroyed or a close of the same id is a no-op.
    popup.emit('destroyed');
    expect(browser.closeTab(2)).toBe(false);
    expect(closed).toHaveLength(1);
    // It no longer counts toward the cap.
    for (let i = 1; i < MAX_BROWSER_TABS; i++) expect(browser.newTab()).not.toBeNull();
  });

  it('denies popups to internal ports and past the cap', () => {
    const { browser, views, last } = setup();
    browser.open('https://app.example.com');
    expect(views[0].webContents.openHandler!({ url: 'http://127.0.0.1:4100/' })).toEqual({
      action: 'deny',
    });
    expect(last().message).toBe(INTERNAL_PORT_MESSAGE);
    for (let i = 1; i < MAX_BROWSER_TABS; i++) browser.newTab();
    expect(views[0].webContents.openHandler!({ url: 'https://other.example.com' })).toEqual({
      action: 'deny',
    });
  });

  it('refuses typed internal ports and page navigations to them or to file URLs', () => {
    const { browser, views, last } = setup();
    expect(browser.open('127.0.0.1:4100')).toEqual({ ok: false, message: INTERNAL_PORT_MESSAGE });
    expect(views).toHaveLength(0);
    browser.open('localhost:3000');
    for (const url of ['http://localhost:4200/login', 'file:///etc/hosts']) {
      const e = { preventDefault: vi.fn() };
      fire(views[0].webContents, 'will-navigate', e, url);
      expect(e.preventDefault, url).toHaveBeenCalled();
    }
    const frame = { url: 'file:///etc/hosts', preventDefault: vi.fn() };
    fire(views[0].webContents, 'will-frame-navigate', frame);
    expect(frame.preventDefault).toHaveBeenCalled();
    const ok = { preventDefault: vi.fn() };
    fire(views[0].webContents, 'will-navigate', ok, 'https://example.com/');
    expect(ok.preventDefault).not.toHaveBeenCalled();
    expect(last().message).toBe(FILE_MESSAGE);
  });

  it('lets pages use non-web schemes such as the PDF viewer frame, blob: and data:', () => {
    const { browser, views, last } = setup();
    browser.open('https://files.example.com/plat.pdf');
    const wc = views[0].webContents;
    for (const url of [
      'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html',
      'blob:https://files.example.com/8a1f',
      'data:text/html,<p>hi</p>',
      'about:srcdoc',
    ]) {
      const frame = { url, preventDefault: vi.fn() };
      fire(wc, 'will-frame-navigate', frame);
      expect(frame.preventDefault, url).not.toHaveBeenCalled();
      const nav = { preventDefault: vi.fn() };
      fire(wc, 'will-navigate', nav, url);
      expect(nav.preventDefault, url).not.toHaveBeenCalled();
    }
    expect(wc.openHandler!({ url: 'blob:https://files.example.com/8a1f' })).toMatchObject({
      action: 'allow',
    });
    expect(last().message).toBeNull();
  });

  it("the agent's navigate and new tab go through the same refusals as the address bar", () => {
    const { browser, views } = setup();
    browser.open('localhost:3000');
    const id = browser.state().activeId!;
    expect(browser.navigateTab(id, 'http://127.0.0.1:3051/')).toEqual({
      ok: false,
      message: INTERNAL_PORT_MESSAGE,
    });
    expect(browser.navigateTab(id, 'file:///etc/passwd')).toMatchObject({ ok: false });
    expect(browser.navigateTab(id, 'javascript:alert(1)')).toMatchObject({ ok: false });
    expect(browser.navigateTab(99, 'http://localhost:4000/')).toMatchObject({ ok: false });
    expect(browser.navigateTab(id, 'localhost:4000/x')).toEqual({ ok: true });
    expect(views[0].webContents.loadURL).toHaveBeenLastCalledWith('http://localhost:4000/x');
    expect(browser.openTab('http://localhost:4100/')).toMatchObject({ ok: false });
    const opened = browser.openTab('example.com');
    expect(opened).toMatchObject({ ok: true });
    expect(browser.state().activeId).toBe((opened as { tabId: number }).tabId);
    expect(browser.openTab()).toMatchObject({ ok: true });
  });

  it('back, forward and reload of one tab say when there is nowhere to go', () => {
    const { browser, views } = setup();
    const id = browser.newTab()!;
    expect(browser.historyTab(id, 'reload')).toBe(false);
    expect(browser.historyTab(id, 'back')).toBe(false);
    browser.navigateTab(id, 'localhost:3000');
    views[0].webContents.history.push('x');
    expect(browser.historyTab(id, 'back')).toBe(true);
    expect(views[0].webContents.navigationHistory.goBack).toHaveBeenCalled();
    expect(browser.historyTab(id, 'reload')).toBe(true);
  });

  it("reports a person's clicks and keys in a tab, not pointer moves", () => {
    const { browser, views } = setup();
    const id = browser.newTab()!;
    const seen: unknown[] = [];
    browser.events.on('tab-input', (e) => seen.push(e));
    fire(views[0].webContents, 'input-event', {}, { type: 'mouseMove' });
    fire(views[0].webContents, 'input-event', {}, { type: 'mouseDown' });
    fire(views[0].webContents, 'input-event', {}, { type: 'keyDown' });
    expect(seen).toEqual([
      { id, type: 'mouseDown' },
      { id, type: 'keyDown' },
    ]);
  });

  it('shows a reload affordance for a crashed or hung tab instead of a blank page', () => {
    const { browser, views, attached, last } = setup();
    browser.open('localhost:3000');
    fire(views[0].webContents, 'render-process-gone', {}, { reason: 'crashed' });
    expect(last().tabs[0].crashed).toBe('gone');
    expect(attached.size).toBe(0);
    browser.reload();
    expect(views[0].webContents.reload).toHaveBeenCalled();
    expect(last().tabs[0].crashed).toBeNull();
    expect(attached.size).toBe(1);
    fire(views[0].webContents, 'unresponsive');
    expect(last().tabs[0].crashed).toBe('unresponsive');
    fire(views[0].webContents, 'responsive');
    expect(last().tabs[0].crashed).toBeNull();
  });

  it('opens DevTools for the active tab in its own window', () => {
    const { browser, views } = setup();
    browser.open('localhost:3000');
    browser.openDevTools();
    expect(views[0].webContents.devtools).toEqual([{ mode: 'detach', activate: true }]);
  });

  it('hiding detaches the page but keeps the tab running', () => {
    const { browser, views, attached } = setup();
    browser.open('localhost:3000');
    browser.setVisible(false);
    expect(attached.size).toBe(0);
    expect(views[0].webContents.destroyed).toBe(false);
    browser.setVisible(true);
    expect(attached.size).toBe(1);
  });

  it('dispose closes every tab', () => {
    const { browser, views, attached } = setup();
    browser.open('localhost:3000');
    browser.open('example.com', { newTab: true });
    browser.dispose();
    expect(views.every((v) => v.webContents.destroyed)).toBe(true);
    expect(attached.size).toBe(0);
    expect(browser.listTabs()).toEqual([]);
    expect(browser.open('localhost:3000')).toMatchObject({ ok: false });
  });

  it('exposes the active tab for later tools', () => {
    const { browser, views } = setup();
    expect(browser.activeWebContents()).toBeNull();
    browser.open('localhost:3000');
    expect(browser.activeWebContents()).toBe(views[0].webContents);
    expect(browser.ownsWebContents(views[0].webContents.id)).toBe(true);
    expect(browser.ownsWebContents(1)).toBe(false);
  });
});

describe('commands from the window page', () => {
  it('accepts the known commands and refuses anything else', () => {
    expect(parseBrowserCommand({ op: 'navigate', url: 'localhost:3000' })).toEqual({
      op: 'navigate',
      url: 'localhost:3000',
    });
    expect(parseBrowserCommand({ op: 'closeTab', tabId: 2 })).toEqual({ op: 'closeTab', tabId: 2 });
    expect(parseBrowserCommand({ op: 'devtools' })).toEqual({ op: 'devtools' });
    expect(parseBrowserCommand({ op: 'capture' })).toEqual({ op: 'capture' });
    expect(parseBrowserCommand({ op: 'resetControl', tabId: 3 })).toEqual({
      op: 'resetControl',
      tabId: 3,
    });
    for (const bad of [
      { op: 'resetControl' },
      null,
      'x',
      { op: 'closeTab', tabId: '2' },
      { op: 'eval' },
      { op: 'navigate' },
    ]) {
      expect(parseBrowserCommand(bad)).toBeNull();
    }
  });
  it('carries only a menu position for masking, never a site or a value', () => {
    expect(
      parseBrowserCommand({
        op: 'masking',
        anchor: { x: 10.4, y: 40 },
        site: 'https://bank.example',
        masked: false,
      }),
    ).toEqual({ op: 'masking', anchor: { x: 10, y: 40 } });
    expect(parseBrowserCommand({ op: 'masking', anchor: { x: -1, y: 'a' } })).toEqual({
      op: 'masking',
      anchor: null,
    });
    for (const op of ['unmask', 'mask', 'setMasking', 'resetAll']) {
      expect(parseBrowserCommand({ op, site: 'http://localhost:3000' })).toBeNull();
    }
  });
});
