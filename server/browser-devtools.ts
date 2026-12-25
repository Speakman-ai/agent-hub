/**
 * Inspection ops (console, errors, network, network_detail, dom,
 * accessibility, storage) on the Hub's own Chromium surfaces: the public-web
 * agent browser (`browser` tool) and the session's preview drive browser
 * (`preview` tool, registry id `preview:<sessionId>`).
 *
 * The Code mode debug browser's recorder and read ops are reused as they are
 * (shared/utils/devtoolsRecorder.ts, shared/utils/devtoolsInspector.ts); this
 * module only supplies the transport. Each recorded page gets its own CDP
 * session from `context.newCDPSession(page)`, separate from Playwright's,
 * the Fetch guard's and the screencast's, so domains it enables or disables
 * never touch theirs. Policy, approvals, audit and observation text come from
 * `runDevtoolsReActStep` with a surface naming the tool.
 *
 * Recording is always on, from the moment the browser is registered: the
 * question is usually about something that already happened (a page that
 * loaded blank), and a recorder started on first use would have missed it.
 * The cost is bounded instead:
 * - per page, small buffers (`CLOUD_CAPTURE_LIMITS`, 2 MB in all) and small
 *   Chromium body buffers (`CLOUD_NETWORK_BODY_BUFFERS`);
 * - Hub-wide, at most `CLOUD_MAX_RECORDERS` pages record at once. Starting
 *   one more stops the least recently used; that browser starts recording
 *   again on its next inspection op, and the observation says so.
 * Everything is in memory and freed when the browser closes, is reclaimed at
 * capacity, or idles out.
 *
 * Only the page the tools drive (the session's launch page) is recorded.
 * Child targets (out-of-process iframes, workers) are not: Playwright's CDP
 * session cannot address flattened child sessions, so `Target.setAutoAttach`
 * is not sent and the recorder sees the page's own target only.
 */
import {
  CLOUD_INSPECT_OP_SET,
  desktopOnlyOpMessage,
  DEVTOOLS_DESKTOP_ONLY_OP_SET,
  type DevtoolsAction,
  type DevtoolsRequest,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../shared/utils/devtoolsTool.js';
import {
  DEFAULT_CAPTURE_LIMITS,
  type CaptureBufferName,
  type CaptureLimits,
  type CaptureRecord,
  type NetworkRecord,
} from '../shared/utils/devtoolsCapture.js';
import {
  createCaptureRecorder,
  type CaptureRecorder,
  type CaptureWebContents,
  type NetworkBodyBuffers,
} from '../shared/utils/devtoolsRecorder.js';
import { createDebugBrowserInspector } from '../shared/utils/devtoolsInspector.js';
import {
  addBrowserLaunchHook,
  getBrowserSession,
  holdBrowserSessionOpen,
  incrementBrowserToolOpEntered,
  notifyBrowserToolOpEnded,
  subscribeBrowserSessionLifecycle,
  type BrowserSession,
} from './browser.js';
import type { CdpSessionLike } from './browser-context-fetch-guard.js';
import type { BrowserDomainGate } from './browser-domain-policy.js';
import { browserNavigationPolicyFromConfig } from './browser-host-policy.js';
import { validateBrowserNavigationUrl } from './browser-navigation-url.js';
import { logBrowserToolAudit, redactUrlForBrowserAudit } from './browser-tool-audit.js';
import { surfaceObservationLines } from './browser-tools.js';
import {
  recordRefusal,
  runDevtoolsReActStep,
  type DocumentPolicy,
  type DevtoolsStepOutcome,
  type DevtoolsSurface,
} from './devtools/devtools-react.js';
import { localDevtoolsSitePolicy, NO_SITE_POLICY } from './devtools/devtools-site-policy.js';

/** Per recorded page. About 2 MB in all; the desktop keeps 32 MB per window. */
export const CLOUD_CAPTURE_LIMITS: CaptureLimits = Object.freeze({
  ...DEFAULT_CAPTURE_LIMITS,
  buffers: Object.freeze({
    console: { maxEntries: 300, maxBytes: 300_000 },
    exceptions: { maxEntries: 100, maxBytes: 200_000 },
    network: { maxEntries: 300, maxBytes: 1_200_000 },
    websocket: { maxEntries: 200, maxBytes: 200_000 },
    navigations: { maxEntries: 100, maxBytes: 50_000 },
  }),
  maxTotalBytes: 2_000_000,
}) as CaptureLimits;

/** What Chromium keeps of bodies per recorded page, for `network_detail`. */
export const CLOUD_NETWORK_BODY_BUFFERS: Readonly<NetworkBodyBuffers> = Object.freeze({
  maxTotalBufferSize: 5_000_000,
  maxResourceBufferSize: 1_000_000,
  maxPostDataSize: 65_536,
});

/**
 * How long starting a recorder may take: opening the CDP session plus the
 * round trip that shows its enables are in effect. Past it the start gives
 * up (an inspection reports it, a launch goes on without waiting) and a late
 * CDP session is detached when it arrives.
 */
export const CLOUD_CAPTURE_START_TIMEOUT_MS = 3000;

/** Pages recording at once across the Hub (so at most ~32 MB of buffers). */
export const CLOUD_MAX_RECORDERS = 16;

/** Tab id of the recorded page; the cloud surfaces record one page each. */
const PAGE_TAB_ID = 1;

/**
 * Protocol events the recorder and the inspector act on. A Playwright CDP
 * session has no catch-all listener, so each is subscribed by name.
 */
export const CLOUD_CAPTURE_EVENTS: readonly string[] = [
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Runtime.exceptionRevoked',
  'Runtime.executionContextCreated',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
  'Log.entryAdded',
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Network.requestServedFromCache',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Network.webSocketCreated',
  'Network.webSocketHandshakeResponseReceived',
  'Network.webSocketFrameSent',
  'Network.webSocketFrameReceived',
  'Network.webSocketFrameError',
  'Network.webSocketClosed',
  // The inspector watches these to discard a read the page changed under.
  'Page.frameAttached',
  'Page.frameDetached',
  'Page.frameNavigated',
  'Page.frameStartedNavigating',
  'Page.frameRequestedNavigation',
  'Page.navigatedWithinDocument',
  'Page.documentOpened',
];

/** The subset of a Playwright Page the transport uses. */
export interface CapturePage {
  url(): string;
  isClosed(): boolean;
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
}

type Listener = (...args: any[]) => void;

/**
 * A Playwright page and its own CDP session in the shape the recorder takes
 * from Electron (`webContents` with a `debugger`):
 * - `message` events come from the subscribed protocol events;
 * - `did-navigate` / `did-navigate-in-page` come from `Page.frameNavigated`
 *   and `Page.navigatedWithinDocument` of the main frame, so the Page domain
 *   stays enabled on this session, and the inspector's own Page enable and
 *   disable are answered here instead of switching it off;
 * - `destroyed` is the page's `close`;
 * - commands for child sessions are refused and `Target.setAutoAttach` is not
 *   sent (see the module comment).
 * The CDP session cannot be reopened synchronously, so once detached it
 * stays detached; the registry starts a new recorder instead.
 */
export function createPlaywrightCaptureTarget(
  page: CapturePage,
  cdp: CdpSessionLike,
  log: (message: string) => void = () => {},
  /** The CDP session closed while the page stayed open; it cannot be reopened here. */
  onSessionLost: () => void = () => {},
): CaptureWebContents {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  let attached = false;
  let gone = false;
  let mainFrameId: string | null = null;

  const handlers = new Map<string, (params: unknown) => void>();
  for (const method of CLOUD_CAPTURE_EVENTS) {
    const handler = (params: unknown) => {
      if (!attached) return;
      const p = params as { frame?: { id?: string; parentId?: string; url?: string } } & {
        frameId?: string;
        url?: string;
      };
      if (method === 'Page.frameNavigated' && p?.frame && !p.frame.parentId) {
        mainFrameId = p.frame.id ?? mainFrameId;
      }
      emit('message', null, method, params, undefined);
      if (method === 'Page.frameNavigated' && p?.frame && !p.frame.parentId) {
        emit('did-navigate', null, p.frame.url ?? page.url(), null);
      } else if (
        method === 'Page.navigatedWithinDocument' &&
        (mainFrameId === null || p?.frameId === mainFrameId)
      ) {
        emit('did-navigate-in-page', null, p?.url ?? page.url(), true);
      }
    };
    handlers.set(method, handler);
    cdp.on(method, handler);
  }
  const unhook = () => {
    for (const [method, handler] of handlers) {
      try {
        cdp.off(method, handler);
      } catch {
        // the session is gone
      }
    }
    handlers.clear();
  };
  const onClose = () => {
    gone = true;
    emit('destroyed');
  };
  page.on('close', onClose);
  // Playwright closes a CDP session on its own (target crash, browser
  // disconnect): the recorder gets a detach with a gap marker, and the owner
  // is told so it can replace this recorder rather than keep a dead one.
  const onCdpClose = () => {
    if (gone) return;
    gone = true;
    const wasAttached = attached;
    attached = false;
    unhook();
    cdp.off('close', onCdpClose);
    page.off?.('close', onClose);
    if (wasAttached) emit('detach', null, 'DevTools session closed');
    onSessionLost();
  };
  cdp.on('close', onCdpClose);

  const dbg: CaptureWebContents['debugger'] = {
    attach() {
      if (gone || page.isClosed()) throw new Error('The page is closed.');
      if (attached) return;
      attached = true;
      cdp.send('Page.enable', {}).catch((err: unknown) => {
        log(`[browser-devtools] Page.enable failed: ${(err as Error)?.message ?? err}`);
      });
    },
    detach() {
      if (!attached) return;
      attached = false;
      gone = true;
      unhook();
      cdp.off('close', onCdpClose);
      page.off?.('close', onClose);
      const done = () => emit('detach', null, 'target closed');
      Promise.resolve()
        .then(() => cdp.detach?.())
        .catch(() => {})
        .then(done);
    },
    isAttached: () => attached,
    sendCommand(method: string, params?: object, sessionId?: string): Promise<any> {
      if (!attached) return Promise.reject(new Error('Not attached to the page.'));
      if (sessionId) {
        return Promise.reject(new Error('Child targets are not recorded on this browser.'));
      }
      // No child targets here; the Page domain is kept on for navigation events.
      if (
        method === 'Target.setAutoAttach' ||
        method === 'Page.enable' ||
        method === 'Page.disable'
      )
        return Promise.resolve({});
      return cdp.send(method, params ?? {});
    },
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return dbg;
    },
    removeListener(event: string, listener: Listener) {
      listeners.get(event)?.delete(listener);
      return dbg;
    },
  } as CaptureWebContents['debugger'];

  return {
    debugger: dbg,
    getURL: () => {
      try {
        return page.url();
      } catch {
        return '';
      }
    },
    isDestroyed: () => gone || page.isClosed(),
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return this;
    },
    removeListener(event: string, listener: Listener) {
      listeners.get(event)?.delete(listener);
      return this;
    },
  };
}

// --------------------------------------------------------------- registry

interface CaptureEntry {
  browserId: string;
  session: BrowserSession;
  page: CapturePage;
  recorder: CaptureRecorder;
  lastUsed: number;
}

const entries = new Map<string, CaptureEntry>();
const starting = new Map<string, Promise<CaptureEntry | null>>();
const log = (m: string) => console.warn(m);

/** Design surfaces are host-internal renders; nothing reads them. */
export function recordsBrowserId(id: string): boolean {
  // The script browser's pages belong to the agent's script, which reads its
  // own console and network; no Hub tool reads them.
  return !id.startsWith('design:') && !id.startsWith('script:');
}

function pageAndContext(
  session: BrowserSession,
): { page: CapturePage; newCDPSession: (page: unknown) => Promise<CdpSessionLike> } | null {
  const page = session.page as Partial<CapturePage> | undefined;
  const ctx = session.context as { newCDPSession?: unknown } | undefined;
  if (
    !page ||
    typeof page.url !== 'function' ||
    typeof page.isClosed !== 'function' ||
    typeof page.on !== 'function' ||
    typeof ctx?.newCDPSession !== 'function'
  ) {
    return null;
  }
  return {
    page: page as CapturePage,
    newCDPSession: (p) =>
      (ctx.newCDPSession as (p: unknown) => Promise<CdpSessionLike>).call(ctx, p),
  };
}

/**
 * Above every record id any stopped recorder handed out. A recorder that
 * replaces another (restart after eviction, a relaunched browser) starts
 * here, so ids and "since" cursors the agent already holds stay unambiguous.
 */
let nextFirstId = 1;

/**
 * Why a browser's recorder stopped while the browser stayed open, so the
 * read that starts a new one can say what was missed. Cleared on close.
 */
const stopReasons = new Map<string, string>();

/**
 * The entry for `session` when it can still be read: same browser, page
 * open, and its recorder recording. Anything else is stale and is replaced,
 * never reused.
 */
function liveEntry(id: string, session: BrowserSession): CaptureEntry | null {
  const entry = entries.get(id);
  if (!entry) return null;
  if (
    entry.session === session &&
    !entry.page.isClosed() &&
    entry.recorder.attachState(PAGE_TAB_ID)?.state === 'recording'
  ) {
    return entry;
  }
  stopEntry(id, 'its DevTools connection closed');
  return null;
}

function stopEntry(id: string, reason?: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  if (reason) stopReasons.set(id, reason);
  nextFirstId = Math.max(nextFirstId, entry.recorder.latestId() + 1);
  try {
    entry.recorder.dispose();
  } catch (err) {
    log(`[browser-devtools] dispose ${id} failed: ${String(err)}`);
  }
}

/** Stop the least recently used recorders until one more fits under the Hub-wide cap. */
function makeRoom(): void {
  while (entries.size >= CLOUD_MAX_RECORDERS) {
    let oldest: CaptureEntry | null = null;
    for (const e of entries.values()) if (!oldest || e.lastUsed < oldest.lastUsed) oldest = e;
    if (!oldest) return;
    stopEntry(oldest.browserId, "it was stopped to stay under the host's memory cap");
  }
}

/**
 * Start recording the browser's page. Resolves null when the browser has no
 * Playwright page or context (a test fake) or the CDP session cannot open.
 */
export function startCloudCapture(session: BrowserSession): Promise<CaptureEntry | null> {
  const id = session.id;
  const live = liveEntry(id, session);
  if (live) return Promise.resolve(live);
  const inflight = starting.get(id);
  if (inflight) return inflight;
  const deadline = Date.now() + CLOUD_CAPTURE_START_TIMEOUT_MS;
  const run = (async (): Promise<CaptureEntry | null> => {
    const handles = pageAndContext(session);
    if (!handles || handles.page.isClosed()) return null;
    const opening = Promise.resolve().then(() => handles.newCDPSession(handles.page));
    let cdp: CdpSessionLike;
    try {
      const got = await beforeDeadline(opening, deadline);
      if (got === TIMED_OUT) {
        log(`[browser-devtools] CDP session for ${id} did not open in time`);
        // Nothing may keep a session that arrives after we gave up.
        opening.then(detachQuietly, () => {});
        return null;
      }
      cdp = got;
    } catch (err) {
      log(`[browser-devtools] CDP session for ${id} failed: ${String(err)}`);
      return null;
    }
    // Closed or replaced while the session opened.
    if (getBrowserSession(id) !== session || handles.page.isClosed()) {
      detachQuietly(cdp);
      return null;
    }
    stopEntry(id);
    makeRoom();
    const recorder = createCaptureRecorder({
      limits: CLOUD_CAPTURE_LIMITS,
      networkBuffers: CLOUD_NETWORK_BODY_BUFFERS,
      log,
      firstId: nextFirstId,
    });
    const onSessionLost = () => {
      if (entries.get(id)?.recorder === recorder) stopEntry(id, 'its DevTools connection closed');
    };
    recorder.addTab(
      PAGE_TAB_ID,
      createPlaywrightCaptureTarget(handles.page, cdp, log, onSessionLost),
    );
    const entry: CaptureEntry = {
      browserId: id,
      session,
      page: handles.page,
      recorder,
      lastUsed: Date.now(),
    };
    entries.set(id, entry);
    // A session answers in order, so once this returns the enables sent
    // above are in effect and the first navigation is recorded.
    // Bounded: a page that does not answer still records whatever arrives,
    // and each read has its own deadline.
    await beforeDeadline(
      recorder.command(PAGE_TAB_ID, 'Page.getFrameTree', {}).catch(() => {}),
      deadline,
    );
    return entry;
  })().finally(() => starting.delete(id));
  starting.set(id, run);
  return run;
}

const TIMED_OUT = Symbol('timed out');

/** `p`, or TIMED_OUT at `deadline` (epoch ms); the timer never outlives the race. */
function beforeDeadline<T>(p: Promise<T>, deadline: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
    }),
  ]).finally(() => clearTimeout(timer));
}

function detachQuietly(cdp: CdpSessionLike): void {
  void Promise.resolve()
    .then(() => cdp.detach?.())
    .catch(() => {});
}

/** Stop recording a browser and free its buffers. */
export function stopCloudCapture(id: string): void {
  stopEntry(id);
}

let unsubscribeLifecycle: (() => void) | null = null;
let removeLaunchHook: (() => void) | null = null;

/** Record every agent and preview browser from registration until it closes. Idempotent. */
export function installCloudCapture(): void {
  if (unsubscribeLifecycle) return;
  // The launch waits for the recorder started on registration below.
  removeLaunchHook = addBrowserLaunchHook((session) =>
    recordsBrowserId(session.id) ? startCloudCapture(session) : Promise.resolve(),
  );
  unsubscribeLifecycle = subscribeBrowserSessionLifecycle((ev) => {
    if (ev.type === 'closed') {
      stopCloudCapture(ev.id);
      stopReasons.delete(ev.id);
      return;
    }
    if (!recordsBrowserId(ev.id)) return;
    void startCloudCapture(ev.session).catch((err: unknown) =>
      log(`[browser-devtools] capture for ${ev.id} failed: ${String(err)}`),
    );
  });
}

/** Per recorded page and in all: entries and bytes, for limits and debugging. */
export function cloudCaptureStats(): { recorders: number; totalBytes: number } {
  let totalBytes = 0;
  for (const e of entries.values()) totalBytes += e.recorder.stats().totalBytes;
  return { recorders: entries.size, totalBytes };
}

export function __resetCloudCaptureForTests(): void {
  for (const id of [...entries.keys()]) stopEntry(id);
  starting.clear();
  unsubscribeLifecycle?.();
  unsubscribeLifecycle = null;
  removeLaunchHook?.();
  removeLaunchHook = null;
}

// ------------------------------------------------------------- inspector

const inspector = createDebugBrowserInspector({
  resolve(browserId) {
    const entry = entries.get(browserId);
    if (!entry) return null;
    return {
      browser: {
        listTabs: () =>
          entry.page.isClosed()
            ? []
            : [{ id: PAGE_TAB_ID, title: '', url: entry.page.url(), loading: false }],
        state: () => ({ activeId: PAGE_TAB_ID }),
      },
      capture: entry.recorder,
    };
  },
});

// ------------------------------------------------------------ ReAct step

export type CloudInspectSurface = 'browser' | 'preview';

function surfaceFor(kind: CloudInspectSurface, pinnedOrigin?: string): DevtoolsSurface {
  const trailer = (tab: DevtoolsTabInfo | null) => {
    const url = tab ? (redactUrlForBrowserAudit(tab.url) ?? (tab.url || null)) : null;
    return kind === 'browser'
      ? surfaceObservationLines('web', url)
      : surfaceObservationLines('preview', url, pinnedOrigin);
  };
  return kind === 'browser'
    ? { tool: 'browser', title: 'Browser', place: 'the agent browser', trailer }
    : { tool: 'preview', title: 'Preview', place: 'the preview browser', trailer };
}

/**
 * Which documents each surface may read, whatever the page did since it was
 * opened: the preview only its pinned origin, the web browser only what its
 * own `navigate` would reach (so not the Hub's loopback or private network,
 * which the desktop rule "loopback is open" must not apply to here).
 */
export function documentPolicyFor(
  kind: CloudInspectSurface,
  pinnedOrigin?: string,
): DocumentPolicy {
  if (kind === 'preview') {
    return {
      refuse: (origin) =>
        origin === pinnedOrigin
          ? null
          : `outside this session's preview (pinned to ${pinnedOrigin ?? 'no origin'}), so it was not read. Navigate back to the preview first.`,
      hostDetail: 'outside_preview',
      withheldNote: (n) =>
        `${n} record(s) made by pages outside this session's preview were withheld.`,
    };
  }
  return {
    refuse: (origin) =>
      validateBrowserNavigationUrl(`${origin}/`, browserNavigationPolicyFromConfig()).ok
        ? null
        : "a local or private address the public-web browser may not reach, so it was not read. Use the preview tool for this session's own app.",
    hostDetail: 'local_target',
    requests: true,
    withheldNote: (n) =>
      `${n} record(s) made on sites this browser may not read (blocked by the human's profile, or local and private addresses) were withheld.`,
  };
}

/**
 * What went wrong on a recorded preview page after record `sinceId`: errors and
 * failed requests of documents from `origin`, credentials masked. `lastId` and
 * `pending` are the cursor for the next call. A request keeps the id it got when
 * it started, so one still going now is only judged by a later call that is
 * given its id. Null when the browser is not being recorded.
 */
export function recordedPreviewProblems(
  browserId: string,
  opts: { origin: string; sinceId: number; pending: readonly number[] },
): {
  lastId: number;
  pending: number[];
  errors: CaptureRecord[];
  failedRequests: NetworkRecord[];
} | null {
  const session = getBrowserSession(browserId);
  const entry = session && liveEntry(browserId, session);
  if (!entry) return null;
  const policy = {
    ...NO_SITE_POLICY,
    documents: documentPolicyFor('preview', opts.origin),
  };
  const carried = new Set(opts.pending);
  const read = (buffer: CaptureBufferName): CaptureRecord[] =>
    (entry.recorder.query(PAGE_TAB_ID, buffer, { noMarkers: true })?.records ?? []).filter(
      (rec) => (rec.id > opts.sinceId || carried.has(rec.id)) && !recordRefusal(rec, policy),
    );
  // Chromium also logs each failed load; the request itself says more.
  const isError = (r: CaptureRecord) =>
    r.kind === 'console' &&
    r.level === 'error' &&
    !(r.source === 'browser' && r.type === 'network');
  const failed = (r: NetworkRecord) =>
    // A request the page gave up on (it navigated away) is not a failure.
    r.state === 'failed' ? !r.failure?.canceled : (r.status ?? 0) >= 400;
  const requests = read('network').filter((r) => r.kind === 'network');
  return {
    lastId: entry.recorder.latestId(),
    // An error status is final, even while the body still loads.
    pending: requests.filter((r) => r.state === 'pending' && !failed(r)).map((r) => r.id),
    errors: [...read('exceptions'), ...read('console').filter(isError)].sort((a, b) => a.id - b.id),
    failedRequests: requests.filter(failed),
  };
}

/**
 * Every request the preview browser made for documents of `origin`, and its
 * console errors, oldest first, credentials masked. `readBody` returns the text
 * of a response while the browser is open, or null. Null when the browser is
 * not being recorded.
 */
export function recordedPreviewTraffic(
  browserId: string,
  origin: string,
): {
  requests: NetworkRecord[];
  consoleErrors: string[];
  readBody: (id: number, maxBytes: number) => Promise<string | null>;
} | null {
  const session = getBrowserSession(browserId);
  const entry = session && liveEntry(browserId, session);
  if (!entry) return null;
  const policy = { ...NO_SITE_POLICY, documents: documentPolicyFor('preview', origin) };
  const read = (buffer: CaptureBufferName): CaptureRecord[] =>
    (entry.recorder.query(PAGE_TAB_ID, buffer, { noMarkers: true })?.records ?? []).filter(
      (rec) => !recordRefusal(rec, policy),
    );
  return {
    requests: read('network').filter((r) => r.kind === 'network'),
    consoleErrors: read('console').flatMap((r) =>
      r.kind === 'console' && r.level === 'error' ? [r.text] : [],
    ),
    readBody: async (id, maxBytes) => {
      const body = await entry.recorder.getBody(PAGE_TAB_ID, id, { maxBytes });
      return body.status === 'ok' ? body.body : null;
    },
  };
}

export interface CloudInspectStepDeps {
  /** The session's site policy; the public-web browser passes it, the preview does not. */
  gate?: BrowserDomainGate;
  /**
   * preview: the configured preview origin (`resolvePreviewDriveOrigin`).
   * Required; reads of a page, frame or record from any other origin are
   * refused, so a page that escaped the pin is never read as the preview.
   */
  pinnedOrigin?: string;
  audit?: typeof logBrowserToolAudit;
}

/** Whether `op` is an inspection op or a desktop-only debug browser op on the cloud surfaces. */
export function isCloudInspectOp(op: string): boolean {
  return CLOUD_INSPECT_OP_SET.has(op) || DEVTOOLS_DESKTOP_ONLY_OP_SET.has(op);
}

/**
 * Run one inspection op on a Hub browser. `browserId` is the registry id the
 * surface drives (the chat session id, or `preview:<id>`). Never launches a
 * browser: there is nothing to read in one that has not loaded a page.
 */
export async function runCloudInspectStep(
  kind: CloudInspectSurface,
  chatSessionId: string,
  browserId: string,
  action: DevtoolsAction | { op: string },
  deps: CloudInspectStepDeps = {},
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const surface = surfaceFor(kind, deps.pinnedOrigin);
  const op = action.op;
  const plain = (markdown: string, hostExit: number, hostDetail: string): DevtoolsStepOutcome => {
    audit({ chatSessionId, op: `${kind}:${op}`, ok: false, hostExit, detail: hostDetail });
    return { markdown, hostExit, hostDetail };
  };
  if (DEVTOOLS_DESKTOP_ONLY_OP_SET.has(op)) {
    return plain(desktopOnlyOpMessage(kind, op), 2, 'desktop_only');
  }
  if (!CLOUD_INSPECT_OP_SET.has(op)) {
    return plain(`## ${surface.title}: ${op} is not an inspection op`, 1, 'bad_op');
  }
  if (kind === 'preview' && !deps.pinnedOrigin) {
    return plain(
      `## Preview: ${op} unavailable\n\nThis session has no ready preview, so there is no preview origin to read. Start it with {"tool":"preview","op":"start"} and wait until {"tool":"preview","op":"state"} says ready.`,
      2,
      'no_preview',
    );
  }
  const session = getBrowserSession(browserId);
  if (!session) {
    const how =
      kind === 'browser'
        ? 'Open the page with {"tool":"browser","op":"navigate","url":"…"} first'
        : 'Open the preview with {"tool":"preview","op":"navigate","route":"/"} first';
    return plain(
      `## ${surface.title}: ${op} unavailable\n\nThere is no ${kind === 'browser' ? 'agent browser' : 'preview browser'} open for this session, so there is nothing recorded to read. ${how}, then read it.`,
      1,
      'no_browser',
    );
  }
  let entry = liveEntry(browserId, session) ?? undefined;
  let startedNow = false;
  if (!entry) {
    // A start already under way began at launch, so it saw the page load.
    startedNow = !starting.has(browserId);
    entry = (await startCloudCapture(session)) ?? undefined;
  }
  if (!entry) {
    return plain(
      `## ${surface.title}: ${op} unavailable\n\nThe host could not open a DevTools protocol session on this browser in time, so it cannot be inspected right now. Try again in a moment.`,
      1,
      'not_attached',
    );
  }
  entry.lastUsed = Date.now();
  // The tool drives one page: a tab id from the desktop tool means nothing here.
  const { tab: _tab, ...rest } = action as DevtoolsAction & { tab?: number };
  void _tab;
  const pinned = rest as DevtoolsAction;
  const browserIdForDrive = browserId;
  const release = holdBrowserSessionOpen(browserId);
  let out: DevtoolsStepOutcome;
  try {
    out = await runDevtoolsReActStep(chatSessionId, pinned, {
      context: {
        // Each read counts as an agent step on this browser, so the Agent
        // browser pane refuses human input and follows this surface while it
        // runs. An approval wait sits between reads, so the human can still
        // use the pane then.
        drive: async (_sid, a, opts) => {
          incrementBrowserToolOpEntered(browserIdForDrive);
          try {
            return (await inspector.run({
              sessionId: browserIdForDrive,
              hubUrl: null,
              action: a,
              ...(opts ?? {}),
            } satisfies DevtoolsRequest)) as DevtoolsResult;
          } finally {
            notifyBrowserToolOpEnded(browserIdForDrive);
          }
        },
      },
      ...(deps.gate ? { sitePolicy: localDevtoolsSitePolicy(deps.gate) } : {}),
      documents: documentPolicyFor(kind, deps.pinnedOrigin),
      surface,
      audit,
    });
  } finally {
    release();
  }
  const stopReason = stopReasons.get(browserId);
  stopReasons.delete(browserId);
  if (startedNow && (op === 'console' || op === 'errors' || op === 'network')) {
    out = {
      ...out,
      markdown: `Recording of this browser started just now (${stopReason ?? 'it was not recording'}), so earlier events were not recorded. Reload the page to capture its load.\n\n${out.markdown}`,
    };
  }
  return out;
}
