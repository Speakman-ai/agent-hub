/**
 * Runs the agent's `devtools` read ops on a browser recorded by
 * devtoolsRecorder.ts: the debug browser of a session's Code mode window
 * (requests come from the bundled local server over the fork IPC channel, see
 * server/desktop-runner/local-host.ts), and the Hub's cloud browser and
 * preview drive browser (server/browser-devtools.ts). Op names, arguments and
 * result shapes are in devtoolsTool.ts.
 *
 * Console, errors and network come from the recorder's buffers, read in the agent view so credentials are
 * masked per site. DOM, CSS, accessibility, storage and screenshots are
 * protocol commands sent on the recorder's own client (`capture.command`),
 * never a second one. Domains a read needs (DOM, CSS, DOMStorage) are enabled
 * for that read and disabled after it, one read per tab at a time.
 *
 * A session reaches only its own window: `resolve` looks the window up by
 * the session id and the Hub the request names.
 */
import {
  DEVTOOLS_AX_DEFAULT_NODES,
  DEVTOOLS_BODY_DEFAULT_BYTES,
  DEVTOOLS_DEFAULT_STYLES,
  DEVTOOLS_DOM_DEFAULT_CHARS,
  DEVTOOLS_FULL_PAGE_MAX_HEIGHT,
  DEVTOOLS_SCREENSHOT_TEXT_CHARS,
  DEVTOOLS_STORAGE_MAX_ITEMS,
  isDevtoolsPerfOp,
  parseDevtoolsAction,
  readsChildFrames,
  tabSiteOrigin,
  renderAxTree,
  selectDevtoolsRecords,
  storageItemForAgent,
  type AxNodeLike,
  type DevtoolsAction,
  type DevtoolsBoxModel,
  type DevtoolsCookie,
  type DevtoolsDomData,
  type DevtoolsErrorCode,
  type DevtoolsOkData,
  type DevtoolsPerfData,
  type DevtoolsRunConditions,
  type DevtoolsRequest,
  type DevtoolsResult,
  type DevtoolsStorageData,
  type DevtoolsTabInfo,
  type StorageKind,
} from './devtoolsTool.js';
import { MASK, captureSiteOf, type CaptureBodyResult } from './devtoolsCapture.js';
import type { CaptureRecorder } from './devtoolsRecorder.js';
import { isDomainHeld } from './devtoolsControl.js';

/** The recorder as a measuring op uses it: it follows the tab's attach state. */
export type PerfCapture = Pick<
  CaptureRecorder,
  'command' | 'watchProtocol' | 'onState' | 'attachState' | 'query' | 'childTargets'
> &
  Partial<Pick<CaptureRecorder, 'subscribe'>>;

type PerfAction = Extract<DevtoolsAction, { op: 'trace' | 'coverage' | 'heap' }>;

/**
 * The runner of the measuring ops (trace, heap, coverage) as the inspector
 * calls it; the Electron debug browser's is electron/debug-browser-perf.ts.
 * Its errors carry a `code` (a DevtoolsErrorCode).
 */
export interface InspectorPerfRunner {
  run(req: {
    owner: string;
    action: PerfAction;
    tabId: number;
    tabUrl: string;
    capture: PerfCapture;
    queue: <T>(fn: () => Promise<T>) => Promise<T>;
    /**
     * What the control ops have set on a tab (throttling, emulation,
     * interception): read once, when the recording stops.
     */
    conditions?: (tabId: number) => DevtoolsRunConditions;
  }): Promise<{ data: DevtoolsPerfData; tabId: number; capture: PerfCapture }>;
  /** Whether a run holds `domain` on the tab, so a page read must leave it enabled. */
  holds(capture: object, tabId: number, domain: string, sessionId?: string): boolean;
  endTurn(owner: string): Promise<void>;
  discard(data: DevtoolsPerfData): Promise<void>;
  cancel(owner: string, kind: 'trace' | 'coverage'): Promise<DevtoolsPerfData>;
}

/** An error that names its DevtoolsErrorCode (the perf runner's). */
function codedError(err: unknown): { code: DevtoolsErrorCode; message: string } | null {
  if (!(err instanceof Error)) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string'
    ? { code: code as DevtoolsErrorCode, message: err.message }
    : null;
}

/** What the inspector reads of a browser tab. */
export interface InspectorTabState {
  id: number;
  title: string;
  url: string;
  loading: boolean;
  /** The tab whose page opened this one. */
  openerId?: number | null;
}

export const NO_BROWSER_MESSAGE =
  'This session has no Code mode window on this computer, so there is no debug browser to inspect. Ask the human to open the session in Code mode and open the Browser view (View > Toggle Browser), then load the page there.';
export const NO_TAB_MESSAGE =
  'The Browser view has no open tab. Ask the human to open the page in the Browser view, or open it there yourself when that becomes possible.';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AX_TEXT_MAX_CHARS = 60_000;
const MAX_RULES = 20;
const RULE_CSS_CHARS = 400;
const MAX_ALL_STYLES = 400;
const FRAME_TREE_TIMEOUT_MS = 1000;
/** A release (watcher removal, domain disable) at the end of a read waits at most this long. */
const RELEASE_TIMEOUT_MS = 1000;
/** Frames whose accessibility tree a whole-page read fetches. */
const MAX_AX_FRAMES = 50;

function capAx(text: string): string {
  return text.length > AX_TEXT_MAX_CHARS ? `${text.slice(0, AX_TEXT_MAX_CHARS)}\n…` : text;
}
/** Frames listed per page; a page with more reports its frames as unknown. */
const MAX_FRAMES = 500;

export interface InspectorBrowser {
  listTabs(): InspectorTabState[];
  state(): { activeId: number | null };
}

export type InspectorCapture = Pick<
  CaptureRecorder,
  | 'query'
  | 'getRequest'
  | 'getBody'
  | 'attachState'
  | 'command'
  | 'isMasked'
  | 'watchProtocol'
  | 'childTargets'
> &
  // Measuring ops follow the tab's attach state to stop a run when it detaches.
  Partial<Pick<CaptureRecorder, 'onState' | 'subscribe'>>;

/** Events that mean the main document changed. */
const MAIN_PAGE_EVENTS = new Set(['Page.navigatedWithinDocument', 'Page.documentOpened']);

/**
 * Events that mean any frame of the page was added, removed, navigated or
 * rewritten, so what a screenshot painted may not be what was checked.
 * Out-of-process iframes show up as child targets; in-process frames as
 * Page events on the session that owns them.
 */
const FRAME_EVENTS = new Set([
  'Page.frameAttached',
  'Page.frameDetached',
  'Page.frameNavigated',
  'Page.frameStartedNavigating',
  'Page.frameRequestedNavigation',
  'Page.navigatedWithinDocument',
  'Page.documentOpened',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
  'Target.targetInfoChanged',
]);

/** Whether a protocol event during a read means the page it read changed. */
export function pageChanged(
  method: string,
  params: any,
  sessionId: string | undefined,
  frames: boolean,
): boolean {
  if (frames) return FRAME_EVENTS.has(method);
  if (sessionId) return false;
  if (method === 'Page.frameNavigated') return !params?.frame?.parentId;
  return MAIN_PAGE_EVENTS.has(method);
}

export interface InspectorDeps {
  /** The session's own window on the named Hub (null: this app's local server). */
  resolve(
    sessionId: string,
    hubUrl: string | null,
  ): {
    browser: InspectorBrowser;
    capture: InspectorCapture | null;
    /** The window's control ops, whose per-tab overrides shape a measurement. */
    control?: { conditionsFor(tabId: number): DevtoolsRunConditions } | null;
  } | null;
  /** Per-op deadline. */
  timeoutMs?: number;
  /** Trace, heap and coverage ops; absent, they answer `failed`. */
  perf?: InspectorPerfRunner;
}

class OpError extends Error {
  constructor(
    readonly code: DevtoolsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

function quadRect(q: unknown): [number, number, number, number] {
  const n = Array.isArray(q) ? q.map(Number) : [];
  if (n.length < 8) return [0, 0, 0, 0];
  const xs = [n[0], n[2], n[4], n[6]];
  const ys = [n[1], n[3], n[5], n[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const r = (v: number) => Math.round(v * 10) / 10;
  return [r(x), r(y), r(Math.max(...xs) - x), r(Math.max(...ys) - y)];
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new OpError('timeout', `${what} did not finish within ${ms} ms.`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** A queued page read: `current()` turns false once a later read took over the tab. */
interface ReadTurn {
  current(): boolean;
  /**
   * Release something the read holds (a protocol watcher, a domain it
   * enabled) when the read ends, however it ends: done, failed, or retired
   * after timing out with a command still pending. The read's own code
   * never reaches a finally block in that last case. Throws once the read
   * has ended, so a retired read's leftover code stops at its next step and
   * never acquires (or releases) anything again.
   */
  onEnd(release: () => unknown): void;
}

function retiredError(): OpError {
  return new OpError('timeout', 'The read was retired after timing out.');
}

export function createDebugBrowserInspector(deps: InspectorDeps) {
  const timeoutMs = deps.timeoutMs ?? 20_000;
  // One protocol read per tab at a time, since reads enable and disable
  // domains. Tab ids restart at 1 in every window, so queues are per
  // recorder (one per window) and then per tab.
  const queues = new WeakMap<
    InspectorCapture,
    Map<number, { tail: Promise<unknown>; turn: symbol | null }>
  >();

  /**
   * Run `fn` when the tab's earlier reads are done. Each read gets the time
   * left until `deadline`; when it runs out the read is retired (its next
   * protocol command throws and it never disables domains a later read
   * enabled) and the queue moves on, so a hung read never blocks the tab.
   */
  function serial<T>(
    capture: InspectorCapture,
    tabId: number,
    deadline: number,
    what: string,
    fn: (turn: ReadTurn) => Promise<T>,
  ): Promise<T> {
    let byTab = queues.get(capture);
    if (!byTab) {
      byTab = new Map();
      queues.set(capture, byTab);
    }
    const queue = byTab.get(tabId) ?? { tail: Promise.resolve(), turn: null };
    let started = false;
    let gaveUp = false;
    const start = () => {
      if (gaveUp) return Promise.reject(new OpError('timeout', `${what} gave up waiting.`));
      started = true;
      const left = deadline - Date.now();
      if (left <= 0) {
        return Promise.reject(
          new OpError('timeout', `${what} waited for an earlier read and ran out of time.`),
        );
      }
      const token = Symbol(what);
      queue.turn = token;
      const releases: Array<() => unknown> = [];
      let ended = false;
      const turn: ReadTurn = {
        current: () => queue.turn === token && !ended,
        onEnd: (release) => {
          // A retired read takes nothing new: whatever it would release
          // could belong to the read now running.
          if (ended) throw retiredError();
          releases.push(release);
        },
      };
      // Runs before the queue moves on, so the next read finds the tab as
      // this one found it. Each release is bounded: a hung disable must not
      // hold the queue either.
      const end = async () => {
        ended = true;
        if (queue.turn === token) queue.turn = null;
        for (const release of releases.reverse()) {
          await withTimeout(Promise.resolve().then(release), RELEASE_TIMEOUT_MS, 'release').catch(
            () => {},
          );
        }
      };
      return withTimeout(fn(turn), left, what).finally(end);
    };
    const next = queue.tail.then(start, start);
    const tail = next.catch(() => {});
    queue.tail = tail;
    byTab.set(tabId, queue);
    void tail.then(() => {
      if (byTab!.get(tabId)?.tail === tail) byTab!.delete(tabId);
    });
    // The wait is bounded too: a measuring step owns the queue until it is
    // done (serialOwned), however long that is. Only the wait: a read that
    // started is bounded by its own deadline above, and its releases finish
    // before it answers. A read that gave up waiting never runs later.
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (started) return;
          gaveUp = true;
          reject(new OpError('timeout', `${what} waited for an earlier step and ran out of time.`));
        },
        Math.max(0, deadline - Date.now()),
      );
      next.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  /**
   * Run a measuring op's protocol step (domain enables and disables, coverage
   * start and stop) in the tab's queue, owning the queue until the step has
   * really finished. Unlike `serial`, nothing here is retired on a deadline:
   * these steps do not check a read turn before each command, so letting the
   * next read start while one is still running would interleave their
   * enables and disables. A read queued behind it waits, and times out
   * waiting if it must, rather than running alongside it. A step on a
   * client that goes away fails at its next command, so the wait ends.
   */
  function serialOwned<T>(
    capture: InspectorCapture,
    tabId: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    let byTab = queues.get(capture);
    if (!byTab) {
      byTab = new Map();
      queues.set(capture, byTab);
    }
    const queue = byTab.get(tabId) ?? { tail: Promise.resolve(), turn: null };
    const start = async () => {
      const token = Symbol('devtools perf step');
      queue.turn = token;
      try {
        return await fn();
      } finally {
        if (queue.turn === token) queue.turn = null;
      }
    };
    const next = queue.tail.then(start, start);
    const tail = next.catch(() => {});
    queue.tail = tail;
    byTab.set(tabId, queue);
    void tail.then(() => {
      if (byTab!.get(tabId)?.tail === tail) byTab!.delete(tabId);
    });
    return next;
  }

  function tabInfo(
    t: InspectorTabState,
    activeId: number | null,
    capture: InspectorCapture | null,
  ): DevtoolsTabInfo {
    return {
      id: t.id,
      url: t.url,
      title: t.title,
      active: t.id === activeId,
      loading: t.loading,
      capture: capture?.attachState(t.id) ?? null,
      ...(typeof t.openerId === 'number' ? { openerId: t.openerId } : {}),
    };
  }

  async function run(req: DevtoolsRequest): Promise<DevtoolsResult> {
    const rawOp = (req?.action as { op?: unknown } | undefined)?.op;
    const opName = typeof rawOp === 'string' ? rawOp : '';
    const fail = (code: DevtoolsErrorCode, error: string, tab?: DevtoolsTabInfo | null) =>
      ({ ok: false, op: opName, code, error, ...(tab !== undefined ? { tab } : {}) }) as const;
    if (!SESSION_ID_RE.test(req?.sessionId ?? ''))
      return fail('bad_request', 'Invalid session id.');
    const hubUrl = typeof req.hubUrl === 'string' ? req.hubUrl : null;
    // Runs and kept results belong to the session on its Hub.
    const owner = `${hubUrl ?? 'local'}|${req.sessionId}`;
    if (opName === 'end_turn') {
      await deps.perf?.endTurn(owner);
      return { ok: true, tab: null, data: { op: 'tabs', tabs: [] } };
    }
    // Cancelling touches no page, so it works with no tab or window open.
    const rawMode = (req.action as { mode?: unknown } | undefined)?.mode;
    if ((opName === 'trace' || opName === 'coverage') && rawMode === 'cancel') {
      if (!deps.perf)
        return fail('failed', 'Performance ops are not available in this app version.');
      return { ok: true, tab: null, data: await deps.perf.cancel(owner, opName) };
    }
    const found = deps.resolve(req.sessionId, hubUrl);
    if (!found) return fail('no_window', NO_BROWSER_MESSAGE);
    const { browser, capture } = found;
    const state = browser.state();
    const listed = browser.listTabs();
    // Taken with the tab snapshot, before any await, so a navigation while
    // origins are read below still counts as a change.
    const navigationMark = (tabId: number) =>
      capture?.query(tabId, 'navigations', {}, 'human')?.lastId ?? 0;
    const marks = new Map(listed.map((t) => [t.id, navigationMark(t.id)]));
    const tabs = await Promise.all(
      listed.map(async (t) => ({
        ...tabInfo(t, state.activeId, capture),
        ...(opName === 'probe' ? { documentOrigin: null } : await frameOrigins(capture, t.id)),
      })),
    );
    if (opName === 'probe' || opName === 'tabs') {
      return { ok: true, tab: tabs.find((t) => t.active) ?? null, data: { op: 'tabs', tabs } };
    }
    // Never trust the shape: parse again, as the server did.
    const parsed = parseDevtoolsAction((req.action ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return fail('bad_request', parsed.detail);
    const action = parsed.action;
    if (!tabs.length) return fail('no_tab', NO_TAB_MESSAGE, null);
    const wanted = action.tab ?? state.activeId;
    const tab = tabs.find((t) => t.id === wanted);
    if (!tab) {
      return fail(
        'no_tab',
        action.tab !== undefined
          ? `No tab ${action.tab}. Open tabs: ${tabs.map((t) => `${t.id} (${t.url || 'blank'})`).join(', ')}.`
          : NO_TAB_MESSAGE,
        null,
      );
    }
    if (req.expectOrigin !== undefined && tabSiteOrigin(tab) !== req.expectOrigin) {
      return fail(
        'tab_changed',
        `The tab moved to another site (${tabSiteOrigin(tab) ?? (tab.url || 'blank')}) before the read ran. Run the op again.`,
        tab,
      );
    }
    if (!capture) {
      return fail('not_attached', 'Nothing records this browser, so it cannot be inspected.', tab);
    }
    if (isDevtoolsPerfOp(action.op)) {
      return runPerf(
        action as PerfAction,
        owner,
        tab,
        browser,
        capture,
        req,
        found.control ?? null,
      );
    }
    // The page the read was authorized for: its origin, and the last
    // navigation the recorder saw. A read that starts or ends on another
    // page is discarded, so content of a site the server never checked
    // cannot come back labelled with the old tab.
    // The origin is the document's own (Chromium's security origin), not
    // the URL's: an about:blank page written by its opener has the opener's.
    const authorizedOrigin = req.expectOrigin !== undefined ? req.expectOrigin : tabSiteOrigin(tab);
    const startMark = marks.get(tab.id) ?? 0;
    /** Checks the tab is still the authorized page; returns the frames it has now. */
    const samePage = async (): Promise<string[] | null> => {
      const live = browser.listTabs().find((t) => t.id === tab.id);
      if (!live) throw new OpError('no_tab', 'The tab closed while it was being read.');
      const now = await frameOrigins(capture, tab.id);
      const origin = tabSiteOrigin({ url: live.url, documentOrigin: now.documentOrigin });
      if (origin !== authorizedOrigin || navigationMark(tab.id) !== startMark) {
        throw new OpError(
          'tab_changed',
          'The tab navigated while it was being read, so the result was discarded. Run the op again.',
        );
      }
      return now.frameOrigins;
    };
    try {
      const deadline = Date.now() + timeoutMs;
      const what = `devtools ${action.op}`;
      const result = await runOp(
        action,
        tab,
        capture,
        deadline,
        what,
        samePage,
        req.expectRequestUrl,
      );
      // Still the same page. Its frames now are not evidence: a page read
      // reports the frames it saw while it was watched, and a frame that
      // left during cleanup was still there when the content was read.
      await samePage();
      return {
        ok: true,
        tab: {
          ...tab,
          frameOrigins: result.frames !== undefined ? result.frames : (tab.frameOrigins ?? null),
          // The capture state can change while the op runs (a pause, a detach).
          capture: capture.attachState(tab.id),
        },
        data: result.data,
      };
    } catch (err) {
      if (err instanceof OpError) {
        const hint =
          err.code === 'timeout' && action.op === 'screenshot'
            ? ' A tab that is not on screen may not paint: ask the human to show it in the Browser view.'
            : '';
        return fail(err.code, err.message + hint, tab);
      }
      const message = (err as Error)?.message || String(err);
      if (/DevTools connection is (paused|detached|closed)/.test(message)) {
        return fail('not_attached', notAttachedMessage(tab), tab);
      }
      return fail('failed', message, tab);
    }
  }

  /**
   * A trace, heap snapshot or coverage run. Runs around a reload or a
   * navigation leave the tab on a new page by design, so the answer carries
   * the tab as it is now and the server judges that page again. A heap
   * snapshot reads the page the server authorized: it is discarded when the
   * tab moved on.
   */
  async function runPerf(
    action: PerfAction,
    owner: string,
    tab: DevtoolsTabInfo,
    browser: InspectorBrowser,
    capture: InspectorCapture,
    req: DevtoolsRequest,
    control: { conditionsFor(tabId: number): DevtoolsRunConditions } | null,
  ): Promise<DevtoolsResult> {
    const fail = (code: DevtoolsErrorCode, error: string, t: DevtoolsTabInfo | null = tab) =>
      ({ ok: false, op: action.op, code, error, tab: t }) as const;
    if (!deps.perf || !capture.onState) {
      return fail('failed', 'Performance ops are not available in this app version.');
    }
    const startMark = capture.query(tab.id, 'navigations', {}, 'human')?.lastId ?? 0;
    const authorized = req.expectOrigin !== undefined ? req.expectOrigin : tabSiteOrigin(tab);
    // A heap snapshot holds every document in the renderer: the page is
    // watched for its whole duration, and any frame change discards it.
    const frameChanges: string[] = [];
    const attachedSince = capture.attachState(tab.id)?.since;
    const unwatchFrames =
      action.op === 'heap'
        ? capture.watchProtocol(tab.id, (method, params, sessionId) => {
            if (pageChanged(method, params, sessionId, true)) frameChanges.push(method);
          })
        : () => {};
    let outcome;
    try {
      outcome = await deps.perf.run({
        owner,
        action,
        tabId: tab.id,
        tabUrl: tab.url,
        // Same object: domain holds are keyed by the recorder.
        capture: capture as PerfCapture,
        queue: (fn) => serialOwned(capture, tab.id, fn),
        ...(control ? { conditions: (tabId: number) => control.conditionsFor(tabId) } : {}),
      });
    } catch (err) {
      const coded = err instanceof OpError ? err : codedError(err);
      if (coded) return fail(coded.code, coded.message);
      const message = (err as Error)?.message || String(err);
      if (/DevTools connection is (paused|detached|closed)/.test(message)) {
        return fail('not_attached', notAttachedMessage(tab));
      }
      return fail('failed', message);
    } finally {
      unwatchFrames();
    }
    const { data } = outcome;
    // The tab the data was recorded on, which a stop may not name: the
    // server judges that tab's page and frames. When it is gone (or in
    // another window) nothing about it is known, and a policy refuses it.
    const sameRecorder = outcome.capture === (capture as PerfCapture);
    const recordedId = outcome.tabId;
    const live = sameRecorder ? browser.listTabs().find((t) => t.id === recordedId) : undefined;
    let now: DevtoolsTabInfo;
    if (live) {
      now = {
        ...tabInfo(live, browser.state().activeId, capture),
        ...(await frameOrigins(capture, recordedId)),
      };
    } else {
      now = {
        id: recordedId,
        url: '',
        title: '',
        active: false,
        loading: false,
        capture: null,
        documentOrigin: null,
        frameOrigins: null,
      };
    }
    if (action.op === 'heap') {
      const moved =
        frameChanges.length > 0 ||
        capture.attachState(tab.id)?.since !== attachedSince ||
        !live ||
        tabSiteOrigin(now) !== authorized ||
        (capture.query(tab.id, 'navigations', {}, 'human')?.lastId ?? 0) !== startMark;
      if (moved) {
        await deps.perf.discard(data);
        return fail(
          'tab_changed',
          'The page or one of its frames changed while the heap snapshot was taken, so it was discarded. Run the op again.',
          now,
        );
      }
    }
    return { ok: true, tab: now, data };
  }

  /**
   * The security origins Chromium reports for the main frame and for every
   * child frame (iframes paint into screenshots). Null when unreadable.
   */
  async function frameOrigins(
    capture: InspectorCapture | null,
    tabId: number,
  ): Promise<{ documentOrigin: string | null; frameOrigins: string[] | null }> {
    const none = { documentOrigin: null, frameOrigins: null };
    if (!capture || capture.attachState(tabId)?.state !== 'recording') return none;
    const tree = (sessionId?: string) =>
      withTimeout(
        capture.command(tabId, 'Page.getFrameTree', {}, sessionId),
        FRAME_TREE_TIMEOUT_MS,
        'Page.getFrameTree',
      );
    let mainTree: any;
    try {
      mainTree = (await tree())?.frameTree;
    } catch {
      return none;
    }
    const main: unknown = mainTree?.frame?.securityOrigin;
    if (typeof main !== 'string') return none;
    // Everything a screenshot can paint: the main tree's frames, plus every
    // out-of-process iframe (a child target the main tree does not list)
    // with its own tree. Any part that cannot be read, or more frames than
    // MAX_FRAMES, makes the whole list unknown, so policy fails closed.
    const frames: string[] = [];
    const add = (origin: unknown) => {
      frames.push(typeof origin === 'string' ? origin : 'null');
      return frames.length <= MAX_FRAMES;
    };
    const descendants = (root: any): boolean => {
      const queue: any[] = [root];
      while (queue.length) {
        const node = queue.shift();
        for (const child of Array.isArray(node?.childFrames) ? node.childFrames : []) {
          if (!add(child?.frame?.securityOrigin)) return false;
          queue.push(child);
        }
      }
      return true;
    };
    try {
      if (!descendants(mainTree)) return { documentOrigin: main, frameOrigins: null };
      for (const target of capture.childTargets(tabId)) {
        if (target.type !== 'iframe') continue;
        if (!target.sessionId) return { documentOrigin: main, frameOrigins: null };
        const root = (await tree(target.sessionId))?.frameTree;
        if (!root?.frame) return { documentOrigin: main, frameOrigins: null };
        if (!add(root.frame.securityOrigin) || !descendants(root)) {
          return { documentOrigin: main, frameOrigins: null };
        }
      }
    } catch {
      return { documentOrigin: main, frameOrigins: null };
    }
    return { documentOrigin: main, frameOrigins: frames };
  }

  function notAttachedMessage(tab: DevtoolsTabInfo): string {
    const s = tab.capture?.state;
    if (s === 'paused') {
      return 'Recording is paused for this tab (the Rec / Paused toggle in the Browser view), so the page cannot be read. Ask the human to turn recording back on.';
    }
    return "The tab's DevTools connection is not attached right now; it reattaches on its own. Try again in a moment.";
  }

  function runOp(
    action: DevtoolsAction,
    tab: DevtoolsTabInfo,
    capture: InspectorCapture,
    deadline: number,
    what: string,
    samePage: () => Promise<string[] | null>,
    expectRequestUrl?: string,
  ): Promise<{ data: DevtoolsOkData; frames?: string[] | null }> {
    switch (action.op) {
      case 'console':
      case 'errors':
      case 'network':
        return Promise.resolve({ data: list(action, tab, capture) });
      case 'network_detail':
        return withTimeout(
          detail(action, tab, capture, expectRequestUrl),
          deadline - Date.now(),
          what,
        ).then((data) => ({ data }));
      default:
        return serial(capture, tab.id, deadline, what, async (turn) => {
          // The page may have moved on while this read waited in the queue.
          return pageRead(action, tab, capture, turn, samePage);
        });
    }
  }

  function list(
    action: Extract<DevtoolsAction, { op: 'console' | 'errors' | 'network' }>,
    tab: DevtoolsTabInfo,
    capture: InspectorCapture,
  ): DevtoolsOkData {
    const buffer =
      action.op === 'console' ? 'console' : action.op === 'errors' ? 'exceptions' : 'network';
    const q = capture.query(tab.id, buffer, {}, 'agent');
    if (!q) throw new OpError('not_attached', 'This tab is not recorded.');
    const sel = selectDevtoolsRecords(q.records, action);
    return {
      op: action.op,
      records: sel.records,
      total: sel.total,
      dropped: q.dropped,
      lastId: q.lastId,
    } as DevtoolsOkData;
  }

  async function detail(
    action: Extract<DevtoolsAction, { op: 'network_detail' }>,
    tab: DevtoolsTabInfo,
    capture: InspectorCapture,
    expectRequestUrl?: string,
  ): Promise<DevtoolsOkData> {
    const record = capture.getRequest(tab.id, action.id, 'agent');
    if (!record) {
      throw new OpError(
        'unknown_request',
        `No request ${JSON.stringify(action.id)} in this tab's buffer (it may have been dropped). List requests with {"op":"network"}.`,
      );
    }
    // The server approved the body of one request at one URL; a redirect or
    // another request under this id is not what it approved.
    const sameRequest = () => {
      if (expectRequestUrl === undefined) return;
      const now = capture.getRequest(tab.id, action.id, 'agent');
      if (!now || now.url !== expectRequestUrl) {
        throw new OpError(
          'tab_changed',
          'The request changed (a redirect or a new page) after it was approved. Run the op again.',
        );
      }
    };
    sameRequest();
    let body: CaptureBodyResult | null = null;
    const part = action.body === 'none' ? null : action.body;
    if (part === 'request' && !record.hasPostData) {
      body = { status: 'unavailable', reason: 'no-body', message: 'The request has no body.' };
    } else if (part) {
      body = await capture.getBody(tab.id, action.id, {
        part,
        maxBytes: action.maxBytes ?? DEVTOOLS_BODY_DEFAULT_BYTES,
      });
      sameRequest();
    }
    return { op: 'network_detail', record, body, bodyPart: part };
  }

  async function pageRead(
    action: DevtoolsAction,
    tab: DevtoolsTabInfo,
    capture: InspectorCapture,
    turn: ReadTurn,
    samePage: () => Promise<string[] | null>,
  ): Promise<{ data: DevtoolsOkData; frames: string[] | null }> {
    // A retired read stops at its next command instead of racing the next one.
    const cmd = (method: string, params?: object, sessionId?: string) =>
      turn.current()
        ? capture.command(tab.id, method, params, sessionId)
        : Promise.reject(retiredError());
    // Turned off again when the turn ends, on the recorder's client directly:
    // `cmd` refuses once the turn is over.
    // Registered before it is sent, so a read retired while the enable is
    // pending still turns it off; refused once retired (onEnd throws).
    // A domain a measuring op holds (a trace waiting for a load, coverage)
    // stays enabled: disabling it would cut that run short.
    const enable = async (domain: string, sessionId?: string) => {
      // A domain something else keeps on stays on: Page for the agent's
      // control ops (dialogs), and any domain a measuring run holds.
      if (
        !(!sessionId && isDomainHeld(capture, tab.id, domain)) &&
        !deps.perf?.holds(capture, tab.id, domain, sessionId)
      ) {
        turn.onEnd(() => capture.command(tab.id, `${domain}.disable`, {}, sessionId));
      }
      await cmd(`${domain}.enable`, {}, sessionId);
    };
    // The page is watched for the whole read, not checked at its two ends:
    // a frame that appears and goes again in between still counts. A
    // read that takes in child frames (readsChildFrames) is discarded on any
    // frame change; other reads only care about the main document.
    const frames = readsChildFrames(action.op);
    const changes: string[] = [];
    const attachedSince = capture.attachState(tab.id)?.since;
    if (!turn.current()) throw retiredError();
    turn.onEnd(
      capture.watchProtocol(tab.id, (method, params, sessionId) => {
        if (pageChanged(method, params, sessionId, frames)) changes.push(method);
      }),
    );
    const query = async (selector: string): Promise<number[]> => {
      const doc = await cmd('DOM.getDocument', { depth: 0 });
      try {
        const res = await cmd('DOM.querySelectorAll', { nodeId: doc?.root?.nodeId, selector });
        return Array.isArray(res?.nodeIds) ? res.nodeIds : [];
      } catch (err) {
        throw new OpError(
          'bad_request',
          `Selector ${JSON.stringify(selector)} is not valid CSS: ${(err as Error)?.message ?? err}`,
        );
      }
    };
    const first = async (
      selector: string,
      index = 0,
    ): Promise<{ nodeId: number; matches: number }> => {
      const ids = await query(selector);
      if (!ids.length)
        throw new OpError('no_match', `No element matches ${JSON.stringify(selector)}.`);
      if (index >= ids.length) {
        throw new OpError(
          'no_match',
          `${JSON.stringify(selector)} matches ${ids.length} element(s); index ${index} is out of range (0 to ${ids.length - 1}).`,
        );
      }
      return { nodeId: ids[index], matches: ids.length };
    };
    // The watcher and the domains are released by the turn (turn.onEnd).
    await enable('Page');
    if (frames) {
      // In-process frames under an out-of-process iframe report on its session.
      for (const t of capture.childTargets(tab.id)) {
        if (t.type === 'iframe' && t.sessionId) await enable('Page', t.sessionId);
      }
    }
    // Both inventories are taken inside the watched interval, so with no
    // change event in between they describe every frame the read saw. They
    // are what the server judges; anything read later is not.
    const before = await samePage();
    const data = await readPage();
    const after = await samePage();
    // A detach (DevTools, a crash) means events were missed.
    if (changes.length || capture.attachState(tab.id)?.since !== attachedSince) {
      throw new OpError(
        'tab_changed',
        `The page changed while it was being read (${changes[0] ?? 'DevTools connection dropped'}), so the result was discarded. Run the op again.`,
      );
    }
    return { data, frames: before && after ? [...new Set([...before, ...after])] : null };

    /**
     * The whole page's tree. getFullAXTree reads one frame's document (the
     * root frame unless told otherwise), so every frame is asked for by id,
     * on the session that owns it: in-process frames on the page's session,
     * out-of-process iframes on their own. The node budget is shared.
     */
    async function wholePageAx(maxNodes: number) {
      const docs: Array<{ frameId?: string; sessionId?: string; origin: string; root: boolean }> =
        [];
      let listed = true;
      const walk = (node: any, sessionId: string | undefined, root: boolean) => {
        const queue: Array<{ n: any; root: boolean }> = [{ n: node, root }];
        while (queue.length) {
          const { n, root: isRoot } = queue.shift()!;
          if (typeof n?.frame?.id !== 'string') continue;
          docs.push({
            frameId: n.frame.id,
            sessionId,
            origin: String(n.frame.securityOrigin ?? ''),
            root: isRoot,
          });
          for (const c of Array.isArray(n.childFrames) ? n.childFrames : []) {
            queue.push({ n: c, root: false });
          }
        }
      };
      try {
        walk((await cmd('Page.getFrameTree', {}))?.frameTree, undefined, true);
        for (const t of capture.childTargets(tab.id)) {
          if (t.type !== 'iframe' || !t.sessionId) continue;
          walk((await cmd('Page.getFrameTree', {}, t.sessionId))?.frameTree, t.sessionId, false);
        }
      } catch (err) {
        if (err instanceof OpError) throw err;
        listed = false;
      }
      if (!docs.length || !listed) docs.splice(0, docs.length, { origin: '', root: true });
      const parts: string[] = [];
      let nodes = 0;
      let shown = 0;
      for (const doc of docs.slice(0, MAX_AX_FRAMES)) {
        let res: any;
        try {
          res = await cmd(
            'Accessibility.getFullAXTree',
            doc.frameId && !doc.root ? { frameId: doc.frameId } : {},
            doc.sessionId,
          );
        } catch (err) {
          if (err instanceof OpError) throw err;
          parts.push(
            `--- frame ${doc.origin}: could not be read (${(err as Error)?.message ?? err}) ---`,
          );
          continue;
        }
        const tree = renderAxTree((Array.isArray(res?.nodes) ? res.nodes : []) as AxNodeLike[], {
          maxNodes: Math.max(0, maxNodes - shown),
        });
        nodes += tree.nodes;
        shown += tree.shown;
        if (!tree.nodes) continue;
        parts.push(doc.root ? tree.text : `--- frame ${doc.origin} ---\n${tree.text}`.trimEnd());
      }
      if (docs.length > MAX_AX_FRAMES) {
        parts.push(`--- ${docs.length - MAX_AX_FRAMES} more frame(s) not read ---`);
      }
      if (!listed)
        parts.push(
          "--- the page's frames could not be listed; only the main document is shown ---",
        );
      return { text: capAx(parts.filter(Boolean).join('\n')), nodes, shown };
    }

    async function readPage(): Promise<DevtoolsOkData> {
      switch (action.op) {
        case 'dom':
          await enable('DOM');
          if (action.styles !== 'none' || action.rules) await enable('CSS');
          return { op: 'dom', ...(await dom(action, cmd, first)) };
        case 'accessibility': {
          await enable('DOM');
          const maxNodes = action.maxNodes ?? DEVTOOLS_AX_DEFAULT_NODES;
          if (action.selector) {
            // A selector names an element of the main document.
            const { nodeId } = await first(action.selector);
            const d = await cmd('DOM.describeNode', { nodeId });
            const res = await cmd('Accessibility.getFullAXTree', {});
            const nodes = (Array.isArray(res?.nodes) ? res.nodes : []) as AxNodeLike[];
            const tree = renderAxTree(nodes, {
              rootBackendNodeId: d?.node?.backendNodeId,
              maxNodes,
            });
            if (!tree.found) {
              throw new OpError(
                'no_match',
                `${JSON.stringify(action.selector)} has no accessibility node.`,
              );
            }
            return {
              op: 'accessibility',
              text: capAx(tree.text),
              nodes: tree.nodes,
              shown: tree.shown,
            };
          }
          return { op: 'accessibility', ...(await wholePageAx(maxNodes)) };
        }
        case 'storage':
          return { op: 'storage', ...(await storage(action, tab, capture, cmd, enable)) };
        case 'screenshot':
          if (action.mode === 'element') await enable('DOM');
          return { op: 'screenshot', ...(await screenshot(action, cmd, first)) };
        default:
          throw new OpError('bad_request', `Unsupported op ${action.op}.`);
      }
    }
  }

  async function dom(
    action: Extract<DevtoolsAction, { op: 'dom' }>,
    cmd: (m: string, p?: object) => Promise<any>,
    first: (s: string, i?: number) => Promise<{ nodeId: number; matches: number }>,
  ): Promise<DevtoolsDomData> {
    const index = action.index ?? 0;
    const { nodeId, matches } = await first(action.selector, index);
    const outer = String((await cmd('DOM.getOuterHTML', { nodeId }))?.outerHTML ?? '');
    const maxChars = action.maxChars ?? DEVTOOLS_DOM_DEFAULT_CHARS;
    let box: DevtoolsBoxModel | null = null;
    let boxNote: string | undefined;
    if (action.box !== false) {
      try {
        const m = (await cmd('DOM.getBoxModel', { nodeId }))?.model;
        box = {
          content: quadRect(m?.content),
          padding: quadRect(m?.padding),
          border: quadRect(m?.border),
          margin: quadRect(m?.margin),
        };
      } catch {
        boxNote = 'no box: the element is not rendered (display: none, or detached)';
      }
    }
    let styles: Record<string, string> | null = null;
    let styleCount: number | undefined;
    if (action.styles !== 'none') {
      const res = await cmd('CSS.getComputedStyleForNode', { nodeId });
      const all = (Array.isArray(res?.computedStyle) ? res.computedStyle : []) as Array<{
        name: string;
        value: string;
      }>;
      const want =
        action.styles === 'all'
          ? null
          : new Set<string>(action.styles ?? (DEVTOOLS_DEFAULT_STYLES as readonly string[]));
      styles = {};
      for (const p of all) {
        if (want ? want.has(p.name) : Object.keys(styles).length < MAX_ALL_STYLES) {
          styles[p.name] = p.value;
        }
      }
      styleCount = all.length;
    }
    let rules: DevtoolsDomData['rules'] = null;
    if (action.rules) {
      const res = await cmd('CSS.getMatchedStylesForNode', { nodeId });
      const matched = (Array.isArray(res?.matchedCSSRules) ? res.matchedCSSRules : []) as Array<{
        rule?: {
          selectorList?: { text?: string };
          origin?: string;
          styleSheetId?: string;
          style?: {
            cssProperties?: Array<{ name: string; value: string; disabled?: boolean }>;
            range?: { startLine?: number };
          };
        };
      }>;
      rules = matched
        .filter((m) => m.rule && m.rule.origin !== 'user-agent')
        .reverse() // most specific last in the protocol; show it first
        .slice(0, MAX_RULES)
        .map((m) => {
          const css = (m.rule!.style?.cssProperties ?? [])
            .filter((p) => p.value && !p.disabled)
            .map((p) => `${p.name}: ${p.value}`)
            .join('; ');
          const line = m.rule!.style?.range?.startLine;
          return {
            selector: m.rule!.selectorList?.text ?? '',
            origin: m.rule!.origin ?? 'regular',
            source: line !== undefined ? `line ${line + 1}` : null,
            css: css.length > RULE_CSS_CHARS ? `${css.slice(0, RULE_CSS_CHARS)}…` : css,
          };
        });
    }
    return {
      matches,
      index,
      html: outer.length > maxChars ? outer.slice(0, maxChars) : outer,
      htmlChars: outer.length,
      box,
      ...(boxNote ? { boxNote } : {}),
      styles,
      ...(styleCount !== undefined ? { styleCount } : {}),
      rules,
    };
  }

  async function storage(
    action: Extract<DevtoolsAction, { op: 'storage' }>,
    tab: DevtoolsTabInfo,
    capture: InspectorCapture,
    cmd: (m: string, p?: object) => Promise<any>,
    enable: (d: string) => Promise<void>,
  ): Promise<DevtoolsStorageData> {
    // The document's origin: an about:blank page uses its creator's storage.
    const origin = tabSiteOrigin(tab);
    if (!origin) {
      throw new OpError(
        'bad_request',
        'The tab is not on a web page, so it has no storage to read.',
      );
    }
    const masked = capture.isMasked(captureSiteOf(origin));
    const cookieUrl = originOf(tab.url) ? tab.url : `${origin}/`;
    const filter = action.filter?.toLowerCase();
    const keep = (name: string) => !filter || name.toLowerCase().includes(filter);
    const out: DevtoolsStorageData = { origin, masked, totals: {} };
    const errors: Partial<Record<StorageKind, string>> = {};
    // Storage reads take the origin; newer Chromium keys them by storage key.
    const byOrigin = async (method: string, params: (id: Record<string, unknown>) => object) => {
      try {
        return await cmd(method, params({ securityOrigin: origin }));
      } catch {
        return cmd(method, params({ storageKey: `${origin}/` }));
      }
    };
    for (const kind of action.kinds) {
      try {
        if (kind === 'cookies') {
          const res = await cmd('Network.getCookies', { urls: [cookieUrl] });
          const all = (Array.isArray(res?.cookies) ? res.cookies : []) as Array<
            Record<string, any>
          >;
          out.totals.cookies = all.length;
          out.cookies = all
            .filter((c) => keep(String(c.name ?? '')))
            .slice(0, DEVTOOLS_STORAGE_MAX_ITEMS)
            .map(
              (c): DevtoolsCookie => ({
                name: String(c.name ?? ''),
                value: masked ? MASK : String(c.value ?? '').slice(0, 200),
                domain: String(c.domain ?? ''),
                path: String(c.path ?? '/'),
                expires: c.session ? -1 : Number(c.expires ?? -1),
                httpOnly: !!c.httpOnly,
                secure: !!c.secure,
                sameSite: typeof c.sameSite === 'string' ? c.sameSite : null,
                size: Number(c.size ?? 0),
              }),
            );
        } else if (kind === 'local' || kind === 'session') {
          await enable('DOMStorage');
          const res = await byOrigin('DOMStorage.getDOMStorageItems', (id) => ({
            storageId: { ...id, isLocalStorage: kind === 'local' },
          }));
          const entries = (Array.isArray(res?.entries) ? res.entries : []) as string[][];
          out.totals[kind] = entries.length;
          out[kind] = entries
            .filter((e) => keep(String(e[0] ?? '')))
            .slice(0, DEVTOOLS_STORAGE_MAX_ITEMS)
            .map((e) => storageItemForAgent(String(e[0] ?? ''), String(e[1] ?? ''), masked));
        } else {
          await enable('IndexedDB');
          const res = await byOrigin('IndexedDB.requestDatabaseNames', (id) => id);
          const names = (Array.isArray(res?.databaseNames) ? res.databaseNames : []) as string[];
          out.totals.indexeddb = names.length;
          out.indexeddb = names.filter(keep).slice(0, DEVTOOLS_STORAGE_MAX_ITEMS);
        }
      } catch (err) {
        errors[kind] = (err as Error)?.message ?? String(err);
      }
    }
    if (Object.keys(errors).length) out.errors = errors;
    return out;
  }

  async function screenshot(
    action: Extract<DevtoolsAction, { op: 'screenshot' }>,
    cmd: (m: string, p?: object) => Promise<any>,
    first: (s: string, i?: number) => Promise<{ nodeId: number; matches: number }>,
  ) {
    const metrics = await cmd('Page.getLayoutMetrics', {});
    const viewport = metrics?.cssLayoutViewport ?? metrics?.layoutViewport ?? {};
    const params: Record<string, unknown> = { format: 'jpeg', quality: 80 };
    let width = Math.round(Number(viewport.clientWidth ?? 0));
    let height = Math.round(Number(viewport.clientHeight ?? 0));
    let clipped = false;
    if (action.mode === 'full') {
      const size = metrics?.cssContentSize ?? metrics?.contentSize ?? {};
      width = Math.max(1, Math.ceil(Number(size.width ?? width)));
      const full = Math.max(1, Math.ceil(Number(size.height ?? height)));
      height = Math.min(full, DEVTOOLS_FULL_PAGE_MAX_HEIGHT);
      clipped = full > height;
      params.clip = { x: 0, y: 0, width, height, scale: 1 };
      params.captureBeyondViewport = true;
    } else if (action.mode === 'element') {
      const { nodeId } = await first(action.selector!);
      await cmd('DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {});
      let rect: [number, number, number, number];
      try {
        rect = quadRect((await cmd('DOM.getBoxModel', { nodeId }))?.model?.border);
      } catch {
        throw new OpError(
          'no_match',
          `${JSON.stringify(action.selector)} is not rendered, so it has no area to capture.`,
        );
      }
      const after = await cmd('Page.getLayoutMetrics', {});
      const vp = after?.cssLayoutViewport ?? after?.layoutViewport ?? {};
      width = Math.max(1, Math.round(rect[2]));
      height = Math.max(1, Math.round(Math.min(rect[3], DEVTOOLS_FULL_PAGE_MAX_HEIGHT)));
      params.clip = {
        x: rect[0] + Number(vp.pageX ?? 0),
        y: rect[1] + Number(vp.pageY ?? 0),
        width,
        height,
        scale: 1,
      };
      params.captureBeyondViewport = true;
    }
    const shot = await cmd('Page.captureScreenshot', params);
    const imageBase64 = typeof shot?.data === 'string' ? shot.data : '';
    if (!imageBase64) throw new OpError('failed', 'The browser returned no image.');
    let text = '';
    try {
      const r = await cmd('Runtime.evaluate', {
        expression: 'document.body ? document.body.innerText : ""',
        returnByValue: true,
      });
      text = typeof r?.result?.value === 'string' ? r.result.value : '';
    } catch {
      // the image is still useful without the text
    }
    return {
      mode: action.mode,
      mime: 'image/jpeg' as const,
      width,
      height,
      imageBase64,
      ...(clipped ? { clipped } : {}),
      text: text.slice(0, DEVTOOLS_SCREENSHOT_TEXT_CHARS),
      textChars: text.length,
    };
  }

  return { run };
}

export type DebugBrowserInspector = ReturnType<typeof createDebugBrowserInspector>;

/**
 * Handle one message from the local server. Returns false when it is not a
 * devtools op; the result goes back with the same id.
 */
export function handleDevtoolsOpMessage(
  raw: unknown,
  inspector: Pick<DebugBrowserInspector, 'run'>,
  reply: (msg: { type: string; id: string; result: DevtoolsResult }) => void,
  channels: { op: string; result: string },
): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== channels.op) return false;
  if (typeof msg.id !== 'string') return true;
  const id = msg.id;
  const r = (msg.request && typeof msg.request === 'object' ? msg.request : {}) as Record<
    string,
    unknown
  >;
  const req: DevtoolsRequest = {
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : '',
    hubUrl: typeof r.hubUrl === 'string' ? r.hubUrl : null,
    action: (r.action && typeof r.action === 'object' ? r.action : {}) as DevtoolsRequest['action'],
    ...(typeof r.expectRequestUrl === 'string' ? { expectRequestUrl: r.expectRequestUrl } : {}),
    ...(typeof r.expectOrigin === 'string' || r.expectOrigin === null
      ? { expectOrigin: r.expectOrigin as string | null }
      : {}),
  };
  const op = typeof (req.action as { op?: unknown }).op === 'string' ? String(req.action.op) : '';
  void inspector
    .run(req)
    .catch(
      (err: unknown): DevtoolsResult => ({
        ok: false,
        op,
        code: 'failed',
        error: (err as Error)?.message || 'Devtools op failed.',
      }),
    )
    .then((result) => reply({ type: channels.result, id, result }));
  return true;
}
