/**
 * Records what each debug browser tab does, over the DevTools protocol
 * (Electron's `webContents.debugger`, or a Playwright CDP session on the Hub
 * through an adapter with the same shape), so an agent can ask about it afterwards: console
 * messages, uncaught exceptions and unhandled rejections, network requests,
 * WebSocket traffic and navigations. Record shapes, limits and masking rules
 * are in shared/utils/devtoolsCapture.ts.
 *
 * Observed with Electron 42 (Chromium's multi-client protocol):
 * - The human opening or closing DevTools on the tab does not detach this
 *   client; both get events. Any detach is still handled: a gap marker goes
 *   into every buffer and the recorder reattaches (right away, on
 *   `devtools-closed`, on the next navigation, and on a backoff timer).
 * - Closing the tab and our own detach() both report "target closed".
 * - Cross-site navigations and renderer crashes keep the client attached.
 * - Commands sent before the tab's first navigation resolve only after it,
 *   so nothing here awaits them, and navigations are recorded from
 *   Electron's own `did-navigate` events rather than Page events.
 * - Child targets (out-of-process iframes, dedicated and service workers)
 *   come through Target.setAutoAttach with flatten. Waiting for the debugger
 *   on start hung a page load in testing, so children start unpaused and the
 *   first messages of a fast worker can be missed.
 *
 * Nothing is written to disk. Buffers are bounded per buffer (entries and
 * bytes), and all tabs together are bounded by `maxTotalBytes`. Bodies stay
 * in Chromium (Network.enable buffer sizes below) and are fetched on demand.
 *
 * Masking is applied when records are read with `view: 'agent'` (the
 * default), per site and at read time, so the same capture can serve an
 * unmasked view to the person and a change of the setting applies to records
 * already kept. The setting lives outside the recorder
 * (electron/debug-browser-masking.ts on the desktop); the recorder only reads it. Console text, WebSocket payloads and bodies are not scanned for
 * secrets; only headers, cookies and URLs are masked.
 */

import {
  CAPTURE_BUFFERS,
  DEFAULT_CAPTURE_LIMITS,
  capText,
  formatConsoleArgs,
  maskCaptureRecord,
  matchesStatusClass,
  renderRemoteObject,
  toCaptureStack,
  truncationMarker,
  type CaptureAttachState,
  type CaptureBodyResult,
  type CaptureBufferName,
  type CaptureHeaders,
  type CaptureLimits,
  type CaptureMarkerRecord,
  type CaptureRecord,
  type CaptureTarget,
  type ConsoleLevel,
  type ConsoleRecord,
  type ExceptionRecord,
  type NavigationRecord,
  type NetworkRecord,
  type NetworkTiming,
  type StatusClass,
  type WebSocketRecord,
} from './devtoolsCapture.js';

/**
 * Runs in Node only (Electron main, the Hub server): body and frame sizes use
 * Node's Buffer. Declared here so this module type-checks under shared/,
 * which has no Node types.
 */
interface Bytes extends Uint8Array {
  subarray(start?: number, end?: number): Bytes;
  toString(encoding?: 'utf8' | 'base64'): string;
}
declare const Buffer: {
  from(text: string, encoding: 'utf8' | 'base64'): Bytes;
  byteLength(text: string, encoding: 'utf8'): number;
};

/** The read side of the person's per-site masking choice. */
export interface MaskingPolicy {
  /** Whether the agent sees `site`'s credentials masked. True for every site by default. */
  isMasked(site: string): boolean;
}

/** A synchronous event emitter: listeners run in order, a throwing one propagates to emit. */
function createEmitter() {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  return {
    on(event: string, fn: (payload: any) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    removeListener(event: string, fn: (payload: any) => void) {
      const list = listeners.get(event);
      if (!list) return;
      const i = list.lastIndexOf(fn);
      if (i >= 0) listeners.set(event, [...list.slice(0, i), ...list.slice(i + 1)]);
    },
    emit(event: string, payload: unknown) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    removeAllListeners() {
      listeners.clear();
    },
  };
}

export const CAPTURE_PROTOCOL_VERSION = '1.3';

/** What Chromium keeps of bodies for on-demand fetches (Network.enable options). */
export interface NetworkBodyBuffers {
  maxTotalBufferSize: number;
  maxResourceBufferSize: number;
  maxPostDataSize: number;
}

export const NETWORK_BODY_BUFFERS: Readonly<NetworkBodyBuffers> = Object.freeze({
  maxTotalBufferSize: 20_000_000,
  maxResourceBufferSize: 5_000_000,
  maxPostDataSize: 65_536,
});

/** Reattach delays after an unplanned detach; the last one repeats while the tab lives. */
export const REATTACH_DELAYS_MS = [250, 1000, 3000, 10_000] as const;

/**
 * Electron reports our own detach() later, and that late event also closes a
 * session attached in between, so a resume waits for it, at most this long.
 */
export const DETACH_WAIT_MS = 1000;

/** Console arguments hold page objects alive until released; release them this often. */
const RELEASE_DELAY_MS = 2000;

/**
 * Side storage per tab, outside the buffers but inside the total budget:
 * ExtraInfo waiting for its request, WebSocket URLs for their frames, and
 * keys of requests whose record is gone (so their late ExtraInfo is ignored).
 */
export const SIDE_LIMITS = Object.freeze({
  pendingExtra: { maxKeys: 200, maxBytes: 256_000 },
  sockets: { maxKeys: 1000, maxBytes: 512_000 },
  discarded: { maxKeys: 4000, maxBytes: 256_000 },
  contexts: { maxKeys: 2000, maxBytes: 256_000 },
});

/** The subset of Electron's Debugger the recorder uses. */
export interface CaptureDebugger {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: object, sessionId?: string): Promise<any>;
  on(
    event: 'message',
    listener: (event: unknown, method: string, params: any, sessionId?: string) => void,
  ): unknown;
  on(event: 'detach', listener: (event: unknown, reason: string) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

/** The subset of a tab's WebContents the recorder uses. */
export interface CaptureWebContents {
  readonly debugger: CaptureDebugger;
  getURL(): string;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export interface CaptureQuery {
  /** Only records with a larger id. */
  sinceId?: number;
  /** At most this many, the newest ones. */
  limit?: number;
  /** Console levels. */
  level?: ConsoleLevel[];
  /** Case-insensitive substring of the text, message, URL or payload preview. */
  text?: string;
  /** Case-insensitive substring of the record's URL. */
  url?: string;
  statusClass?: StatusClass[];
  resourceType?: string[];
  /** Leave out navigation and gap markers. */
  noMarkers?: boolean;
}

/**
 * agent: credentials masked unless the person turned masking off for the
 * record's site. human: as recorded.
 */
export type CaptureView = 'agent' | 'human';

export interface CaptureQueryResult {
  records: CaptureRecord[];
  /** Entries this buffer dropped to its limits since it was last cleared. */
  dropped: number;
  /** The largest id in the buffer, for the next "since" query. */
  lastId: number;
  /** More records matched than `limit` returned. */
  cut: boolean;
  attach: CaptureAttachState;
}

export interface CaptureRecorderOptions {
  limits?: CaptureLimits;
  now?: () => number;
  /** Timers, injectable for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
  /** The person's per-site choice; without it every site is masked. */
  masking?: MaskingPolicy;
  /** What the browser keeps of bodies for on-demand fetches; `NETWORK_BODY_BUFFERS` by default. */
  networkBuffers?: Readonly<NetworkBodyBuffers>;
  /**
   * The first record id. A host that replaces one page's recorder with a new
   * one starts it above every id the old one handed out, so an id or "since"
   * cursor an agent kept never names a different record.
   */
  firstId?: number;
}

interface Entry {
  record: CaptureRecord;
  bytes: number;
  /**
   * Still in its buffer. Eviction and clearing turn this off; anything that
   * kept the entry (request routing, exception ids) must check it before
   * changing the record, and a resize of a dead entry does nothing.
   */
  live: boolean;
  /** Data kept for this record outside it (a request's hops), measured with it. */
  aux?: unknown;
  /**
   * Run once when the entry leaves its buffer (evicted or cleared). Every
   * index that holds the entry (request routing, exception ids) registers
   * here, so nothing keeps a dropped record alive.
   */
  onDrop: Array<() => void>;
}

/** A bounded buffer: oldest out first, by entry count and estimated bytes. */
class RingBuffer {
  entries: Entry[] = [];
  bytes = 0;
  dropped = 0;
  constructor(
    readonly limit: { maxEntries: number; maxBytes: number },
    /** Every string kept is cut to this, whatever field it is in. */
    private readonly maxStringChars: number,
  ) {}

  push(record: CaptureRecord): Entry {
    capStrings(record, this.maxStringChars);
    const entry: Entry = { record, bytes: 0, live: true, onDrop: [] };
    entry.bytes = measure(entry);
    this.entries.push(entry);
    this.bytes += entry.bytes;
    this.trim();
    return entry;
  }

  /** Re-measure an entry whose record changed. */
  resize(entry: Entry) {
    if (!entry.live) return;
    capStrings(entry.record, this.maxStringChars);
    if (entry.aux !== undefined) capStrings(entry.aux, this.maxStringChars);
    const next = measure(entry);
    this.bytes += next - entry.bytes;
    entry.bytes = next;
    this.trim();
  }

  /** Drop the oldest entry; false when empty. */
  evictOldest(): boolean {
    const entry = this.entries.shift();
    if (!entry) return false;
    this.bytes -= entry.bytes;
    this.dropped++;
    drop(entry);
    return true;
  }

  private trim() {
    // The newest entry always stays, even alone over the byte limit.
    while (
      this.entries.length > 1 &&
      (this.entries.length > this.limit.maxEntries || this.bytes > this.limit.maxBytes)
    ) {
      this.evictOldest();
    }
  }

  clear() {
    const gone = this.entries;
    this.entries = [];
    for (const e of gone) drop(e);
    this.bytes = 0;
    this.dropped = 0;
  }
}

function drop(entry: Entry) {
  entry.live = false;
  const hooks = entry.onDrop;
  entry.onDrop = [];
  for (const hook of hooks) {
    try {
      hook();
    } catch {
      // An index cleanup must not stop the others.
    }
  }
}

/** Cut every string in `value` (objects and arrays, in place) to `max` characters. */
function capStrings(value: unknown, max: number, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 8) return;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (typeof v === 'string') {
      if (v.length > max) obj[key] = `${v.slice(0, Math.max(0, max - 3))}...`;
    } else if (v && typeof v === 'object') {
      capStrings(v, max, depth + 1);
    }
  }
}

function sizeOf(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 1024;
  }
}

function measure(entry: Entry): number {
  return sizeOf(entry.record) + (entry.aux === undefined ? 0 : sizeOf(entry.aux));
}

/**
 * A keyed store bounded by key count and estimated bytes; the oldest keys go
 * first. Values changed in place must be stored again with set() so their
 * size is measured.
 */
class SideStore<V> {
  private items = new Map<string, { value: V; bytes: number }>();
  bytes = 0;
  constructor(private readonly limit: { maxKeys: number; maxBytes: number }) {}

  get(key: string): V | undefined {
    return this.items.get(key)?.value;
  }

  has(key: string): boolean {
    return this.items.has(key);
  }

  set(key: string, value: V) {
    this.delete(key);
    const bytes = key.length + sizeOf(value);
    this.items.set(key, { value, bytes });
    this.bytes += bytes;
    while (
      this.items.size > 0 &&
      (this.items.size > this.limit.maxKeys || this.bytes > this.limit.maxBytes)
    ) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }

  /** Drop the oldest key; false when empty. */
  evictOldest(): boolean {
    const oldest = this.items.keys().next().value;
    if (oldest === undefined) return false;
    this.delete(oldest);
    return true;
  }

  get size(): number {
    return this.items.size;
  }

  /** A snapshot of the keys, safe to delete from while iterating. */
  keys(): string[] {
    return [...this.items.keys()];
  }

  delete(key: string) {
    const item = this.items.get(key);
    if (!item) return;
    this.items.delete(key);
    this.bytes -= item.bytes;
  }

  clear() {
    this.items.clear();
    this.bytes = 0;
  }
}

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const CONSOLE_LEVELS: Record<string, ConsoleLevel> = {
  log: 'log',
  info: 'info',
  debug: 'debug',
  warning: 'warning',
  warn: 'warning',
  error: 'error',
  assert: 'error',
  verbose: 'verbose',
  trace: 'log',
  dir: 'log',
  dirxml: 'log',
  table: 'log',
  count: 'log',
  timeEnd: 'log',
  clear: 'log',
  startGroup: 'log',
  startGroupCollapsed: 'log',
  endGroup: 'log',
  profile: 'log',
  profileEnd: 'log',
};

/** One hop of a request: the first request, then one per redirect. */
interface Hop {
  url: string;
  method: string;
  requestHeaders: CaptureHeaders;
  response: {
    status: number;
    headers: CaptureHeaders;
    /** Whether a responseReceivedExtraInfo belongs to this response; null when not said. */
    hasExtra: boolean | null;
  } | null;
}

/**
 * Everything known about one request id, by hop. ExtraInfo events carry no
 * hop, only order. A hop has both of them or neither (redirectHasExtraInfo
 * for a redirected hop, hasExtraInfo for the final response); the n-th of
 * each kind belongs to the n-th hop that has them. The record is rebuilt on
 * every event, so an ExtraInfo that arrives late lands on its own hop.
 */
interface Correlation {
  hops: Hop[];
  requestExtras: CaptureHeaders[];
  /**
   * The status code is kept too: a response blocked by CORS reaches us only
   * as responseReceivedExtraInfo followed by loadingFailed.
   */
  responseExtras: Array<{ headers: CaptureHeaders; status: number | null }>;
}

interface LiveRequest {
  entry: Entry;
  startTs: number | null;
  corr: Correlation;
  /** The response's timing, kept until loadingFinished for the total. */
  timing?: unknown;
}

const newCorrelation = (): Correlation => ({ hops: [], requestExtras: [], responseExtras: [] });

interface TabCapture {
  id: number;
  wc: CaptureWebContents;
  /**
   * Read once at attach time: a destroyed WebContents throws on property
   * access, and teardown runs from its destroyed event.
   */
  dbg: CaptureDebugger;
  buffers: Record<CaptureBufferName, RingBuffer>;
  attach: CaptureAttachState;
  reattachTimer: unknown;
  /** Our own detach is waiting for its event (a timer handle), or null. */
  awaitingDetach: unknown;
  /** The person resumed while that event was pending. */
  resumeQueued: boolean;
  reattachAttempt: number;
  /**
   * When the current recording interval began (epoch ms). Runtime.enable and
   * Log.enable replay messages Chromium kept, including ones from before a
   * pause or detach; console, log and exception events stamped earlier are
   * dropped so a gap stays a gap and nothing is recorded twice.
   */
  recordingSince: number;
  /** Child targets by session id. */
  targets: Map<string, CaptureTarget>;
  /**
   * Network records by `${session}|${requestId}`, for the events that follow.
   * Kept after the request ends (late ExtraInfo) until the record leaves the buffer.
   */
  requests: Map<string, LiveRequest>;
  /** ExtraInfo that arrived before its request, by the same key. */
  pendingExtra: SideStore<Correlation>;
  /** WebSocket URLs by key, for labelling their frames. */
  sockets: SideStore<string>;
  /**
   * Security origin of each live JavaScript context, by
   * `${session}|${executionContextId}`, so a console message or exception
   * records which frame or worker produced it, not just the page it was on.
   */
  contexts: SideStore<string>;
  /** Keys of requests whose record left the buffer; their late events are ignored. */
  discarded: SideStore<true>;
  /**
   * Exceptions by `${session}|${exceptionId}`, to mark rejections handled
   * later; each target numbers its exceptions on its own.
   */
  exceptionIds: Map<string, Entry>;
  releaseTimers: Map<string, unknown>;
  unwire: () => void;
}

const PAGE_TARGET: CaptureTarget = { sessionId: null, type: 'page', url: '' };

export function createCaptureRecorder(opts: CaptureRecorderOptions = {}) {
  const limits = opts.limits ?? DEFAULT_CAPTURE_LIMITS;
  // A last cap for any string a field-specific limit does not cover (stack
  // frame URLs and names, protocol enums from a misbehaving target).
  const maxStringChars = Math.max(
    limits.maxMessageChars,
    limits.maxUrlChars,
    limits.maxHeaderValueChars,
  );
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const log = opts.log ?? (() => {});
  const events = createEmitter();
  const tabs = new Map<number, TabCapture>();
  const masking: MaskingPolicy = opts.masking ?? { isMasked: () => true };
  const networkBuffers = opts.networkBuffers ?? NETWORK_BODY_BUFFERS;
  let nextId = Math.max(1, Math.floor(opts.firstId ?? 1));

  function safe(label: string, fn: () => void) {
    try {
      fn();
    } catch (err) {
      log(`[capture] ${label} ignored: ${(err as Error)?.message ?? err}`);
    }
  }

  function send(
    tab: TabCapture,
    method: string,
    params?: object,
    sessionId?: string,
  ): Promise<any> {
    try {
      const p = sessionId
        ? tab.dbg.sendCommand(method, params ?? {}, sessionId)
        : tab.dbg.sendCommand(method, params ?? {});
      return Promise.resolve(p);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Fire and forget: a failed enable must never break the page or the recorder. */
  function fire(tab: TabCapture, method: string, params?: object, sessionId?: string) {
    send(tab, method, params, sessionId).catch((err: unknown) =>
      log(`[capture] ${method} failed: ${(err as Error)?.message ?? err}`),
    );
  }

  function pageUrl(tab: TabCapture): string {
    try {
      return tab.wc.isDestroyed() ? '' : capText(tab.wc.getURL(), limits.maxUrlChars).text;
    } catch {
      return '';
    }
  }

  function sideBytes(tab: TabCapture): number {
    return tab.pendingExtra.bytes + tab.sockets.bytes + tab.discarded.bytes + tab.contexts.bytes;
  }

  /** Everything retained: every buffer and the side storage of every tab. */
  function totalBytes(): number {
    let total = 0;
    for (const tab of tabs.values()) {
      for (const b of CAPTURE_BUFFERS) total += tab.buffers[b].bytes;
      total += sideBytes(tab);
    }
    return total;
  }

  /** Over the all-tabs budget: drop the oldest entry of the fullest buffer anywhere. */
  function enforceTotal() {
    let total = totalBytes();
    while (total > limits.maxTotalBytes) {
      // Buffers and side storage share the budget: the fullest store of any
      // tab gives up its oldest item.
      let fullest: { bytes: number; evictOldest(): boolean } | null = null;
      for (const tab of tabs.values()) {
        const stores = [
          ...CAPTURE_BUFFERS.map((b) => tab.buffers[b]),
          tab.pendingExtra,
          tab.sockets,
          tab.discarded,
          tab.contexts,
        ];
        for (const store of stores) {
          if (store.bytes > 0 && (!fullest || store.bytes > fullest.bytes)) fullest = store;
        }
      }
      if (!fullest) return;
      const before = fullest.bytes;
      if (!fullest.evictOldest()) return;
      total -= before - fullest.bytes;
    }
  }

  function add(tab: TabCapture, buffer: CaptureBufferName, record: CaptureRecord): Entry {
    const entry = tab.buffers[buffer].push(record);
    enforceTotal();
    events.emit('record', { tabId: tab.id, buffer, record });
    return entry;
  }

  function base(tab: TabCapture) {
    return { id: nextId++, ts: now(), pageUrl: pageUrl(tab) };
  }

  function marker(
    tab: TabCapture,
    kind: CaptureMarkerRecord['marker'],
    reason: string | null,
    url: string | null,
    buffers: readonly CaptureBufferName[] = CAPTURE_BUFFERS,
  ) {
    for (const b of buffers) {
      add(tab, b, { ...base(tab), kind: 'marker', marker: kind, reason, url });
    }
  }

  function setAttach(tab: TabCapture, next: CaptureAttachState) {
    tab.attach = next;
    events.emit('state', { tabId: tab.id, attach: next });
  }

  function targetOf(tab: TabCapture, sessionId?: string): CaptureTarget {
    if (!sessionId) return { ...PAGE_TARGET, url: pageUrl(tab) };
    return tab.targets.get(sessionId) ?? { sessionId, type: 'unknown', url: '' };
  }

  // ------------------------------------------------------------ attaching

  /** Domains every target gets. Nothing expensive: no DOM, CSS, Debugger or Profiler. */
  function enableDomains(tab: TabCapture, sessionId?: string) {
    fire(tab, 'Runtime.enable', {}, sessionId);
    fire(tab, 'Network.enable', networkBuffers, sessionId);
    if (!sessionId) fire(tab, 'Log.enable', {}, sessionId);
    fire(
      tab,
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId,
    );
  }

  /** Attach and enable; false when the debugger refused. */
  function tryAttach(tab: TabCapture): boolean {
    if (tab.wc.isDestroyed()) return false;
    try {
      if (!tab.dbg.isAttached()) tab.dbg.attach(CAPTURE_PROTOCOL_VERSION);
    } catch (err) {
      log(`[capture] tab ${tab.id} attach failed: ${(err as Error)?.message ?? err}`);
      return false;
    }
    tab.targets.clear();
    tab.contexts.clear();
    // Before enabling: replayed messages arrive later and must compare against this.
    tab.recordingSince = now();
    enableDomains(tab);
    return true;
  }

  /** A protocol timestamp (epoch ms) from before this recording interval: a replay. */
  function replayed(tab: TabCapture, timestamp: unknown): boolean {
    const ts = num(timestamp);
    return ts !== null && ts < tab.recordingSince;
  }

  function cancelReattach(tab: TabCapture) {
    if (tab.reattachTimer !== null) clearTimer(tab.reattachTimer);
    tab.reattachTimer = null;
  }

  function scheduleReattach(tab: TabCapture) {
    cancelReattach(tab);
    const delay = REATTACH_DELAYS_MS[Math.min(tab.reattachAttempt, REATTACH_DELAYS_MS.length - 1)];
    tab.reattachAttempt++;
    tab.reattachTimer = setTimer(() => {
      tab.reattachTimer = null;
      reattach(tab);
    }, delay);
  }

  /** After an unplanned detach: try now; keep trying while the tab lives. */
  function reattach(tab: TabCapture) {
    if (tab.attach.state !== 'detached' || !tabs.has(tab.id)) return;
    if (tryAttach(tab)) {
      cancelReattach(tab);
      tab.reattachAttempt = 0;
      marker(tab, 'resumed', null, null);
      setAttach(tab, { state: 'recording', since: now() });
    } else {
      scheduleReattach(tab);
    }
  }

  function onDetach(tab: TabCapture, reason: string) {
    if (tab.awaitingDetach !== null) {
      detachSettled(tab);
      return;
    }
    // Pausing and closing change the state before detaching, so their own
    // detach event (Electron reports "target closed") lands here and stops.
    if (tab.attach.state !== 'recording') return;
    const why = typeof reason === 'string' && reason ? reason : 'unknown';
    tab.targets.clear();
    tab.contexts.clear();
    marker(tab, 'gap', why, null);
    setAttach(tab, { state: 'detached', since: now(), reason: why });
    if (tab.wc.isDestroyed()) return;
    // "target closed" comes just before a closing tab's destroyed event:
    // retry slowly so the tab is gone first. Navigation and devtools-closed
    // still reattach at once.
    tab.reattachAttempt = why === 'target closed' ? REATTACH_DELAYS_MS.length - 1 : 0;
    scheduleReattach(tab);
  }

  /** Detach on purpose; call after moving the state off 'recording'. */
  function selfDetach(tab: TabCapture) {
    cancelReattach(tab);
    try {
      if (!tab.wc.isDestroyed() && tab.dbg.isAttached()) {
        // Set before detach(): the event may also come synchronously.
        tab.awaitingDetach = setTimer(() => detachSettled(tab), DETACH_WAIT_MS);
        tab.dbg.detach();
      }
    } catch {
      // Already gone.
    }
  }

  /** Our own detach event arrived (or never will): a queued resume may attach now. */
  function detachSettled(tab: TabCapture) {
    if (tab.awaitingDetach !== null) clearTimer(tab.awaitingDetach);
    tab.awaitingDetach = null;
    if (tab.resumeQueued && tabs.has(tab.id)) {
      tab.resumeQueued = false;
      startResume(tab);
    }
  }

  // ------------------------------------------------------------- messages

  function scheduleRelease(tab: TabCapture, sessionId?: string) {
    const key = sessionId ?? '';
    if (tab.releaseTimers.has(key)) return;
    tab.releaseTimers.set(
      key,
      setTimer(() => {
        tab.releaseTimers.delete(key);
        if (tab.attach.state !== 'recording') return;
        // Our session's console group only; DevTools has its own.
        send(tab, 'Runtime.releaseObjectGroup', { objectGroup: 'console' }, sessionId).catch(
          () => {},
        );
      }, RELEASE_DELAY_MS),
    );
  }

  function hasObjectIds(list: unknown[]): boolean {
    return list.some(
      (a) =>
        !!a && typeof a === 'object' && typeof (a as { objectId?: unknown }).objectId === 'string',
    );
  }

  // Runtime.enable reports every existing context first, then each new one.
  function onContextCreated(tab: TabCapture, p: any, sessionId?: string) {
    const c = p?.context;
    if (num(c?.id) === null || typeof c?.origin !== 'string') return;
    tab.contexts.set(reqKey(sessionId, String(c.id)), capText(c.origin, limits.maxUrlChars).text);
    enforceTotal();
  }

  /** The origin of the context that produced an event; null when not known. */
  function contextOrigin(
    tab: TabCapture,
    sessionId: string | undefined,
    id: unknown,
  ): string | null {
    if (num(id) === null) return null;
    return tab.contexts.get(reqKey(sessionId, String(id))) ?? null;
  }

  function onConsole(tab: TabCapture, p: any, sessionId?: string) {
    if (replayed(tab, p?.timestamp)) return;
    const rawArgs: unknown[] = Array.isArray(p?.args) ? p.args : [];
    let truncated = rawArgs.length > limits.maxArgs;
    const args = rawArgs.slice(0, limits.maxArgs).map((a) => {
      const r = capText(renderRemoteObject(a), limits.maxArgChars);
      truncated ||= r.cut;
      return r.text;
    });
    const message = capText(formatConsoleArgs(args), limits.maxMessageChars);
    truncated ||= message.cut;
    const type = str(p?.type, 'log');
    const record: ConsoleRecord = {
      ...base(tab),
      kind: 'console',
      level: CONSOLE_LEVELS[type] ?? 'log',
      type,
      source: 'console',
      text: message.text,
      args,
      truncated,
      stack: toCaptureStack(p?.stackTrace, limits.maxStackFrames),
      url: null,
      contextOrigin: contextOrigin(tab, sessionId, p?.executionContextId),
      target: targetOf(tab, sessionId),
    };
    if (num(p?.timestamp) !== null) record.ts = p.timestamp;
    add(tab, 'console', record);
    if (hasObjectIds(rawArgs)) scheduleRelease(tab, sessionId);
  }

  function onLogEntry(tab: TabCapture, p: any, sessionId?: string) {
    const e = p?.entry;
    if (!e || typeof e !== 'object' || replayed(tab, e.timestamp)) return;
    const text = capText(str(e.text), limits.maxMessageChars);
    const level = str(e.level, 'info');
    const record: ConsoleRecord = {
      ...base(tab),
      kind: 'console',
      level: (['verbose', 'info', 'warning', 'error'].includes(level)
        ? level
        : 'info') as ConsoleLevel,
      type: str(e.source, 'other'),
      source: 'browser',
      text: text.text,
      args: [],
      truncated: text.cut,
      stack: toCaptureStack(e.stackTrace, limits.maxStackFrames),
      url: e.url ? capText(str(e.url), limits.maxUrlChars).text : null,
      // Chromium's own messages name no context.
      contextOrigin: null,
      target: targetOf(tab, sessionId),
    };
    if (num(e.timestamp) !== null) record.ts = e.timestamp;
    add(tab, 'console', record);
    if (Array.isArray(e.args) && hasObjectIds(e.args)) scheduleRelease(tab, sessionId);
  }

  function onException(tab: TabCapture, p: any, sessionId?: string) {
    const d = p?.exceptionDetails;
    if (!d || typeof d !== 'object' || replayed(tab, p?.timestamp)) return;
    const text = str(d.text);
    const rejection = /in promise/i.test(text);
    const described = d.exception ? renderRemoteObject(d.exception) : '';
    // The description carries the stack as text; the first line is the message.
    const firstLine = described.split('\n')[0];
    const message = capText(
      firstLine && !/^Uncaught/.test(firstLine)
        ? `${text.replace(/\s*$/, '')} ${firstLine}`.trim()
        : text || firstLine || 'Exception',
      limits.maxMessageChars,
    ).text;
    const record: ExceptionRecord = {
      ...base(tab),
      kind: 'exception',
      type: rejection ? 'unhandled-rejection' : 'uncaught',
      message,
      stack: toCaptureStack(d.stackTrace, limits.maxStackFrames),
      url: d.url ? capText(str(d.url), limits.maxUrlChars).text : null,
      line: num(d.lineNumber) === null ? null : d.lineNumber + 1,
      column: num(d.columnNumber) === null ? null : d.columnNumber + 1,
      handledLater: false,
      contextOrigin: contextOrigin(tab, sessionId, d.executionContextId),
      target: targetOf(tab, sessionId),
    };
    if (num(p?.timestamp) !== null) record.ts = p.timestamp;
    const entry = add(tab, 'exceptions', record);
    if (num(d.exceptionId) !== null && entry.live) {
      const key = reqKey(sessionId, String(d.exceptionId));
      tab.exceptionIds.set(key, entry);
      entry.onDrop.push(() => {
        if (tab.exceptionIds.get(key) === entry) tab.exceptionIds.delete(key);
      });
      if (tab.exceptionIds.size > limits.buffers.exceptions.maxEntries) {
        const oldest = tab.exceptionIds.keys().next().value;
        if (oldest !== undefined) tab.exceptionIds.delete(oldest);
      }
    }
    if (d.exception?.objectId) scheduleRelease(tab, sessionId);
  }

  function onExceptionRevoked(tab: TabCapture, p: any, sessionId?: string) {
    if (num(p?.exceptionId) === null) return;
    const key = reqKey(sessionId, String(p.exceptionId));
    const entry = tab.exceptionIds.get(key);
    if (!entry) return;
    tab.exceptionIds.delete(key);
    if (!entry.live) return;
    (entry.record as ExceptionRecord).handledLater = true;
    tab.buffers.exceptions.resize(entry);
    enforceTotal();
    events.emit('updated', { tabId: tab.id });
  }

  // ------------------------------------------------------------- network

  function headersOf(raw: unknown): CaptureHeaders {
    const out: CaptureHeaders = {};
    if (!raw || typeof raw !== 'object') return out;
    let n = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (n++ >= limits.maxHeaders) break;
      out[k] = capText(String(v), limits.maxHeaderValueChars).text;
    }
    return out;
  }

  /** Raw headers from an ExtraInfo event win over the filtered ones. */
  function mergeHeaders(base: CaptureHeaders, raw: CaptureHeaders): CaptureHeaders {
    const lower = new Set(Object.keys(raw).map((k) => k.toLowerCase()));
    const out: CaptureHeaders = {};
    for (const [k, v] of Object.entries(base)) if (!lower.has(k.toLowerCase())) out[k] = v;
    return { ...out, ...raw };
  }

  /**
   * Add ExtraInfo to the request of `key`: its live record, or side storage
   * until the request arrives. Dropped when the record is already gone.
   */
  function addExtra(tab: TabCapture, key: string, add: (corr: Correlation) => void) {
    const live = liveRequest(tab, key);
    if (live) {
      add(live.corr);
      rebuild(live.entry.record as NetworkRecord, live.corr);
      update(tab, live.entry);
      return;
    }
    if (tab.discarded.has(key)) return;
    const corr = tab.pendingExtra.get(key) ?? newCorrelation();
    add(corr);
    tab.pendingExtra.set(key, corr);
    enforceTotal();
  }

  /** Extras beyond the hops a request may keep are dropped; the ordinals stay aligned. */
  function pushCapped<T>(list: T[], item: T) {
    if (list.length < limits.maxRedirects + 2) list.push(item);
  }

  /** The record of `key` left the buffer: forget its routing and ignore what follows. */
  function discard(tab: TabCapture, key: string) {
    tab.requests.delete(key);
    tab.pendingExtra.delete(key);
    tab.discarded.set(key, true);
  }

  /** Headers, redirects and the current hop of `rec`, from its hops and their ExtraInfo. */
  function rebuild(rec: NetworkRecord, corr: Correlation) {
    let requestOrdinal = 0;
    let responseOrdinal = 0;
    const hops = corr.hops.map((hop) => {
      // hasExtraInfo / redirectHasExtraInfo cover both ExtraInfo events of a
      // hop; a hop still waiting for its response may have them.
      const eligible = hasExtraInfo(hop);
      const reqExtra = eligible ? corr.requestExtras[requestOrdinal++] : undefined;
      let responseHeaders: CaptureHeaders | null = null;
      let extraStatus: number | null = null;
      if (hop.response) {
        const extra = eligible ? corr.responseExtras[responseOrdinal++] : undefined;
        responseHeaders = extra
          ? mergeHeaders(hop.response.headers, extra.headers)
          : hop.response.headers;
      } else if (eligible) {
        // No responseReceived (yet, or ever for a CORS-blocked response):
        // the ExtraInfo is all there is.
        const extra = corr.responseExtras[responseOrdinal];
        if (extra) {
          responseHeaders = extra.headers;
          extraStatus = extra.status;
        }
      }
      return {
        hop,
        requestHeaders: reqExtra ? mergeHeaders(hop.requestHeaders, reqExtra) : hop.requestHeaders,
        responseHeaders,
        extraStatus,
      };
    });
    const last = hops[hops.length - 1];
    if (!last) return;
    rec.url = last.hop.url;
    rec.method = last.hop.method;
    rec.requestHeaders = last.requestHeaders;
    rec.responseHeaders = last.responseHeaders ?? {};
    if (!last.hop.response) rec.status = last.extraStatus;
    rec.redirects = hops.slice(0, -1).map((h) => ({
      url: h.hop.url,
      status: h.hop.response?.status ?? 0,
      responseHeaders: h.responseHeaders ?? {},
    }));
  }

  function hasExtraInfo(hop: Hop): boolean {
    return hop.response?.hasExtra !== false;
  }

  function hopOf(request: any): Hop {
    return {
      url: capText(str(request?.url), limits.maxUrlChars).text,
      method: str(request?.method, 'GET'),
      requestHeaders: headersOf(request?.headers),
      response: null,
    };
  }

  const extraFlag = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

  const reqKey = (sessionId: string | undefined, requestId: string) =>
    `${sessionId ?? ''}|${requestId}`;

  function update(tab: TabCapture, entry: Entry) {
    if (!entry.live) return;
    tab.buffers.network.resize(entry);
    enforceTotal();
    events.emit('updated', { tabId: tab.id });
  }

  /** The routing of `key`, only while its record is still in the buffer. */
  function liveRequest(tab: TabCapture, key: string): LiveRequest | undefined {
    const live = tab.requests.get(key);
    if (live && !live.entry.live) {
      discard(tab, key);
      return undefined;
    }
    return live;
  }

  function initiatorOf(raw: any): NetworkRecord['initiator'] {
    if (!raw || typeof raw !== 'object') return null;
    return {
      type: str(raw.type, 'other'),
      url: raw.url ? capText(str(raw.url), limits.maxUrlChars).text : null,
      line: num(raw.lineNumber) === null ? null : raw.lineNumber + 1,
      column: num(raw.columnNumber) === null ? null : raw.columnNumber + 1,
      stack: toCaptureStack(raw.stack, limits.maxStackFrames),
    };
  }

  function applyResponse(rec: NetworkRecord, response: any) {
    rec.status = num(response?.status);
    rec.statusText = str(response?.statusText);
    rec.protocol = response?.protocol ? str(response.protocol) : rec.protocol;
    rec.mimeType = response?.mimeType ? str(response.mimeType) : rec.mimeType;
    if (response?.fromDiskCache || response?.fromPrefetchCache || response?.fromEarlyHints) {
      rec.fromCache = true;
    }
    if (response?.fromServiceWorker) rec.fromServiceWorker = true;
  }

  function timingOf(response: any, endTs: number | null): NetworkTiming | null {
    const t = response?.timing;
    if (!t || typeof t !== 'object') return null;
    const span = (a: unknown, b: unknown) => {
      const x = num(a);
      const y = num(b);
      return x === null || y === null || x < 0 || y < 0 ? null : Math.max(0, y - x);
    };
    const firstPhase = [t.dnsStart, t.connectStart, t.sendStart]
      .map(num)
      .find((v) => v !== null && v >= 0);
    const requestTime = num(t.requestTime);
    const headersEnd = num(t.receiveHeadersEnd);
    const total =
      requestTime !== null && endTs !== null && endTs >= requestTime
        ? (endTs - requestTime) * 1000
        : null;
    return {
      queued: firstPhase ?? null,
      dns: span(t.dnsStart, t.dnsEnd),
      connect: span(t.connectStart, t.connectEnd),
      ssl: span(t.sslStart, t.sslEnd),
      send: span(t.sendStart, t.sendEnd),
      wait: span(t.sendEnd, t.receiveHeadersEnd),
      receive: total !== null && headersEnd !== null ? Math.max(0, total - headersEnd) : null,
      total,
    };
  }

  function onRequestWillBeSent(tab: TabCapture, p: any, sessionId?: string) {
    const requestId = str(p?.requestId);
    const request = p?.request;
    if (!requestId || !request || typeof request !== 'object') return;
    const key = reqKey(sessionId, requestId);
    const live = liveRequest(tab, key);
    if (live && p.redirectResponse) {
      // Same request id, next hop: the current hop ends with the redirect response.
      const { corr } = live;
      const current = corr.hops[corr.hops.length - 1];
      if (current) {
        current.response = {
          status: num(p.redirectResponse.status) ?? 0,
          headers: headersOf(p.redirectResponse.headers),
          hasExtra: extraFlag(p.redirectHasExtraInfo),
        };
      }
      if (corr.hops.length > limits.maxRedirects) {
        // Drop the oldest hop with the ExtraInfo that belongs to it.
        const [oldest] = corr.hops.splice(0, 1);
        if (hasExtraInfo(oldest)) {
          corr.requestExtras.splice(0, 1);
          if (oldest.response) corr.responseExtras.splice(0, 1);
        }
      }
      corr.hops.push(hopOf(request));
      const rec = live.entry.record as NetworkRecord;
      rec.status = null;
      rec.statusText = '';
      rec.hasPostData = !!request.hasPostData;
      rebuild(rec, corr);
      update(tab, live.entry);
      return;
    }
    // A new request; ExtraInfo that came first is waiting under the same key.
    const corr = tab.pendingExtra.get(key) ?? newCorrelation();
    tab.pendingExtra.delete(key);
    tab.discarded.delete(key);
    corr.hops = [hopOf(request)];
    const record: NetworkRecord = {
      ...base(tab),
      kind: 'network',
      requestId,
      method: 'GET',
      url: '',
      resourceType: str(p.type, 'Other'),
      state: 'pending',
      status: null,
      statusText: '',
      protocol: null,
      mimeType: null,
      requestHeaders: {},
      responseHeaders: {},
      initiator: initiatorOf(p.initiator),
      timing: null,
      fromCache: false,
      fromServiceWorker: false,
      encodedSize: null,
      hasPostData: !!request.hasPostData,
      failure: null,
      redirects: [],
      documentUrl:
        typeof p.documentURL === 'string' && p.documentURL
          ? capText(p.documentURL, limits.maxUrlChars).text
          : null,
      ...(str(p.type) === 'Document' && str(p.loaderId) === requestId
        ? { navigation: true as const }
        : {}),
      target: targetOf(tab, sessionId),
    };
    rebuild(record, corr);
    if (num(p.wallTime) !== null) record.ts = Math.round(p.wallTime * 1000);
    const entry = add(tab, 'network', record);
    if (!entry.live) {
      // The total budget evicted the record during its own insertion.
      discard(tab, key);
      return;
    }
    tab.requests.set(key, { entry, startTs: num(p.timestamp), corr });
    entry.onDrop.push(() => {
      if (tab.requests.get(key)?.entry === entry) discard(tab, key);
    });
    // The hops are measured with the record they belong to.
    entry.aux = corr;
    update(tab, entry);
  }

  function onRequestExtra(tab: TabCapture, p: any, sessionId?: string) {
    const requestId = str(p?.requestId);
    if (!requestId) return;
    const key = reqKey(sessionId, requestId);
    const headers = headersOf(p.headers);
    addExtra(tab, key, (corr) => pushCapped(corr.requestExtras, headers));
  }

  function onResponseReceived(tab: TabCapture, p: any, sessionId?: string) {
    const key = reqKey(sessionId, str(p?.requestId));
    const live = liveRequest(tab, key);
    if (!live || !p.response || typeof p.response !== 'object') return;
    const rec = live.entry.record as NetworkRecord;
    const current = live.corr.hops[live.corr.hops.length - 1];
    if (current) {
      // Old Chromium put the sent headers on the response.
      if (Object.keys(current.requestHeaders).length === 0 && p.response.requestHeaders) {
        current.requestHeaders = headersOf(p.response.requestHeaders);
      }
      current.response = {
        status: num(p.response.status) ?? 0,
        headers: headersOf(p.response.headers),
        hasExtra: extraFlag(p.hasExtraInfo),
      };
    }
    applyResponse(rec, p.response);
    if (p.type) rec.resourceType = str(p.type, rec.resourceType);
    rec.timing = timingOf(p.response, null);
    live.timing = p.response.timing;
    rebuild(rec, live.corr);
    update(tab, live.entry);
  }

  function onResponseExtra(tab: TabCapture, p: any, sessionId?: string) {
    const requestId = str(p?.requestId);
    if (!requestId) return;
    const key = reqKey(sessionId, requestId);
    const extra = { headers: headersOf(p.headers), status: num(p.statusCode) };
    addExtra(tab, key, (corr) => pushCapped(corr.responseExtras, extra));
  }

  function onServedFromCache(tab: TabCapture, p: any, sessionId?: string) {
    const live = liveRequest(tab, reqKey(sessionId, str(p?.requestId)));
    if (!live) return;
    (live.entry.record as NetworkRecord).fromCache = true;
    update(tab, live.entry);
  }

  function onLoadingFinished(tab: TabCapture, p: any, sessionId?: string) {
    const key = reqKey(sessionId, str(p?.requestId));
    const live = liveRequest(tab, key);
    const rec = live?.entry.record as NetworkRecord | undefined;
    if (!live || !rec || rec.state !== 'pending') return;
    rec.state = 'finished';
    rec.encodedSize = num(p.encodedDataLength);
    const endTs = num(p.timestamp);
    rec.timing = live.timing ? timingOf({ timing: live.timing }, endTs) : rec.timing;
    if (rec.timing && rec.timing.total === null && live.startTs !== null && endTs !== null) {
      rec.timing.total = Math.max(0, (endTs - live.startTs) * 1000);
    }
    live.timing = undefined;
    update(tab, live.entry);
  }

  function onLoadingFailed(tab: TabCapture, p: any, sessionId?: string) {
    const key = reqKey(sessionId, str(p?.requestId));
    const live = liveRequest(tab, key);
    const rec = live?.entry.record as NetworkRecord | undefined;
    if (!live || !rec || rec.state !== 'pending') return;
    rec.state = 'failed';
    if (p.type) rec.resourceType = str(p.type, rec.resourceType);
    const cors = p.corsErrorStatus?.corsError;
    rec.failure = {
      errorText: str(p.errorText, 'failed'),
      canceled: !!p.canceled,
      blockedReason: p.blockedReason ? str(p.blockedReason) : null,
      corsError: cors ? str(cors) : null,
    };
    live.timing = undefined;
    update(tab, live.entry);
  }

  // ----------------------------------------------------------- websockets

  function socketRecord(
    tab: TabCapture,
    p: any,
    sessionId: string | undefined,
    patch: Partial<WebSocketRecord> & Pick<WebSocketRecord, 'event'>,
  ) {
    const requestId = str(p?.requestId);
    if (!requestId) return;
    const key = reqKey(sessionId, requestId);
    const record: WebSocketRecord = {
      ...base(tab),
      kind: 'websocket',
      requestId,
      url: tab.sockets.get(key) ?? '',
      direction: null,
      opcode: null,
      size: null,
      preview: null,
      truncated: false,
      detail: null,
      target: targetOf(tab, sessionId),
      ...patch,
    };
    add(tab, 'websocket', record);
  }

  function onSocketCreated(tab: TabCapture, p: any, sessionId?: string) {
    const requestId = str(p?.requestId);
    if (!requestId) return;
    const url = capText(str(p.url), limits.maxUrlChars).text;
    tab.sockets.set(reqKey(sessionId, requestId), url);
    enforceTotal();
    socketRecord(tab, p, sessionId, { event: 'created', url });
  }

  function onSocketFrame(
    tab: TabCapture,
    p: any,
    sessionId: string | undefined,
    direction: 'sent' | 'received',
  ) {
    const frame = p?.response;
    if (!frame || typeof frame !== 'object') return;
    const opcode = num(frame.opcode);
    const payload = str(frame.payloadData);
    let preview: string;
    let size: number;
    let truncated = false;
    if (opcode === 1) {
      size = Buffer.byteLength(payload, 'utf8');
      const cut = capText(payload, limits.maxFramePreviewChars);
      preview = cut.text;
      truncated = cut.cut;
    } else {
      // Binary and control frames arrive base64 encoded.
      size = Buffer.from(payload, 'base64').length;
      preview =
        opcode === 2 ? `[binary frame, ${size} bytes]` : `[control frame, opcode ${opcode ?? '?'}]`;
    }
    socketRecord(tab, p, sessionId, {
      event: 'frame',
      direction,
      opcode,
      size,
      preview,
      truncated,
    });
  }

  // ------------------------------------------------------------- targets

  function onAttachedToTarget(tab: TabCapture, p: any) {
    const sessionId = str(p?.sessionId);
    if (!sessionId) return;
    const info = p.targetInfo ?? {};
    const type = str(info.type, 'unknown');
    tab.targets.set(sessionId, {
      sessionId,
      type,
      url: capText(str(info.url), limits.maxUrlChars).text,
    });
    enableDomains(tab, sessionId);
    if (p.waitingForDebugger) fire(tab, 'Runtime.runIfWaitingForDebugger', {}, sessionId);
  }

  const HANDLERS: Record<string, (tab: TabCapture, params: any, sessionId?: string) => void> = {
    'Runtime.consoleAPICalled': onConsole,
    'Runtime.exceptionThrown': onException,
    'Runtime.exceptionRevoked': onExceptionRevoked,
    'Runtime.executionContextCreated': onContextCreated,
    'Runtime.executionContextDestroyed': (tab, p, s) => {
      if (num(p?.executionContextId) !== null) {
        tab.contexts.delete(reqKey(s, String(p.executionContextId)));
      }
    },
    'Runtime.executionContextsCleared': (tab, _p, s) => {
      const prefix = reqKey(s, '');
      for (const key of tab.contexts.keys()) if (key.startsWith(prefix)) tab.contexts.delete(key);
    },
    'Log.entryAdded': onLogEntry,
    'Network.requestWillBeSent': onRequestWillBeSent,
    'Network.requestWillBeSentExtraInfo': onRequestExtra,
    'Network.responseReceived': onResponseReceived,
    'Network.responseReceivedExtraInfo': onResponseExtra,
    'Network.requestServedFromCache': onServedFromCache,
    'Network.loadingFinished': onLoadingFinished,
    'Network.loadingFailed': onLoadingFailed,
    'Network.webSocketCreated': onSocketCreated,
    'Network.webSocketHandshakeResponseReceived': (tab, p, s) =>
      socketRecord(tab, p, s, {
        event: 'handshake',
        detail: `${num(p?.response?.status) ?? '?'} ${str(p?.response?.statusText)}`.trim(),
      }),
    'Network.webSocketFrameSent': (tab, p, s) => onSocketFrame(tab, p, s, 'sent'),
    'Network.webSocketFrameReceived': (tab, p, s) => onSocketFrame(tab, p, s, 'received'),
    'Network.webSocketFrameError': (tab, p, s) =>
      socketRecord(tab, p, s, {
        event: 'error',
        detail: capText(str(p?.errorMessage), limits.maxMessageChars).text,
      }),
    'Network.webSocketClosed': (tab, p, s) => {
      socketRecord(tab, p, s, { event: 'closed' });
      tab.sockets.delete(reqKey(s, str(p?.requestId)));
    },
    'Target.attachedToTarget': (tab, p) => onAttachedToTarget(tab, p),
    'Target.detachedFromTarget': (tab, p) => {
      tab.targets.delete(str(p?.sessionId));
    },
  };

  type ProtocolWatcher = (method: string, params: any, sessionId: string | undefined) => void;
  const watchers = new Map<number, Set<ProtocolWatcher>>();

  /**
   * Every protocol event of a tab (its page and child targets) from now on,
   * for readers that must know whether the page changed while they read
   * it. Returns the unsubscribe. A watcher that throws is logged and skipped.
   */
  function watchProtocol(tabId: number, watcher: ProtocolWatcher): () => void {
    let set = watchers.get(tabId);
    if (!set) {
      set = new Set();
      watchers.set(tabId, set);
    }
    set.add(watcher);
    return () => {
      const current = watchers.get(tabId);
      current?.delete(watcher);
      if (current && current.size === 0) watchers.delete(tabId);
    };
  }

  function onMessage(tab: TabCapture, method: unknown, params: unknown, sessionId: unknown) {
    if (typeof method === 'string') {
      for (const w of watchers.get(tab.id) ?? []) {
        safe('watcher', () =>
          w(method, params, typeof sessionId === 'string' && sessionId ? sessionId : undefined),
        );
      }
    }
    if (tab.attach.state !== 'recording' || typeof method !== 'string') return;
    const handler = HANDLERS[method];
    if (!handler) return;
    const session = typeof sessionId === 'string' && sessionId ? sessionId : undefined;
    safe(method, () => handler(tab, params ?? {}, session));
  }

  // ---------------------------------------------------------- navigations

  function onNavigated(tab: TabCapture, url: unknown, status: unknown, sameDocument: boolean) {
    if (tab.attach.state === 'paused' || tab.attach.state === 'closed') return;
    const target = capText(str(url), limits.maxUrlChars).text;
    if (!sameDocument) {
      // The boundary in every other buffer: what came before was the old page.
      marker(tab, 'navigation', null, target, ['console', 'exceptions', 'network', 'websocket']);
    }
    const record: NavigationRecord = {
      ...base(tab),
      kind: 'navigation',
      url: target,
      sameDocument,
      status: num(status),
    };
    add(tab, 'navigations', record);
    // A navigation is a good moment to try again after an unplanned detach.
    if (tab.attach.state === 'detached') reattach(tab);
  }

  // ----------------------------------------------------------------- tabs

  function addTab(id: number, wc: CaptureWebContents): void {
    if (tabs.has(id) || wc.isDestroyed()) return;
    const tab: TabCapture = {
      id,
      wc,
      dbg: wc.debugger,
      buffers: {} as TabCapture['buffers'],
      attach: { state: 'detached', since: now(), reason: 'not attached yet' },
      reattachTimer: null,
      awaitingDetach: null,
      resumeQueued: false,
      reattachAttempt: 0,
      recordingSince: now(),
      targets: new Map(),
      requests: new Map(),
      pendingExtra: new SideStore<Correlation>(SIDE_LIMITS.pendingExtra),
      discarded: new SideStore<true>(SIDE_LIMITS.discarded),
      sockets: new SideStore<string>(SIDE_LIMITS.sockets),
      contexts: new SideStore<string>(SIDE_LIMITS.contexts),
      exceptionIds: new Map(),
      releaseTimers: new Map(),
      unwire: () => {},
    };
    for (const b of CAPTURE_BUFFERS) {
      tab.buffers[b] = new RingBuffer(limits.buffers[b], maxStringChars);
    }
    const message = (_e: unknown, method: unknown, params: unknown, sessionId: unknown) =>
      onMessage(tab, method, params, sessionId);
    const detach = (_e: unknown, reason: unknown) =>
      safe('detach', () => onDetach(tab, str(reason)));
    const didNavigate = (_e: unknown, url: unknown, code: unknown) =>
      safe('did-navigate', () => onNavigated(tab, url, code, false));
    const inPage = (_e: unknown, url: unknown, isMainFrame: unknown) => {
      if (isMainFrame !== false)
        safe('did-navigate-in-page', () => onNavigated(tab, url, null, true));
    };
    const devtoolsClosed = () => safe('devtools-closed', () => reattach(tab));
    const destroyed = () => removeTab(id);
    tab.dbg.on('message', message);
    tab.dbg.on('detach', detach);
    wc.on('did-navigate', didNavigate);
    wc.on('did-navigate-in-page', inPage);
    wc.on('devtools-closed', devtoolsClosed);
    wc.on('destroyed', destroyed);
    tab.unwire = () => {
      tab.dbg.removeListener('message', message);
      tab.dbg.removeListener('detach', detach);
      wc.removeListener('did-navigate', didNavigate);
      wc.removeListener('did-navigate-in-page', inPage);
      wc.removeListener('devtools-closed', devtoolsClosed);
      wc.removeListener('destroyed', destroyed);
    };
    tabs.set(id, tab);
    if (tryAttach(tab)) {
      setAttach(tab, { state: 'recording', since: now() });
    } else {
      scheduleReattach(tab);
      setAttach(tab, { state: 'detached', since: now(), reason: 'attach failed' });
    }
  }

  /** The tab closed: stop listening and drop its buffers. */
  function removeTab(id: number): void {
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    tab.attach = { state: 'closed', since: now() };
    for (const t of tab.releaseTimers.values()) clearTimer(t);
    tab.releaseTimers.clear();
    selfDetach(tab);
    if (tab.awaitingDetach !== null) clearTimer(tab.awaitingDetach);
    tab.awaitingDetach = null;
    tab.resumeQueued = false;
    safe('unwire', () => tab.unwire());
    for (const b of CAPTURE_BUFFERS) tab.buffers[b].clear();
    events.emit('state', { tabId: id, attach: tab.attach });
  }

  /** The person paused recording: detach, so nothing is recorded or costs the page. */
  function pause(id: number): boolean {
    const tab = tabs.get(id);
    if (!tab) return false;
    if (tab.attach.state === 'paused') {
      // Paused again before a queued resume ran: stay paused.
      const queued = tab.resumeQueued;
      tab.resumeQueued = false;
      return queued;
    }
    marker(tab, 'gap', 'paused', null);
    setAttach(tab, { state: 'paused', since: now() });
    selfDetach(tab);
    // Requests in flight lose their routing; what arrives for them later is dropped.
    for (const key of [...tab.requests.keys()]) discard(tab, key);
    tab.pendingExtra.clear();
    return true;
  }

  function resume(id: number): boolean {
    const tab = tabs.get(id);
    if (!tab || tab.attach.state !== 'paused') return false;
    if (tab.awaitingDetach !== null) tab.resumeQueued = true;
    else startResume(tab);
    return true;
  }

  function startResume(tab: TabCapture) {
    if (tab.attach.state !== 'paused') return;
    if (tryAttach(tab)) {
      marker(tab, 'resumed', null, null);
      setAttach(tab, { state: 'recording', since: now() });
    } else {
      setAttach(tab, { state: 'detached', since: now(), reason: 'attach failed' });
      tab.reattachAttempt = 0;
      scheduleReattach(tab);
    }
  }

  // ------------------------------------------------------------- reading

  function view(record: CaptureRecord, as: CaptureView): CaptureRecord {
    if (as === 'human') return record;
    return maskCaptureRecord(record, (site) => !!site && !masking.isMasked(site));
  }

  function matches(record: CaptureRecord, q: CaptureQuery): boolean {
    if (q.sinceId !== undefined && record.id <= q.sinceId) return false;
    if (record.kind === 'marker') return !q.noMarkers;
    if (q.level?.length && (record.kind !== 'console' || !q.level.includes(record.level)))
      return false;
    if (q.statusClass?.length) {
      if (record.kind !== 'network' || !q.statusClass.some((c) => matchesStatusClass(record, c))) {
        return false;
      }
    }
    if (q.resourceType?.length) {
      const wanted = q.resourceType.map((t) => t.toLowerCase());
      if (record.kind !== 'network' || !wanted.includes(record.resourceType.toLowerCase()))
        return false;
    }
    const urlOf = (): string => {
      switch (record.kind) {
        case 'network':
        case 'websocket':
        case 'navigation':
          return record.url;
        case 'console':
        case 'exception':
          return record.url ?? record.stack?.[0]?.url ?? '';
      }
    };
    if (q.url && !urlOf().toLowerCase().includes(q.url.toLowerCase())) return false;
    if (q.text) {
      const needle = q.text.toLowerCase();
      const hay =
        record.kind === 'console'
          ? record.text
          : record.kind === 'exception'
            ? record.message
            : record.kind === 'websocket'
              ? `${record.url} ${record.preview ?? ''} ${record.detail ?? ''}`
              : record.url;
      if (!hay.toLowerCase().includes(needle)) return false;
    }
    return true;
  }

  function query(
    tabId: number,
    buffer: CaptureBufferName,
    q: CaptureQuery = {},
    as: CaptureView = 'agent',
  ): CaptureQueryResult | null {
    const tab = tabs.get(tabId);
    if (!tab) return null;
    const buf = tab.buffers[buffer];
    let found = buf.entries.map((e) => e.record).filter((r) => matches(r, q));
    const limit = q.limit !== undefined && q.limit >= 0 ? Math.floor(q.limit) : undefined;
    const cut = limit !== undefined && found.length > limit;
    if (cut) found = found.slice(found.length - limit!);
    return {
      records: found.map((r) => view(r, as)),
      dropped: buf.dropped,
      lastId: buf.entries.length ? buf.entries[buf.entries.length - 1].record.id : 0,
      cut,
      attach: tab.attach,
    };
  }

  function findRequest(tab: TabCapture, idOrRequestId: number | string): NetworkRecord | null {
    for (let i = tab.buffers.network.entries.length - 1; i >= 0; i--) {
      const r = tab.buffers.network.entries[i].record;
      if (r.kind !== 'network') continue;
      if (
        typeof idOrRequestId === 'number' ? r.id === idOrRequestId : r.requestId === idOrRequestId
      ) {
        return r;
      }
    }
    return null;
  }

  /**
   * One request by record id, or by protocol request id. Targets number
   * requests on their own, so a request id can match a page and a worker
   * request; it finds the newest. Record ids are exact.
   */
  function getRequest(
    tabId: number,
    idOrRequestId: number | string,
    as: CaptureView = 'agent',
  ): NetworkRecord | null {
    const tab = tabs.get(tabId);
    const rec = tab ? findRequest(tab, idOrRequestId) : null;
    return rec ? (view(rec, as) as NetworkRecord) : null;
  }

  function isTextual(mimeType: string | null): boolean {
    if (!mimeType) return false;
    const m = mimeType.toLowerCase();
    return (
      m.startsWith('text/') ||
      /(json|javascript|ecmascript|xml|html|svg|x-www-form-urlencoded|graphql|csv|yaml)/.test(m)
    );
  }

  /** Bytes that read as text: valid UTF-8 with no NUL. */
  function looksLikeText(bytes: Bytes): boolean {
    const sample = bytes.subarray(0, 4096);
    if (sample.includes(0)) return false;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(
        sample.length < bytes.length ? trimUtf8(sample) : sample,
      );
      return true;
    } catch {
      return false;
    }
  }

  /** A slice may end inside a character; drop that partial character. */
  function trimUtf8(bytes: Bytes): Bytes {
    let lead = bytes.length - 1;
    while (lead >= 0 && bytes.length - lead <= 4 && (bytes[lead] & 0xc0) === 0x80) lead--;
    if (lead < 0 || bytes[lead] < 0xc0) return bytes;
    const need = bytes[lead] >= 0xf0 ? 4 : bytes[lead] >= 0xe0 ? 3 : 2;
    return bytes.length - lead < need ? bytes.subarray(0, lead) : bytes;
  }

  function shapeBody(
    bytes: Bytes,
    mimeType: string | null,
    textHint: boolean,
    maxBytes: number,
    includeBinary: boolean,
  ): CaptureBodyResult {
    const size = bytes.length;
    const text = textHint || isTextual(mimeType) || looksLikeText(bytes);
    if (!text) {
      const notice = `Binary body (${mimeType ?? 'unknown type'}, ${size} bytes) not shown.`;
      if (!includeBinary) return { status: 'binary', mimeType, size, notice };
      const shown = bytes.subarray(0, maxBytes);
      return {
        status: 'binary',
        mimeType,
        size,
        notice,
        base64: shown.toString('base64'),
        truncated: shown.length < size,
      };
    }
    if (size <= maxBytes)
      return { status: 'ok', body: bytes.toString('utf8'), mimeType, size, truncated: false };
    const shown = trimUtf8(bytes.subarray(0, maxBytes));
    return {
      status: 'ok',
      body: shown.toString('utf8') + truncationMarker(shown.length, size),
      mimeType,
      size,
      truncated: true,
    };
  }

  /**
   * A request's response body or post data, fetched from Chromium now. Text
   * is cut to `maxBytes` with a marker naming the full size; binary content
   * is described unless `includeBinary`. Bodies are not masked.
   */
  async function getBody(
    tabId: number,
    idOrRequestId: number | string,
    opts: { part?: 'response' | 'request'; maxBytes?: number; includeBinary?: boolean } = {},
  ): Promise<CaptureBodyResult> {
    const part = opts.part ?? 'response';
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? limits.maxBodyBytes));
    const tab = tabs.get(tabId);
    const unavailable = (
      reason: Extract<CaptureBodyResult, { status: 'unavailable' }>['reason'],
      message: string,
    ) => ({ status: 'unavailable', reason, message }) as CaptureBodyResult;
    if (!tab) return unavailable('unknown-request', 'That tab is not open.');
    const rec = findRequest(tab, idOrRequestId);
    if (!rec) {
      return unavailable(
        'unknown-request',
        'No such request in the buffer; it may have been dropped or cleared.',
      );
    }
    if (tab.attach.state !== 'recording') {
      return unavailable(
        'not-recording',
        'Recording is paused or detached on this tab, so bodies cannot be fetched.',
      );
    }
    const sessionId = rec.target.sessionId ?? undefined;
    if (part === 'request') {
      if (!rec.hasPostData) return unavailable('no-body', 'The request has no body.');
      try {
        const res = await send(
          tab,
          'Network.getRequestPostData',
          { requestId: rec.requestId },
          sessionId,
        );
        const raw = str(res?.postData);
        const bytes = res?.base64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
        const type =
          Object.entries(rec.requestHeaders).find(
            ([k]) => k.toLowerCase() === 'content-type',
          )?.[1] ?? null;
        return shapeBody(bytes, type, !res?.base64Encoded, maxBytes, !!opts.includeBinary);
      } catch (err) {
        return gone(tab, rec, err);
      }
    }
    if (rec.state === 'pending')
      return unavailable('pending', 'The response has not finished loading.');
    if (rec.state === 'failed')
      return unavailable('failed', `The request failed: ${rec.failure?.errorText ?? 'unknown'}.`);
    if (
      rec.status !== null &&
      (rec.status === 204 || rec.status === 304 || (rec.status >= 300 && rec.status < 400))
    ) {
      return unavailable('no-body', `A ${rec.status} response has no body.`);
    }
    try {
      const res = await send(
        tab,
        'Network.getResponseBody',
        { requestId: rec.requestId },
        sessionId,
      );
      const raw = str(res?.body);
      const bytes = res?.base64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
      return shapeBody(bytes, rec.mimeType, !res?.base64Encoded, maxBytes, !!opts.includeBinary);
    } catch (err) {
      return gone(tab, rec, err);
    }
  }

  function gone(tab: TabCapture, rec: NetworkRecord, err: unknown): CaptureBodyResult {
    const message = String((err as Error)?.message ?? err);
    if (/no resource|no data found|not found/i.test(message)) {
      const navigated = tab.buffers.network.entries.some(
        (e) =>
          e.record.kind === 'marker' && e.record.marker === 'navigation' && e.record.id > rec.id,
      );
      return navigated
        ? {
            status: 'unavailable',
            reason: 'navigated',
            message:
              'The page navigated since this request, and the browser no longer holds its body.',
          }
        : {
            status: 'unavailable',
            reason: 'evicted',
            message:
              'The browser no longer holds this body (its body buffer is full or it was never kept).',
          };
    }
    return { status: 'unavailable', reason: 'error', message };
  }

  /** Empty one buffer, or all of a tab's. Ids keep increasing. */
  function clear(tabId: number, buffer?: CaptureBufferName): boolean {
    const tab = tabs.get(tabId);
    if (!tab) return false;
    for (const b of buffer ? [buffer] : CAPTURE_BUFFERS) tab.buffers[b].clear();
    if (!buffer || buffer === 'network') {
      tab.requests.clear();
      tab.pendingExtra.clear();
    }
    events.emit('cleared', { tabId, buffer: buffer ?? null });
    return true;
  }

  /** The newest id handed out in any buffer of any tab: a cursor for "everything since now". */
  function latestId(): number {
    return nextId - 1;
  }

  function attachState(tabId: number): CaptureAttachState | null {
    return tabs.get(tabId)?.attach ?? null;
  }

  /**
   * Send a protocol command to a tab's page on the recorder's own client, for
   * tools that read the page (DOM, CSS, storage, screenshots). Rejects unless
   * the tab is recording: a paused or detached tab has no client to use, and
   * attaching a second one would race the recorder.
   */
  function command(
    tabId: number,
    method: string,
    params?: object,
    sessionId?: string,
  ): Promise<any> {
    const tab = tabs.get(tabId);
    if (!tab) return Promise.reject(new Error('That tab is not recorded.'));
    if (tab.attach.state !== 'recording') {
      return Promise.reject(new Error(`The tab's DevTools connection is ${tab.attach.state}.`));
    }
    return send(tab, method, params, sessionId);
  }

  /** Protocol sessions of a tab's child targets (iframes, workers) attached now. */
  function childTargets(tabId: number): CaptureTarget[] {
    const tab = tabs.get(tabId);
    return tab ? [...tab.targets.values()].map((t) => ({ ...t })) : [];
  }

  type RecordEvent = { tabId: number; buffer: CaptureBufferName; record: CaptureRecord };

  /**
   * New records as they arrive, in the given view. Network records are
   * reported when the request starts; read them again for the response.
   */
  function subscribe(
    listener: (event: RecordEvent) => void,
    as: CaptureView = 'agent',
  ): () => void {
    const wrapped = (e: RecordEvent) =>
      safe('subscriber', () => listener({ ...e, record: view(e.record, as) }));
    events.on('record', wrapped);
    return () => events.removeListener('record', wrapped);
  }

  /**
   * Something in a tab's buffers changed: a new record, a request that got
   * its response or failed, a buffer cleared. Synchronous and frequent; a
   * listener that does real work should batch.
   */
  function onChanged(listener: (event: { tabId: number }) => void): () => void {
    const wrapped = (e: { tabId: number }) =>
      safe('change listener', () => listener({ tabId: e.tabId }));
    for (const name of ['record', 'updated', 'cleared']) events.on(name, wrapped);
    return () => {
      for (const name of ['record', 'updated', 'cleared']) events.removeListener(name, wrapped);
    };
  }

  function onState(
    listener: (event: { tabId: number; attach: CaptureAttachState }) => void,
  ): () => void {
    events.on('state', listener);
    return () => events.removeListener('state', listener);
  }

  /**
   * Whether the agent sees credentials of `site` (an origin, see
   * `captureSiteOf`) masked. There is no setter here on purpose: only the
   * person changes it, from the browser toolbar.
   */
  function isMasked(site: string): boolean {
    return !site || masking.isMasked(site);
  }

  /**
   * Per tab and buffer: entries, bytes and drops; per tab the side storage;
   * and the total of everything retained. For debugging and limits.
   */
  function stats() {
    const perTab: Record<
      number,
      Record<CaptureBufferName, { entries: number; bytes: number; dropped: number }>
    > = {};
    for (const tab of tabs.values()) {
      perTab[tab.id] = {} as Record<
        CaptureBufferName,
        { entries: number; bytes: number; dropped: number }
      >;
      for (const b of CAPTURE_BUFFERS) {
        const buf = tab.buffers[b];
        perTab[tab.id][b] = { entries: buf.entries.length, bytes: buf.bytes, dropped: buf.dropped };
      }
    }
    const side: Record<number, number> = {};
    const indexed: Record<number, { requests: number; exceptionIds: number }> = {};
    for (const tab of tabs.values()) {
      side[tab.id] = sideBytes(tab);
      indexed[tab.id] = { requests: tab.requests.size, exceptionIds: tab.exceptionIds.size };
    }
    return { perTab, sideBytes: side, indexed, totalBytes: totalBytes() };
  }

  function dispose() {
    for (const id of [...tabs.keys()]) removeTab(id);
    events.removeAllListeners();
  }

  return {
    addTab,
    removeTab,
    pause,
    resume,
    query,
    getRequest,
    getBody,
    clear,
    latestId,
    attachState,
    command,
    childTargets,
    watchProtocol,
    subscribe,
    onChanged,
    onState,
    isMasked,
    stats,
    dispose,
  };
}

export type CaptureRecorder = ReturnType<typeof createCaptureRecorder>;
