/**
 * The debug browser of a Code mode window: tabs of real web pages beside the
 * editor, for the human now and for the agent's DevTools protocol tools later.
 *
 * Every tab is a WebContentsView in one persistent partition,
 * `DEBUG_BROWSER_PARTITION`, shared by all Code mode windows of the app. One
 * profile per app keeps a site login across projects and sessions; a profile
 * per project would only half isolate them anyway, since every project's dev
 * server is on localhost and cookies are scoped by host, not port. The
 * partition is not the main window's default session, so the Hub credential
 * header injector never runs on it, and not the editor's, so the code-server
 * cookie is not in it. Pages get no preload.
 *
 * Rules a page cannot change:
 * - Only http, https and about:blank load. A typed file: URL is refused too.
 * - The app's own loopback ports (each editor, the editor bridge, the bundled
 *   local server) are refused for navigations and for every request, so a
 *   page cannot reach them and the editor's login page can never show here.
 * - Permission requests are denied, except sanitized clipboard writes (the
 *   copy buttons on most sites). No prompt.
 * - Downloads always ask where to save.
 * - Popups and target=_blank links open as tabs of this browser.
 *
 * Electron is injected (`DebugBrowserDeps`), so this module runs under plain
 * Node in tests.
 */
import { EventEmitter } from 'events';
import os from 'os';

export const DEBUG_BROWSER_PARTITION = 'persist:agent-hub-debug-browser';
export const MAX_BROWSER_TABS = 12;

/** Web preferences of every tab; no preload, ever. */
export const DEBUG_BROWSER_WEB_PREFERENCES = Object.freeze({
  partition: DEBUG_BROWSER_PARTITION,
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  safeDialogs: true,
  navigateOnDragDrop: false,
});

const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);

/** Whether a page in the browser may use `permission`. Everything else is denied without a prompt. */
export function debugBrowserPermission(permission: string): boolean {
  return ALLOWED_PERMISSIONS.has(permission);
}

/** IPv4 dotted quad to its four octets; null for anything else. */
function ipv4Octets(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

/** IPv6 text (no brackets) to its eight 16-bit groups; null when it is not IPv6. */
function ipv6Groups(text: string): number[] | null {
  let t = text.toLowerCase().split('%')[0];
  // A trailing dotted IPv4 (::ffff:127.0.0.1) becomes two groups.
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(t);
  if (tail) {
    const o = ipv4Octets(tail[2]);
    if (!o) return null;
    t = `${tail[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = t.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(':') : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...new Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** The IPv4 address an IPv6 address carries (mapped ::ffff:a.b.c.d or compatible ::a.b.c.d). */
function embeddedIpv4(groups: number[]): string | null {
  const zeros = (n: number) => groups.slice(0, n).every((g) => g === 0);
  if (!(zeros(5) && (groups[5] === 0xffff || groups[5] === 0))) return null;
  if (groups[5] === 0 && groups[6] === 0) return null; // :: and ::1 are not IPv4
  return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
}

function canonicalIpv6(groups: number[]): string {
  return groups.map((g) => g.toString(16)).join(':');
}

/**
 * Whether an IP address (no brackets) is this machine: loopback, the
 * unspecified address (connecting to it reaches local listeners), an IPv6
 * form of either, or one of `localAddresses` (this machine's interfaces, for
 * a server listening on the network). Null when `ip` is not an IP address.
 */
export function isLocalIp(ip: string, localAddresses: readonly string[] = []): boolean | null {
  const v4 = ipv4Octets(ip);
  if (v4) return v4[0] === 127 || v4[0] === 0 || localAddresses.includes(v4.join('.'));
  const v6 = ipv6Groups(ip);
  if (!v6) return null;
  const inner = embeddedIpv4(v6);
  if (inner) return isLocalIp(inner, localAddresses);
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] <= 1) return true; // :: and ::1
  const canonical = canonicalIpv6(v6);
  return localAddresses.some((a) => {
    const g = ipv6Groups(a);
    return !!g && canonicalIpv6(g) === canonical;
  });
}

/** A URL hostname as an address: brackets and a trailing dot removed, lower case. */
function bareHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function isLocalhostName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

/** Whether `hostname`, as written, names this machine (no DNS lookup). */
export function isLoopbackHost(hostname: string, localAddresses: readonly string[] = []): boolean {
  const host = bareHost(hostname);
  return isLocalhostName(host) || isLocalIp(host, localAddresses) === true;
}

const DEFAULT_PORTS: Record<string, number> = {
  'http:': 80,
  'ws:': 80,
  'https:': 443,
  'wss:': 443,
};

/** The host and port of an http(s) or ws(s) URL whose port is one of the app's; null otherwise. */
function internalPortTarget(
  url: string,
  internalPorts: readonly number[],
): { host: string; port: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const fallback = DEFAULT_PORTS[parsed.protocol];
  if (fallback === undefined) return null;
  const port = parsed.port ? Number(parsed.port) : fallback;
  return internalPorts.includes(port) ? { host: bareHost(parsed.hostname), port } : null;
}

/**
 * Whether a request to `url`, as written, reaches one of the app's own
 * listeners over HTTP or WebSocket. Names other than localhost are not
 * resolved here; the partition's request filter
 * (`createInternalAddressFilter`) does that for every request.
 */
export function isInternalAddress(
  url: string,
  internalPorts: readonly number[],
  localAddresses: readonly string[] = [],
): boolean {
  const target = internalPortTarget(url, internalPorts);
  return !!target && isLoopbackHost(target.host, localAddresses);
}

/**
 * The partition's request filter: true to cancel a request that would reach
 * one of the app's listeners. Only requests to one of the app's port numbers
 * are looked at; a host name there is resolved with the partition's own
 * resolver and refused when any address is this machine's, or when it does
 * not resolve. Chromium resolves again when it connects, so a name that
 * changes its answer in between can still get through; the app's listeners
 * do not rely on this filter alone (code-server needs its cookie, which this
 * partition never has, and the editor bridge checks its Host header and token).
 */
export function createInternalAddressFilter(opts: {
  internalPorts: () => readonly number[];
  localAddresses: () => readonly string[];
  resolveHost: (host: string) => Promise<{ endpoints: Array<{ address: string }> }>;
}): (url: string) => Promise<boolean> {
  return async (url) => {
    const target = internalPortTarget(url, opts.internalPorts());
    if (!target) return false;
    const local = opts.localAddresses();
    if (isLoopbackHost(target.host, local)) return true;
    if (isLocalIp(target.host) !== null) return false; // another machine's IP
    try {
      const resolved = await opts.resolveHost(target.host);
      return resolved.endpoints.some((e) => isLocalIp(bareHost(e.address), local) === true);
    } catch {
      return true;
    }
  };
}

export const INTERNAL_PORT_MESSAGE =
  'This address belongs to Agent Hub itself (the editor or the local server), so the browser does not open it.';
export const SCHEME_MESSAGE = 'The browser opens web addresses (http and https) only.';
export const INVALID_INPUT_MESSAGE =
  'That is not a web address. Try localhost:3000 or example.com.';

/**
 * Why `url` may not load in the browser, or null when it may. `internalPorts`
 * are the app's own loopback listeners.
 */
export function refusalFor(
  url: string,
  internalPorts: readonly number[],
  localAddresses: readonly string[] = [],
): string | null {
  if (url === 'about:blank') return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return INVALID_INPUT_MESSAGE;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return SCHEME_MESSAGE;
  if (isInternalAddress(url, internalPorts, localAddresses)) {
    return INTERNAL_PORT_MESSAGE;
  }
  return null;
}

export const FILE_MESSAGE = 'The browser does not open files from this computer.';

/**
 * Why a navigation the page itself starts (a link, a redirect, a frame, a
 * popup) may not happen, or null when it may. Pages may use any scheme
 * Chromium allows them (the built-in PDF viewer's extension frame, blob:,
 * data:, about:srcdoc); only this machine's files and the app's own
 * listeners are kept out.
 */
export function pageNavigationRefusal(
  url: string,
  internalPorts: readonly number[],
  localAddresses: readonly string[] = [],
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === 'file:') return FILE_MESSAGE;
  if (isInternalAddress(url, internalPorts, localAddresses)) return INTERNAL_PORT_MESSAGE;
  return null;
}

/**
 * What the address bar makes of typed text. A bare host gets a scheme: http
 * for loopback, IP addresses and anything with a port (dev servers), https
 * otherwise. Text that is not an address is refused with a hint; there is no
 * search fallback.
 */
export function normalizeBrowserInput(
  text: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const input = text.trim();
  if (!input || /\s/.test(input)) return { ok: false, message: INVALID_INPUT_MESSAGE };
  if (input === 'about:blank') return { ok: true, url: input };
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(input);
  // "localhost:3000" reads as scheme "localhost"; a port after the colon means a host.
  const hostWithPort = /^[^/:]+:\d+(?:[/?#]|$)/.test(input);
  if (schemeMatch && !hostWithPort) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return { ok: false, message: SCHEME_MESSAGE };
    try {
      return { ok: true, url: new URL(input).href };
    } catch {
      return { ok: false, message: INVALID_INPUT_MESSAGE };
    }
  }
  let candidate: URL;
  try {
    candidate = new URL(`http://${input}`);
  } catch {
    return { ok: false, message: INVALID_INPUT_MESSAGE };
  }
  const host = candidate.hostname;
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  const looksLikeHost = isLoopbackHost(host) || isIp || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host);
  if (!looksLikeHost) return { ok: false, message: INVALID_INPUT_MESSAGE };
  const plain = isLoopbackHost(host) || isIp || candidate.port !== '';
  return { ok: true, url: plain ? candidate.href : `https://${input}` };
}

/**
 * The user agent tabs send: Chromium's own, without the Electron and app
 * tokens that make some sign-in pages refuse the browser.
 */
export function debugBrowserUserAgent(defaultUserAgent: string, appName: string): string {
  const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return defaultUserAgent
    .replace(/ Electron\/\S+/, '')
    .replace(new RegExp(` ${escaped}/\\S+`, 'i'), '')
    .trim();
}

/** The subset of Electron's Session the browser sets up. */
export interface DebugBrowserSession {
  setPermissionRequestHandler(
    handler: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void,
  ): void;
  setPermissionCheckHandler(handler: (wc: unknown, permission: string) => boolean): void;
  setUserAgent(userAgent: string): void;
  getUserAgent(): string;
  on(
    event: 'will-download',
    listener: (
      event: unknown,
      item: {
        getFilename(): string;
        setSaveDialogOptions(options: { title?: string; defaultPath?: string }): void;
      },
    ) => void,
  ): void;
  resolveHost(host: string): Promise<{ endpoints: Array<{ address: string }> }>;
  webRequest: {
    onBeforeRequest(
      listener: (
        details: { url: string },
        callback: (response: { cancel?: boolean }) => void,
      ) => void,
    ): void;
  };
}

/**
 * Set up the browser partition once per app run: permissions, downloads, the
 * user agent and the request filter for the app's own ports.
 */
export function configureDebugBrowserSession(
  ses: DebugBrowserSession,
  opts: {
    internalPorts: () => readonly number[];
    /** This machine's interface addresses; defaults to os.networkInterfaces(). */
    localAddresses?: () => readonly string[];
    downloadsDir: string;
    appName: string;
    /** A permission granted to one tab beyond the fixed set (geolocation while the agent emulates one). */
    allowPermission?: (webContentsId: number, permission: string) => boolean;
  },
): (url: string) => Promise<boolean> {
  const blocked = createInternalAddressFilter({
    internalPorts: opts.internalPorts,
    localAddresses: opts.localAddresses ?? machineAddresses,
    resolveHost: (host) => ses.resolveHost(host),
  });
  const extra = (wc: unknown, permission: string) => {
    const id = (wc as { id?: unknown } | null)?.id;
    return typeof id === 'number' && !!opts.allowPermission?.(id, permission);
  };
  ses.setPermissionRequestHandler((wc, permission, callback) =>
    callback(debugBrowserPermission(permission) || extra(wc, permission)),
  );
  ses.setPermissionCheckHandler(
    (wc, permission) => debugBrowserPermission(permission) || extra(wc, permission),
  );
  ses.setUserAgent(debugBrowserUserAgent(ses.getUserAgent(), opts.appName));
  ses.on('will-download', (_e, item) => {
    // No save path set: Electron asks with a save dialog.
    item.setSaveDialogOptions({
      title: 'Save download',
      defaultPath: joinPath(opts.downloadsDir, item.getFilename()),
    });
  });
  ses.webRequest.onBeforeRequest((details, callback) => {
    // Every request and navigation of every tab passes here, so this is where
    // the app's listeners are enforced; other schemes (data:, blob:,
    // devtools:) that pages and DevTools use for subresources still load.
    void blocked(details.url)
      .catch(() => true)
      .then((cancel) => callback({ cancel }));
  });
  return blocked;
}

/** This machine's interface addresses. */
export function machineAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .flatMap((i) => (i?.address ? [i.address] : []));
}

export const MAX_FAVICON_BYTES = 64 * 1024;

/**
 * A page's favicon as a data URL, fetched with `fetchImpl` (the browser
 * partition's own fetch, so its request filter applies and no Hub credential
 * is sent). The window's page shows only data URLs: it runs in the Hub
 * window's session and must never request a URL a page chose. Null for
 * anything that is not a small image.
 */
export const FAVICON_TIMEOUT_MS = 5_000;

/**
 * Read at most `max` bytes of `res`; null (and the rest of the body
 * cancelled) when it is larger. The page controls the response, so the size
 * is never trusted to be known up front.
 */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function fetchFaviconDataUrl(
  fetchImpl: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
  url: string,
  /** The partition's request filter; `fetchImpl` must not follow redirects. */
  blocked: (url: string) => Promise<boolean>,
  timeoutMs = FAVICON_TIMEOUT_MS,
): Promise<string | null> {
  if (/^data:image\//i.test(url)) return url.length <= MAX_FAVICON_BYTES * 2 ? url : null;
  if (!/^https?:/i.test(url)) return null;
  // A stalled server is cut off: the abort ends the fetch and any read in progress.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (await blocked(url)) return null;
    const res = await fetchImpl(url, { signal: controller.signal });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!res.ok || !type.startsWith('image/')) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readCapped(res, MAX_FAVICON_BYTES);
    if (!bytes || bytes.length === 0) return null;
    return `data:${type};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function joinPath(dir: string, file: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.endsWith(sep) ? `${dir}${file}` : `${dir}${sep}${file}`;
}

const MAX_STATE_TITLE = 300;
const MAX_STATE_URL = 4096;

function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** How Electron itself loads a new-window navigation: referrer, then form data with its type. */
export function newWindowLoadOptions(
  referrer: unknown,
  postBody: { contentType: string; boundary?: string; data: unknown[] } | undefined,
): { httpReferrer?: unknown; postData?: unknown[]; extraHeaders?: string } {
  const options: { httpReferrer?: unknown; postData?: unknown[]; extraHeaders?: string } = {};
  if (referrer) options.httpReferrer = referrer;
  if (postBody) {
    options.postData = postBody.data;
    const type = postBody.boundary
      ? `${postBody.contentType}; boundary=${postBody.boundary}`
      : postBody.contentType;
    options.extraHeaders = `content-type: ${type}`;
  }
  return options;
}

/** The subset of Electron's WebContents a tab uses. */
export interface TabWebContents {
  readonly id: number;
  loadURL(
    url: string,
    options?: { httpReferrer?: unknown; postData?: unknown[]; extraHeaders?: string },
  ): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  isCrashed(): boolean;
  isFocused?(): boolean;
  reload(): void;
  stop(): void;
  focus(): void;
  close(): void;
  navigationHistory: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  };
  openDevTools(options: { mode: 'detach'; activate?: boolean }): void;
  isDevToolsOpened(): boolean;
  devToolsWebContents?: { focus(): void } | null;
  setWindowOpenHandler(
    handler: (details: {
      url: string;
      disposition?: string;
      referrer?: unknown;
      postBody?: { contentType: string; boundary?: string; data: unknown[] };
    }) => {
      action: 'allow' | 'deny';
      createWindow?: (options: { webContents?: unknown }) => unknown;
    },
  ): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface TabView {
  webContents: TabWebContents;
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
  setVisible(visible: boolean): void;
}

export interface BrowserTabState {
  id: number;
  title: string;
  url: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The tab whose page opened this one (a popup); null for the person's own tabs. */
  openerId?: number | null;
  /** The page's process is gone or hung; the pane offers Reload. */
  crashed: 'gone' | 'unresponsive' | null;
  /**
   * Whether the page's activity is being recorded for the agent
   * (debug-browser-capture.ts); absent when nothing records this browser.
   */
  capture?: 'recording' | 'paused' | 'detached' | null;
  /**
   * What the agent changed on the tab (interception, emulation, throttling)
   * in a few words, and whether it is acting on it now; absent when nothing
   * drives this browser.
   */
  control?: {
    badge: string | null;
    detail: string[];
    acting: boolean;
    /** An agent op holds the tab: the overlay covers it and offers Take over. */
    holding?: boolean;
    /** The agent's debugger holds the page paused; the toolbar offers Resume. */
    paused?: { where: string; reason: string; autoResumeAt: number } | null;
  } | null;
}

export interface BrowserState {
  tabs: BrowserTabState[];
  activeId: number | null;
  /** A refusal or limit to show under the address bar; cleared by the next action. */
  message: string | null;
}

export interface DebugBrowserDeps {
  /** A favicon URL a page named, as a data URL; without it tabs show no favicon. */
  loadFavicon?(url: string): Promise<string | null>;
  /**
   * A tab view with `DEBUG_BROWSER_WEB_PREFERENCES`, adopting `webContents`
   * when given (a popup Chromium already created).
   */
  createView(webContents?: unknown): TabView;
  /** Put the view in the window, or take it out. */
  attach(view: TabView): void;
  detach(view: TabView): void;
  internalPorts(): readonly number[];
  /** This machine's interface addresses; defaults to os.networkInterfaces(). */
  localAddresses?(): readonly string[];
  /** A tab's recording state for the toolbar indicator. */
  captureStatus?(tabId: number): BrowserTabState['capture'];
  /** A tab's agent control state for the toolbar badge. */
  controlStatus?(tabId: number): BrowserTabState['control'];
  /** Called whenever tabs, the active tab or the message change. Tabs may be empty. */
  onState(state: BrowserState): void;
  /** A tab's content got keyboard focus. */
  onFocus?(): void;
  /** Called from a tab's `before-input-event`; mirrors the other panes' key handling. */
  onKey?(event: { preventDefault(): void }, input: unknown): void;
  log?(message: string): void;
}

interface Tab {
  id: number;
  view: TabView;
  /** Always a data URL; the window's page never loads a page-chosen URL. */
  favicon: string | null;
  faviconUrl: string | null;
  crashed: 'gone' | 'unresponsive' | null;
  /** Nothing loaded yet: the pane shows its hint instead of a white page. */
  blank: boolean;
  /** The tab whose page opened this one (a popup); null for the person's own tabs. */
  openerId: number | null;
}

export type DebugBrowserEvent = 'tab-created' | 'tab-navigated' | 'tab-closed' | 'tab-input';

/** Input events that mean a person is using a tab (not mere pointer moves). */
const HUMAN_INPUT_TYPES = new Set([
  'mouseDown',
  'mouseUp',
  'mouseWheel',
  'keyDown',
  'rawKeyDown',
  'char',
  'touchStart',
  'gestureScrollBegin',
]);

export function createDebugBrowser(deps: DebugBrowserDeps) {
  const log = deps.log ?? (() => {});
  const events = new EventEmitter();
  const tabs: Tab[] = [];
  let activeId: number | null = null;
  let nextId = 1;
  let visible = false;
  let suspended = false;
  let bounds: { x: number; y: number; width: number; height: number } | null = null;
  let attached: Tab | null = null;
  let message: string | null = null;
  let disposed = false;

  const refusal = (url: string) =>
    refusalFor(url, deps.internalPorts(), (deps.localAddresses ?? machineAddresses)());
  const pageRefusal = (url: string) =>
    pageNavigationRefusal(url, deps.internalPorts(), (deps.localAddresses ?? machineAddresses)());
  const find = (id: number | null) => tabs.find((t) => t.id === id) ?? null;
  const live = (tab: Tab) => !tab.view.webContents.isDestroyed();

  function tabState(tab: Tab): BrowserTabState {
    const wc = tab.view.webContents;
    const capture = {
      ...(deps.captureStatus ? { capture: deps.captureStatus(tab.id) ?? null } : {}),
      ...(deps.controlStatus ? { control: deps.controlStatus(tab.id) ?? null } : {}),
    };
    if (!live(tab)) {
      return {
        id: tab.id,
        title: 'Closed',
        url: '',
        favicon: null,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        crashed: 'gone',
        openerId: tab.openerId,
        ...capture,
      };
    }
    // Pages choose their title and URL; cap what goes to the window page.
    const url = tab.blank ? '' : capText(wc.getURL(), MAX_STATE_URL);
    return {
      id: tab.id,
      title: tab.blank ? 'New Tab' : capText(wc.getTitle(), MAX_STATE_TITLE) || url || 'New Tab',
      url,
      favicon: tab.favicon,
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      crashed: tab.crashed,
      openerId: tab.openerId,
      ...capture,
    };
  }

  function state(): BrowserState {
    return { tabs: tabs.map(tabState), activeId, message };
  }

  function emitState() {
    if (!disposed) deps.onState(state());
  }

  /** Show only the active tab, and only while the pane is shown with a live page. */
  function sync() {
    if (disposed) return;
    const active = find(activeId);
    const want =
      visible && !suspended && bounds && active && live(active) && !active.blank && !active.crashed
        ? active
        : null;
    if (attached && attached !== want) {
      deps.detach(attached.view);
      attached = null;
    }
    if (want && bounds) {
      want.view.setBounds(bounds);
      if (attached !== want) {
        deps.attach(want.view);
        want.view.setVisible(true);
        attached = want;
      }
    }
  }

  /**
   * Change what decides whether a tab's page is shown. Always through here:
   * the view is attached or detached and the strip updated in the same step,
   * so no change can leave a page hidden (or a dead one shown) until some
   * unrelated event happens to sync.
   */
  function updateTab(tab: Tab, patch: Partial<Pick<Tab, 'blank' | 'crashed'>>) {
    Object.assign(tab, patch);
    sync();
    emitState();
  }

  function setMessage(next: string | null) {
    message = next;
  }

  function guardNavigation(tab: Tab) {
    return (e: { preventDefault(): void }, url: string) => {
      const refused = pageRefusal(url);
      if (!refused) return;
      e.preventDefault();
      if (tab.id === activeId) {
        setMessage(refused);
        emitState();
      }
    };
  }

  function wire(tab: Tab) {
    const wc = tab.view.webContents;
    const changed = () => emitState();
    wc.setWindowOpenHandler(({ url, referrer, postBody }) => {
      const popupRefusal = pageRefusal(url);
      if (popupRefusal) {
        setMessage(popupRefusal);
        emitState();
        return { action: 'deny' };
      }
      if (tabs.length >= MAX_BROWSER_TABS) {
        setMessage(`The browser holds ${MAX_BROWSER_TABS} tabs. Close one to open another.`);
        emitState();
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        // The popup becomes a tab and keeps its opener, so sign-in popups work.
        createWindow: (options) => {
          const child = addTab(options.webContents, tab.id);
          // Chromium made the page and fills the adopted contents itself, maybe
          // with no navigation at all (window.open('') then document.write).
          if (options.webContents) child.blank = false;
          activate(child.id);
          if (!options.webContents) {
            // A new-window link (a modified click) comes without a page;
            // Electron does not load it after a custom createWindow, so load
            // it here as Electron would: with its referrer and form data.
            load(child, url, newWindowLoadOptions(referrer, postBody));
          }
          return child.view.webContents;
        },
      };
    });
    const guard = guardNavigation(tab);
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.on('will-frame-navigate', (e: { url: string; preventDefault(): void }) => guard(e, e.url));
    wc.on('did-start-loading', changed);
    wc.on('did-stop-loading', changed);
    wc.on('page-title-updated', changed);
    wc.on('page-favicon-updated', (_e: unknown, favicons: string[]) => {
      const wanted = favicons.find((f) => /^(https?|data):/i.test(f)) ?? null;
      tab.faviconUrl = wanted;
      tab.favicon = null;
      emitState();
      if (!wanted || !deps.loadFavicon) return;
      void deps
        .loadFavicon(wanted)
        .catch(() => null)
        .then((dataUrl) => {
          // A later page may have named another favicon meanwhile.
          if (disposed || tab.faviconUrl !== wanted || !dataUrl?.startsWith('data:image/')) return;
          tab.favicon = dataUrl;
          emitState();
        });
    });
    const navigated = () => {
      events.emit('tab-navigated', { id: tab.id, url: wc.getURL() });
      updateTab(tab, { blank: false });
    };
    wc.on('did-navigate', (_e: unknown) => {
      tab.favicon = null;
      tab.faviconUrl = null;
      navigated();
    });
    wc.on('did-navigate-in-page', navigated);
    wc.on('render-process-gone', (_e: unknown, details: { reason?: string }) => {
      log(`[debug-browser] tab ${tab.id} stopped (${details?.reason ?? 'unknown'})`);
      updateTab(tab, { crashed: 'gone' });
    });
    wc.on('unresponsive', () => updateTab(tab, { crashed: 'unresponsive' }));
    wc.on('responsive', () => {
      if (tab.crashed === 'unresponsive') updateTab(tab, { crashed: null });
    });
    wc.on('focus', () => deps.onFocus?.());
    wc.on('input-event', (_e: unknown, input: { type?: string }) => {
      if (input && typeof input.type === 'string' && HUMAN_INPUT_TYPES.has(input.type)) {
        events.emit('tab-input', { id: tab.id, type: input.type });
      }
    });
    wc.on('destroyed', () => removeTab(tab.id));
    if (deps.onKey) wc.on('before-input-event', deps.onKey);
  }

  /** `openerId`: the tab whose page opened this one (a popup); absent for the person's own new tabs. */
  function addTab(adopt?: unknown, openerId?: number): Tab {
    const view = deps.createView(adopt);
    const tab: Tab = {
      id: nextId++,
      view,
      favicon: null,
      faviconUrl: null,
      crashed: null,
      blank: true,
      openerId: openerId ?? null,
    };
    tabs.push(tab);
    wire(tab);
    events.emit('tab-created', { id: tab.id, openerId: openerId ?? null });
    return tab;
  }

  function activate(id: number): boolean {
    const tab = find(id);
    if (!tab) return false;
    activeId = id;
    setMessage(null);
    sync();
    emitState();
    return true;
  }

  function load(tab: Tab, url: string, options?: Parameters<TabWebContents['loadURL']>[1]) {
    const wc = tab.view.webContents;
    (options ? wc.loadURL(url, options) : wc.loadURL(url)).catch((err: unknown) => {
      // did-fail-load and Chromium's error page report it in the tab.
      log(`[debug-browser] load failed: ${(err as Error)?.message ?? err}`);
    });
    updateTab(tab, { blank: false, crashed: null });
  }

  /**
   * Open typed text or a URL: in the active tab, or a new one when asked or
   * when there is none. Refusals and the tab limit come back as a message.
   */
  function open(
    text: string,
    opts: { newTab?: boolean } = {},
  ): { ok: true; tabId: number } | { ok: false; message: string } {
    if (disposed) return { ok: false, message: 'The browser is closed.' };
    const normalized = normalizeBrowserInput(text);
    const refused = normalized.ok ? refusal(normalized.url) : normalized.message;
    if (refused || !normalized.ok) {
      setMessage(refused ?? INVALID_INPUT_MESSAGE);
      emitState();
      return { ok: false, message: message! };
    }
    let tab = opts.newTab ? null : find(activeId);
    if (tab && !live(tab)) tab = null;
    if (!tab) {
      if (tabs.length >= MAX_BROWSER_TABS) {
        setMessage(`The browser holds ${MAX_BROWSER_TABS} tabs. Close one to open another.`);
        emitState();
        return { ok: false, message: message! };
      }
      tab = addTab();
    }
    activeId = tab.id;
    setMessage(null);
    load(tab, normalized.url);
    return { ok: true, tabId: tab.id };
  }

  /** A new empty tab; null at the tab limit. */
  function newTab(): number | null {
    if (tabs.length >= MAX_BROWSER_TABS) {
      setMessage(`The browser holds ${MAX_BROWSER_TABS} tabs. Close one to open another.`);
      emitState();
      return null;
    }
    const tab = addTab();
    activate(tab.id);
    return tab.id;
  }

  /**
   * The one way a tab goes: closed from the strip or a key, closed by its
   * own page (window.close() in a sign-in popup), or destroyed by Electron.
   * Idempotent; the close below fires `destroyed`, which lands here again.
   */
  function removeTab(id: number): boolean {
    const index = tabs.findIndex((t) => t.id === id);
    if (index < 0) return false;
    const [tab] = tabs.splice(index, 1);
    if (attached === tab) {
      deps.detach(tab.view);
      attached = null;
    }
    if (live(tab)) tab.view.webContents.close();
    events.emit('tab-closed', { id });
    if (activeId === id) {
      const next = tabs[Math.min(index, tabs.length - 1)] ?? null;
      activeId = next?.id ?? null;
    }
    if (disposed) return true;
    setMessage(null);
    sync();
    emitState();
    return true;
  }

  const closeTab = (id: number) => removeTab(id);

  /**
   * Load a URL in one tab (the agent's navigate), through the same refusals
   * as the address bar: the app's own ports and non-web schemes never load.
   */
  function navigateTab(id: number, text: string): { ok: true } | { ok: false; message: string } {
    if (disposed) return { ok: false, message: 'The browser is closed.' };
    const tab = find(id);
    if (!tab || !live(tab)) return { ok: false, message: `No tab ${id}.` };
    const normalized = normalizeBrowserInput(text);
    if (!normalized.ok) return { ok: false, message: normalized.message };
    const refused = refusal(normalized.url);
    if (refused) return { ok: false, message: refused };
    load(tab, normalized.url);
    return { ok: true };
  }

  /** Back, forward or reload in one tab; false when there is nowhere to go. */
  function historyTab(id: number, step: 'back' | 'forward' | 'reload'): boolean {
    const tab = find(id);
    if (!tab || !live(tab)) return false;
    const wc = tab.view.webContents;
    if (step === 'reload') {
      if (tab.blank) return false;
      wc.reload();
      updateTab(tab, { crashed: null });
      return true;
    }
    const can =
      step === 'back' ? wc.navigationHistory.canGoBack() : wc.navigationHistory.canGoForward();
    if (!can) return false;
    if (step === 'back') wc.navigationHistory.goBack();
    else wc.navigationHistory.goForward();
    return true;
  }

  /** A new active tab, loading `text` when given; the same refusals and tab limit as the strip. */
  function openTab(text?: string): { ok: true; tabId: number } | { ok: false; message: string } {
    if (disposed) return { ok: false, message: 'The browser is closed.' };
    if (text === undefined) {
      const id = newTab();
      return id === null
        ? {
            ok: false,
            message: `The browser holds ${MAX_BROWSER_TABS} tabs. Close one to open another.`,
          }
        : { ok: true, tabId: id };
    }
    return open(text, { newTab: true });
  }

  function withActive(fn: (tab: Tab, wc: TabWebContents) => void): boolean {
    const tab = find(activeId);
    if (!tab || !live(tab)) return false;
    fn(tab, tab.view.webContents);
    return true;
  }

  return {
    events,
    open,
    newTab,
    closeTab,
    navigateTab,
    historyTab,
    openTab,
    activate,
    state,
    /** Tabs in strip order. */
    listTabs: () => tabs.map(tabState),
    /** The active tab's webContents, for DevTools protocol tools; null without a live tab. */
    activeWebContents: (): TabWebContents | null => {
      const tab = find(activeId);
      return tab && live(tab) ? tab.view.webContents : null;
    },
    webContentsOf: (id: number): TabWebContents | null => {
      const tab = find(id);
      return tab && live(tab) ? tab.view.webContents : null;
    },
    /** Whether `webContentsId` is one of this browser's tabs. */
    ownsWebContents: (webContentsId: number) =>
      tabs.some((t) => live(t) && t.view.webContents.id === webContentsId),
    back: () =>
      withActive((_t, wc) => {
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      }),
    forward: () =>
      withActive((_t, wc) => {
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      }),
    reload: () =>
      withActive((tab, wc) => {
        if (tab.blank) return;
        setMessage(null);
        wc.reload();
        updateTab(tab, { crashed: null });
      }),
    stop: () => withActive((_t, wc) => wc.stop()),
    /** Activate the tab `step` places from the active one, wrapping around. */
    cycle(step: 1 | -1): boolean {
      if (tabs.length < 2) return false;
      const index = tabs.findIndex((t) => t.id === activeId);
      const next = tabs[(index + step + tabs.length) % tabs.length];
      return activate(next.id);
    },
    /** Chrome DevTools for the active tab, in its own window (docking needs a BrowserWindow host). */
    openDevTools: () =>
      withActive((_t, wc) => {
        if (wc.isDevToolsOpened()) wc.devToolsWebContents?.focus();
        else wc.openDevTools({ mode: 'detach', activate: true });
      }),
    focus: (): boolean => {
      const tab = find(activeId);
      if (!tab || !live(tab) || attached !== tab) return false;
      tab.view.webContents.focus();
      return true;
    },
    /** Shown in the window (true) or hidden (false); hidden tabs keep running but are not attached. */
    setVisible(next: boolean) {
      visible = next;
      sync();
    },
    /** Hide the page while a divider is dragged, so the window's own page gets the mouse. */
    setSuspended(next: boolean) {
      suspended = next;
      sync();
    },
    setBounds(next: { x: number; y: number; width: number; height: number } | null) {
      bounds = next;
      sync();
    },
    isShowingPage: () => attached !== null,
    /** The window closed: close every tab and free its process. The profile stays on disk. */
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const tab of [...tabs]) removeTab(tab.id);
      attached = null;
      activeId = null;
      events.removeAllListeners();
    },
  };
}

export type DebugBrowser = ReturnType<typeof createDebugBrowser>;

/** Actions the window's page asks for from the browser's toolbar and tab strip. */
export type BrowserCommand =
  | { op: 'newTab' }
  | { op: 'closeTab'; tabId: number }
  | { op: 'activate'; tabId: number }
  | { op: 'navigate'; url: string }
  /** The person clears what the agent changed on a tab (interception, emulation, throttling, breakpoints). */
  | { op: 'resetControl'; tabId: number }
  /** The person resumes a page the agent's debugger paused. */
  | { op: 'resumeDebugger'; tabId: number }
  /** Open the credentials menu for the active tab's site, at `anchor` in the window page. */
  | { op: 'masking'; anchor: { x: number; y: number } | null }
  | {
      op:
        | 'back'
        | 'forward'
        | 'reload'
        | 'stop'
        | 'devtools'
        | 'hide'
        | 'capture'
        /** Select, or close, the live Agent browser in the tab strip. */
        | 'agentView'
        | 'closeAgentView';
    };

const SIMPLE_OPS = new Set([
  'back',
  'forward',
  'reload',
  'stop',
  'devtools',
  'hide',
  'capture',
  'agentView',
  'closeAgentView',
]);

/** Validate a command from the shell page; anything malformed is null. */
export function parseBrowserCommand(raw: unknown): BrowserCommand | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.op === 'newTab') return { op: 'newTab' };
  if (
    (r.op === 'closeTab' ||
      r.op === 'activate' ||
      r.op === 'resetControl' ||
      r.op === 'resumeDebugger') &&
    Number.isInteger(r.tabId)
  ) {
    return { op: r.op, tabId: r.tabId as number };
  }
  if (r.op === 'navigate' && typeof r.url === 'string' && r.url.length <= 8192) {
    return { op: 'navigate', url: r.url };
  }
  if (r.op === 'masking') {
    // Only a menu position: which site, and whether to unmask, are main's to decide.
    const a = r.anchor as Record<string, unknown> | null | undefined;
    const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e5;
    return {
      op: 'masking',
      anchor:
        a && ok(a.x) && ok(a.y)
          ? { x: Math.round(a.x as number), y: Math.round(a.y as number) }
          : null,
    };
  }
  if (typeof r.op === 'string' && SIMPLE_OPS.has(r.op)) {
    return { op: r.op as 'back' };
  }
  return null;
}
