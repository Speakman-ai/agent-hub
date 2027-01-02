/**
 * Live mirror of a session's agent-driven Chromium.
 *
 * The agent's `browser` / `preview` tools drive headless Playwright Chromiums
 * that humans could previously only observe through per-action stills. This
 * module turns the active one into a live feed via CDP `Page.startScreencast`,
 * and lets a human viewer act on it (mouse, keyboard, URL bar).
 *
 * Design:
 *   • One {@link ScreencastFeed} per browser-registry id, created on the first
 *     viewer and torn down when the last viewer detaches. Frames are fanned out
 *     to every viewer; a late viewer receives the last frame immediately.
 *   • The Agent browser pane attaches with the **chat** session id. A per-chat
 *     {@link ChatScreencastRouter} follows whichever Chromium the agent is
 *     driving — public-web (`<chatId>`) or the origin-pinned preview drive
 *     (`preview:<chatId>`) — so preview verify is live in the pane, not only
 *     as stills in the transcript. The iframe preview pane stays a separate
 *     human-owned view of the app.
 *   • A viewer can attach before the agent has opened a browser. The router
 *     reports `waiting` and hooks registry + in-flight-op streams so it goes
 *     `live` the moment either surface launches, and `closed` when it goes away.
 *   • While at least one viewer is attached, the browser's idle auto-close is
 *     deferred (the same pairing an in-flight agent op uses), so a pane the
 *     human is watching never disappears under them. Closing the pane releases
 *     the hold.
 *   • Human input is refused while an agent step is in flight
 *     (`agent_busy`) — single-writer turn-taking, mirroring the shared
 *     terminal. Human navigation uses the same URL policy as that surface's
 *     agent `navigate` (public-web egress rules, or the preview origin pin).
 */

import { currentBrowserDialog, subscribeBrowserDialogs } from './browser-dialogs.js';
import type { BrowserDialogNotice } from '../shared/utils/browserDialogs.js';
import {
  browserToolOpsInFlight,
  DEFAULT_TIMEOUT_MS,
  getBrowserSession,
  incrementBrowserToolOpEntered,
  notifyBrowserToolOpEnded,
  subscribeBrowserSessionLifecycle,
  subscribeBrowserSessionPageChanged,
  subscribeBrowserToolOpActivity,
  type BrowserSession,
} from './browser.js';
import { browserNavigate, getActivePage, type HubPage } from './browser-tools.js';
import { browserDemoRecorder } from './browser-demo-recorder.js';
import type { CdpSessionLike } from './browser-context-fetch-guard.js';
import { PREVIEW_OFF_ORIGIN_HINT } from './browser-navigation-url.js';
import {
  browserScreencastSurfaceOf,
  chatSessionIdOfBrowserRegistryId,
  resolveChatBrowserScreencastTarget,
  type BrowserScreencastSurface,
} from './browser-screencast-target.js';

// Types

export const SCREENCAST_DEFAULT_MAX_WIDTH = 1280;
export const SCREENCAST_DEFAULT_MAX_HEIGHT = 800;
export const SCREENCAST_DEFAULT_QUALITY = 60;
export const SCREENCAST_MIN_DIMENSION = 160;
export const SCREENCAST_MAX_DIMENSION = 2560;

export type ScreencastStatus = 'waiting' | 'live' | 'closed';

/** What the Agent browser pane is mirroring: one of the session's Chromiums, or its desktop. */
export type ScreencastSurface = BrowserScreencastSurface;

export interface ScreencastState {
  dialog?: BrowserDialogNotice | null;
  status: ScreencastStatus;
  /** Current page URL when live, else null. */
  url: string | null;
  /** Chromium viewport (CSS px) when live. Input coordinates are in this space. */
  viewport: { width: number; height: number } | null;
  /** Which surface this state describes; null while waiting for one. */
  surface: ScreencastSurface | null;
}

export interface ScreencastFrame {
  /** Base64 image, JPEG unless `mime` says otherwise. */
  data: string;
  /** Omitted for JPEG (Chromium screencast); the desktop sends PNG. */
  mime?: 'image/jpeg' | 'image/png';
  /** Frame pixel size (may be downscaled from the viewport by maxWidth/maxHeight). */
  width: number;
  height: number;
  /** Viewport size the frame represents (CSS px) — input coordinate space. */
  viewportWidth: number;
  viewportHeight: number;
  url: string | null;
}

export interface ScreencastViewerOptions {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
}

export interface ScreencastViewer extends ScreencastViewerOptions {
  id: string;
  onFrame: (frame: ScreencastFrame) => void;
  onState: (state: ScreencastState) => void;
}

export type ScreencastMouseButton = 'left' | 'right' | 'middle';

export type BrowserViewerInput =
  | {
      kind: 'mouse';
      type: 'move' | 'down' | 'up' | 'click';
      x: number;
      y: number;
      button?: ScreencastMouseButton;
      clickCount?: number;
    }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | {
      kind: 'key';
      type: 'press' | 'down' | 'up';
      key: string;
      modifiers?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean };
    }
  | { kind: 'text'; text: string };

export type BrowserViewerInputResult =
  | { ok: true }
  | {
      ok: false;
      code: 'no_browser' | 'no_desktop' | 'agent_busy' | 'unsupported' | 'input_failed';
      message: string;
    };

export type BrowserViewerNavigateResult =
  | { ok: true; url: string }
  | { ok: false; code: 'no_browser' | 'agent_busy' | 'refused'; message: string };

// Page shims

type ScreencastPage = HubPage & {
  viewportSize?: () => { width: number; height: number } | null;
  mouse?: {
    wheel: (x: number, y: number) => Promise<void>;
    move?: (x: number, y: number, opts?: { steps?: number }) => Promise<void>;
    down?: (opts?: { button?: ScreencastMouseButton; clickCount?: number }) => Promise<void>;
    up?: (opts?: { button?: ScreencastMouseButton; clickCount?: number }) => Promise<void>;
    click?: (
      x: number,
      y: number,
      opts?: { button?: ScreencastMouseButton; clickCount?: number },
    ) => Promise<void>;
  };
  keyboard?: {
    press?: (key: string) => Promise<void>;
    down?: (key: string) => Promise<void>;
    up?: (key: string) => Promise<void>;
    type?: (text: string) => Promise<void>;
    insertText?: (text: string) => Promise<void>;
  };
};

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function pageOf(session: BrowserSession): ScreencastPage | null {
  try {
    return getActivePage(session) as ScreencastPage;
  } catch {
    return null;
  }
}

function safeUrl(page: ScreencastPage | null): string | null {
  if (!page) return null;
  try {
    const u = page.url();
    return typeof u === 'string' ? u : null;
  } catch {
    return null;
  }
}

function viewportOf(page: ScreencastPage | null): { width: number; height: number } | null {
  if (!page || typeof page.viewportSize !== 'function') return null;
  try {
    const v = page.viewportSize();
    if (v && Number.isFinite(v.width) && Number.isFinite(v.height)) {
      return { width: v.width, height: v.height };
    }
  } catch {
    /* fall through */
  }
  return null;
}

/** Open a CDP session on the page — Playwright context first, test-fake `mainSession` second. */
async function openCdpSession(session: BrowserSession): Promise<CdpSessionLike | null> {
  const page = pageOf(session);
  if (!page) return null;
  const ctx = asRecord(session.context);
  if (ctx && typeof ctx.newCDPSession === 'function') {
    try {
      return (await (ctx.newCDPSession as (p: unknown) => Promise<CdpSessionLike>)(page)) ?? null;
    } catch {
      /* fall through to the fake */
    }
  }
  const ms = (page as { mainSession?: CdpSessionLike }).mainSession;
  return ms ?? null;
}

function clampDim(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(SCREENCAST_MAX_DIMENSION, Math.max(SCREENCAST_MIN_DIMENSION, Math.round(v)));
}

function clampQuality(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(100, Math.max(10, Math.round(v)));
}

/** Playwright key name from a DOM `KeyboardEvent.key` + modifier flags. */
export function playwrightKeyFromDomKey(
  key: string,
  modifiers?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean },
): string | null {
  const k = key.trim();
  if (!k && key !== ' ') return null;
  const mods: string[] = [];
  if (modifiers?.ctrl) mods.push('Control');
  if (modifiers?.alt) mods.push('Alt');
  if (modifiers?.meta) mods.push('Meta');
  if (modifiers?.shift && key.length > 1) mods.push('Shift');
  const named = key === ' ' ? 'Space' : k;
  return mods.length ? `${mods.join('+')}+${named}` : named;
}

// Feed

type ScreencastFrameParams = {
  data: string;
  metadata?: { deviceWidth?: number; deviceHeight?: number };
  sessionId: number;
};

class ScreencastFeed {
  readonly viewers = new Map<string, ScreencastViewer>();
  private cdp: CdpSessionLike | null = null;
  private frameHandler: ((params: unknown) => void) | null = null;
  private lastFrame: ScreencastFrame | null = null;
  private status: ScreencastStatus = 'waiting';
  private holdActive = false;
  private starting: Promise<void> | null = null;
  private unsubscribeDialogs: (() => void) | null = null;
  private unsubscribeLifecycle: (() => void) | null = null;
  private unsubscribePageChanged: (() => void) | null = null;
  private params = {
    maxWidth: SCREENCAST_DEFAULT_MAX_WIDTH,
    maxHeight: SCREENCAST_DEFAULT_MAX_HEIGHT,
    quality: SCREENCAST_DEFAULT_QUALITY,
  };

  constructor(readonly browserSessionId: string) {
    this.unsubscribeDialogs = subscribeBrowserDialogs((id) => {
      if (id === this.browserSessionId) this.broadcastState();
    });
    this.unsubscribeLifecycle = subscribeBrowserSessionLifecycle((ev) => {
      if (ev.id !== this.browserSessionId) return;
      if (ev.type === 'registered') void this.start();
      else this.onSessionClosed();
    });
    this.unsubscribePageChanged = subscribeBrowserSessionPageChanged((id) => {
      if (id === this.browserSessionId) void this.onPageChanged();
    });
  }

  /** The browser now shows another page: stream that one instead. */
  private async onPageChanged(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    if (this.viewers.size === 0 || !this.session) return;
    this.detachCdp();
    this.lastFrame = null;
    await this.start();
  }

  get session(): BrowserSession | undefined {
    return getBrowserSession(this.browserSessionId);
  }

  currentState(): ScreencastState {
    const page = this.session ? pageOf(this.session) : null;
    const live = this.status === 'live';
    return {
      status: this.status,
      dialog: live ? currentBrowserDialog(this.browserSessionId) : null,
      url: live ? safeUrl(page) : null,
      viewport: live ? viewportOf(page) : null,
      surface: live ? browserScreencastSurfaceOf(this.browserSessionId) : null,
    };
  }

  /** How many op slots the feed itself holds (so input gating can subtract it). */
  get holdSlots(): number {
    return this.holdActive ? 1 : 0;
  }

  addViewer(viewer: ScreencastViewer): void {
    this.viewers.set(viewer.id, viewer);
    this.recomputeParams();
    if (!this.session) {
      this.status = 'waiting';
      viewer.onState(this.currentState());
      return;
    }
    if (this.status === 'live') {
      viewer.onState(this.currentState());
      if (this.lastFrame) viewer.onFrame(this.lastFrame);
      // Live feed but no frame captured yet (e.g. the page went static before
      // any repaint) — force one so this viewer paints instead of hanging.
      else void this.seedInitialFrame();
      return;
    }
    void this.start();
  }

  removeViewer(viewerId: string): boolean {
    const had = this.viewers.delete(viewerId);
    if (this.viewers.size === 0) void this.dispose();
    else this.recomputeParams();
    return had;
  }

  /** Largest request wins so no viewer receives a frame smaller than it asked for. */
  private recomputeParams(): void {
    if (this.viewers.size === 0) return;
    let maxWidth = 0;
    let maxHeight = 0;
    let quality = 0;
    for (const v of this.viewers.values()) {
      maxWidth = Math.max(maxWidth, clampDim(v.maxWidth, SCREENCAST_DEFAULT_MAX_WIDTH));
      maxHeight = Math.max(maxHeight, clampDim(v.maxHeight, SCREENCAST_DEFAULT_MAX_HEIGHT));
      quality = Math.max(quality, clampQuality(v.quality, SCREENCAST_DEFAULT_QUALITY));
    }
    const changed =
      maxWidth !== this.params.maxWidth ||
      maxHeight !== this.params.maxHeight ||
      quality !== this.params.quality;
    this.params = { maxWidth, maxHeight, quality };
    if (changed && this.status === 'live') void this.restartScreencast();
  }

  private broadcastState(): void {
    const state = this.currentState();
    for (const v of Array.from(this.viewers.values())) {
      try {
        v.onState(state);
      } catch {
        /* viewer gone */
      }
    }
  }

  private start(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = this.startInner().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private screencastParams(): object {
    return {
      format: 'jpeg',
      quality: this.params.quality,
      maxWidth: this.params.maxWidth,
      maxHeight: this.params.maxHeight,
      everyNthFrame: 1,
    };
  }

  private async startInner(): Promise<void> {
    const session = this.session;
    if (!session || this.viewers.size === 0 || this.cdp) return;
    const cdp = await openCdpSession(session);
    // Session could have gone away while the CDP handshake ran.
    if (!this.session || this.viewers.size === 0) {
      void cdp?.detach?.().catch(() => {});
      return;
    }
    if (cdp) {
      this.cdp = cdp;
      this.frameHandler = (raw: unknown) => this.onFrame(raw as ScreencastFrameParams);
      cdp.on('Page.screencastFrame', this.frameHandler);
      try {
        await cdp.send('Page.startScreencast', this.screencastParams());
      } catch (err) {
        console.warn(`[browser-screencast] startScreencast failed: ${String(err)}`);
      }
    }
    // Without CDP (unit fake) we still report live so the URL bar / input
    // work; frames simply never arrive.
    this.status = 'live';
    this.acquireHold();
    this.broadcastState();
    // `Page.startScreencast` only emits on repaint, so a viewer that attaches
    // to an already-loaded, static page would otherwise see nothing until
    // something moves. Force one frame so the pane paints immediately.
    await this.seedInitialFrame();
  }

  /**
   * Grab a single frame via CDP `Page.captureScreenshot` and fan it out, so a
   * newly-live feed is never blank on a static page. No-op when a real
   * screencast frame has already arrived (that content is fresher) or when the
   * CDP layer can't produce a JPEG (unit fake).
   */
  private async seedInitialFrame(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || this.viewers.size === 0 || this.lastFrame) return;
    let data: string | null = null;
    try {
      const shot = (await cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: this.params.quality,
      })) as { data?: unknown } | null;
      if (shot && typeof shot.data === 'string' && shot.data) data = shot.data;
    } catch {
      /* best-effort seed — a real repaint will paint the pane instead */
    }
    // A real screencast frame may have raced in while we captured; prefer it.
    if (!data || this.lastFrame) return;
    const session = this.session;
    const page = session ? pageOf(session) : null;
    const vp = viewportOf(page);
    const frame: ScreencastFrame = {
      data,
      width: vp?.width ?? 0,
      height: vp?.height ?? 0,
      viewportWidth: vp?.width ?? 0,
      viewportHeight: vp?.height ?? 0,
      url: safeUrl(page),
    };
    this.lastFrame = frame;
    for (const v of Array.from(this.viewers.values())) {
      try {
        v.onFrame(frame);
      } catch {
        /* viewer gone */
      }
    }
  }

  private async restartScreencast(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    try {
      await cdp.send('Page.stopScreencast');
      await cdp.send('Page.startScreencast', this.screencastParams());
    } catch {
      /* Chromium may be mid-teardown */
    }
  }

  private onFrame(params: ScreencastFrameParams): void {
    const cdp = this.cdp;
    if (cdp && params && typeof params.sessionId === 'number') {
      void cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    }
    if (!params || typeof params.data !== 'string') return;
    const session = this.session;
    const page = session ? pageOf(session) : null;
    const vp = viewportOf(page);
    const frame: ScreencastFrame = {
      data: params.data,
      width: params.metadata?.deviceWidth ?? vp?.width ?? 0,
      height: params.metadata?.deviceHeight ?? vp?.height ?? 0,
      viewportWidth: vp?.width ?? params.metadata?.deviceWidth ?? 0,
      viewportHeight: vp?.height ?? params.metadata?.deviceHeight ?? 0,
      url: safeUrl(page),
    };
    this.lastFrame = frame;
    for (const v of Array.from(this.viewers.values())) {
      try {
        v.onFrame(frame);
      } catch {
        /* viewer gone */
      }
    }
  }

  private acquireHold(): void {
    if (this.holdActive) return;
    // The script browser stays open on the script's activity alone: a pane
    // left open after the script finished must not keep Chromium alive or
    // shield it from capacity eviction.
    if (browserScreencastSurfaceOf(this.browserSessionId) === 'script') return;
    this.holdActive = true;
    incrementBrowserToolOpEntered(this.browserSessionId, { viewer: true });
  }

  private releaseHold(): void {
    if (!this.holdActive) return;
    this.holdActive = false;
    notifyBrowserToolOpEnded(this.browserSessionId, { viewer: true });
  }

  private onSessionClosed(): void {
    // The registry already dropped the op counter for this id; just forget the hold.
    this.holdActive = false;
    this.detachCdp();
    this.lastFrame = null;
    this.status = 'closed';
    this.broadcastState();
    // The agent may relaunch later in the same chat session; go back to
    // waiting so a still-open pane re-attaches automatically.
    this.status = 'waiting';
  }

  private detachCdp(): void {
    const cdp = this.cdp;
    if (!cdp) return;
    this.cdp = null;
    if (this.frameHandler) cdp.off('Page.screencastFrame', this.frameHandler);
    this.frameHandler = null;
    void cdp
      .send('Page.stopScreencast')
      .catch(() => {})
      .finally(() => cdp.detach?.().catch(() => {}));
  }

  async dispose(): Promise<void> {
    feeds.delete(this.browserSessionId);
    this.unsubscribeDialogs?.();
    this.unsubscribeDialogs = null;
    this.unsubscribeLifecycle?.();
    this.unsubscribeLifecycle = null;
    this.unsubscribePageChanged?.();
    this.unsubscribePageChanged = null;
    this.releaseHold();
    this.detachCdp();
    this.viewers.clear();
    this.lastFrame = null;
  }
}

const feeds = new Map<string, ScreencastFeed>();
const routers = new Map<string, ChatScreencastRouter>();

const WAITING_STATE: ScreencastState = {
  status: 'waiting',
  url: null,
  viewport: null,
  surface: null,
};

const CLOSED_STATE: ScreencastState = {
  status: 'closed',
  url: null,
  viewport: null,
  surface: null,
};

function attachFeedViewer(browserSessionId: string, viewer: ScreencastViewer): () => void {
  let feed = feeds.get(browserSessionId);
  if (!feed) {
    feed = new ScreencastFeed(browserSessionId);
    feeds.set(browserSessionId, feed);
  }
  feed.addViewer(viewer);
  return () => {
    feeds.get(browserSessionId)?.removeViewer(viewer.id);
  };
}

function agentOpsInFlight(id: string): number {
  return Math.max(0, browserToolOpsInFlight(id) - (feeds.get(id)?.holdSlots ?? 0));
}

function resolveTarget(
  chatSessionId: string,
  lastDriven?: BrowserScreencastSurface | null,
): { targetId: string; surface: BrowserScreencastSurface } | null {
  return resolveChatBrowserScreencastTarget(chatSessionId, {
    hasSession: (id) => getBrowserSession(id) != null,
    agentOpsInFlight,
    lastDriven,
  });
}

function isRegistryIdForChat(chatSessionId: string, registryId: string): boolean {
  return chatSessionIdOfBrowserRegistryId(registryId) === chatSessionId;
}

/**
 * Per-chat viewer set that follows the agent's active Chromium. The pane
 * attaches with the chat session id; this retargets onto `preview:<id>` when
 * that drive browser is the one in use.
 */
const NOOP_DETACH = (): void => {};

class ChatScreencastRouter {
  currentTarget: string | null = null;
  lastDriven: BrowserScreencastSurface | null = null;
  private readonly viewers = new Map<
    string,
    { viewer: ScreencastViewer; detachInner: () => void }
  >();
  private readonly unsubLifecycle: () => void;
  private readonly unsubOps: () => void;
  private retargeting = false;

  constructor(readonly chatSessionId: string) {
    this.unsubLifecycle = subscribeBrowserSessionLifecycle((ev) => {
      if (!isRegistryIdForChat(this.chatSessionId, ev.id)) return;
      this.retarget();
    });
    this.unsubOps = subscribeBrowserToolOpActivity((ev) => {
      if (!isRegistryIdForChat(this.chatSessionId, ev.id)) return;
      this.retarget();
    });
  }

  addViewer(viewer: ScreencastViewer): () => void {
    const entry = { viewer, detachInner: NOOP_DETACH };
    this.viewers.set(viewer.id, entry);
    this.retarget();
    if (this.currentTarget && entry.detachInner === NOOP_DETACH) {
      entry.detachInner = attachFeedViewer(this.currentTarget, viewer);
    } else if (!this.currentTarget) {
      viewer.onState(WAITING_STATE);
    }
    return () => {
      const current = this.viewers.get(viewer.id);
      if (!current) return;
      current.detachInner();
      this.viewers.delete(viewer.id);
      if (this.viewers.size === 0) this.dispose();
    };
  }

  currentState(): ScreencastState {
    if (!this.currentTarget) return WAITING_STATE;
    const feed = feeds.get(this.currentTarget);
    if (feed) return feed.currentState();
    const session = getBrowserSession(this.currentTarget);
    const page = session ? pageOf(session) : null;
    return session
      ? {
          status: 'live',
          url: safeUrl(page),
          viewport: viewportOf(page),
          surface: browserScreencastSurfaceOf(this.currentTarget),
        }
      : WAITING_STATE;
  }

  private retarget(): void {
    if (this.retargeting || this.viewers.size === 0) return;
    this.retargeting = true;
    try {
      const next = resolveTarget(this.chatSessionId, this.lastDriven);
      const nextId = next?.targetId ?? null;
      if (nextId === this.currentTarget) return;
      const hadTarget = this.currentTarget != null;
      for (const entry of this.viewers.values()) {
        entry.detachInner();
        entry.detachInner = NOOP_DETACH;
      }
      this.currentTarget = nextId;
      if (next) this.lastDriven = next.surface;
      if (nextId) {
        for (const entry of this.viewers.values()) {
          entry.detachInner = attachFeedViewer(nextId, entry.viewer);
        }
        return;
      }
      if (hadTarget) {
        for (const entry of this.viewers.values()) {
          try {
            entry.viewer.onState(CLOSED_STATE);
          } catch {
            /* viewer gone */
          }
        }
      }
    } finally {
      this.retargeting = false;
    }
  }

  dispose(): void {
    routers.delete(this.chatSessionId);
    this.unsubLifecycle();
    this.unsubOps();
    for (const entry of this.viewers.values()) entry.detachInner();
    this.viewers.clear();
    this.currentTarget = null;
  }
}

/**
 * Attach a viewer to the live feed for a chat session. Follows the public-web
 * or preview-drive Chromium depending on which the agent is driving.
 * Returns the detach function.
 */
export function attachBrowserScreencastViewer(
  chatSessionId: string,
  viewer: ScreencastViewer,
): () => void {
  let router = routers.get(chatSessionId);
  if (!router) {
    router = new ChatScreencastRouter(chatSessionId);
    routers.set(chatSessionId, router);
  }
  return router.addViewer(viewer);
}

/**
 * Attach a viewer to one registry id's feed directly, without following the
 * chat's other Chromiums. The desktop relay uses it to stream a session's
 * script browser to the Hub. Returns the detach function.
 */
export function attachBrowserRegistryViewer(
  browserSessionId: string,
  viewer: ScreencastViewer,
): () => void {
  return attachFeedViewer(browserSessionId, viewer);
}

/** Apply a viewer's input to one registry id's page (see {@link attachBrowserRegistryViewer}). */
export async function dispatchRegistryViewerInput(
  browserSessionId: string,
  input: BrowserViewerInput,
): Promise<BrowserViewerInputResult> {
  const session = getBrowserSession(browserSessionId);
  const page = session ? pageOf(session) : null;
  if (!page) {
    return { ok: false, code: 'no_browser', message: 'The script browser has no page open.' };
  }
  return applyViewerInput(page, input);
}

/** Current feed state without attaching (for diagnostics / tests). */
export function getBrowserScreencastState(chatSessionId: string): ScreencastState {
  const router = routers.get(chatSessionId);
  if (router) return router.currentState();
  const resolved = resolveTarget(chatSessionId);
  const id = resolved?.targetId ?? chatSessionId;
  const feed = feeds.get(id);
  if (feed) return feed.currentState();
  const session = getBrowserSession(id);
  const page = session ? pageOf(session) : null;
  return session
    ? {
        status: 'live',
        url: safeUrl(page),
        viewport: viewportOf(page),
        surface: browserScreencastSurfaceOf(id),
      }
    : WAITING_STATE;
}

function resolveViewerRegistryId(chatSessionId: string): string | null {
  const router = routers.get(chatSessionId);
  if (router?.currentTarget) return router.currentTarget;
  return resolveTarget(chatSessionId, router?.lastDriven ?? null)?.targetId ?? null;
}

// Human input

export const SCRIPT_NO_URL_BAR_MESSAGE =
  "The agent's script drives this browser. Click and type in the page; the script chooses where it goes.";

const AGENT_BUSY_MESSAGE =
  'The agent is driving the browser right now — wait for its step to finish.';

/** True when a real agent step (not the feed's own keepalive hold) is in flight. */
export function isAgentDrivingBrowser(chatSessionId: string): boolean {
  const id = resolveViewerRegistryId(chatSessionId) ?? chatSessionId;
  return agentOpsInFlight(id) > 0;
}

/** Forward a human viewer's mouse / keyboard input to the agent browser. */
export function dispatchBrowserViewerInput(
  chatSessionId: string,
  input: BrowserViewerInput,
): Promise<BrowserViewerInputResult> {
  // While a demo is recording (or its queue drains), human operations run in
  // order through the recorder, so the page lookup and agent lock are checked
  // when this input's turn comes, not when it arrived.
  return browserDemoRecorder.record(
    chatSessionId,
    input,
    () => viewerPage(chatSessionId),
    () => dispatchViewerInputNow(chatSessionId, input),
  );
}

function viewerPage(chatSessionId: string): ScreencastPage | null {
  const browserSessionId = resolveViewerRegistryId(chatSessionId);
  const session = browserSessionId ? getBrowserSession(browserSessionId) : undefined;
  return session ? pageOf(session) : null;
}

async function dispatchViewerInputNow(
  chatSessionId: string,
  input: BrowserViewerInput,
): Promise<BrowserViewerInputResult> {
  const page = viewerPage(chatSessionId);
  if (!page) {
    return { ok: false, code: 'no_browser', message: 'The agent has not opened a browser yet.' };
  }
  if (isAgentDrivingBrowser(chatSessionId)) {
    return { ok: false, code: 'agent_busy', message: AGENT_BUSY_MESSAGE };
  }
  return applyViewerInput(page, input);
}

async function applyViewerInput(
  page: ScreencastPage,
  input: BrowserViewerInput,
): Promise<BrowserViewerInputResult> {
  try {
    switch (input.kind) {
      case 'mouse': {
        const m = page.mouse;
        const button = input.button ?? 'left';
        if (!m) return { ok: false, code: 'unsupported', message: 'Mouse input is unavailable.' };
        if (input.type === 'move') {
          await m.move?.(input.x, input.y);
        } else if (input.type === 'down') {
          await m.move?.(input.x, input.y);
          await m.down?.({ button, clickCount: input.clickCount ?? 1 });
        } else if (input.type === 'up') {
          await m.up?.({ button, clickCount: input.clickCount ?? 1 });
        } else if (m.click) {
          await m.click(input.x, input.y, { button, clickCount: input.clickCount ?? 1 });
        } else {
          return { ok: false, code: 'unsupported', message: 'Mouse click is unavailable.' };
        }
        return { ok: true };
      }
      case 'wheel': {
        const m = page.mouse;
        if (!m?.wheel) return { ok: false, code: 'unsupported', message: 'Scroll is unavailable.' };
        await m.move?.(input.x, input.y);
        await m.wheel(input.deltaX, input.deltaY);
        return { ok: true };
      }
      case 'key': {
        const kb = page.keyboard;
        if (!kb) return { ok: false, code: 'unsupported', message: 'Keyboard is unavailable.' };
        const key = playwrightKeyFromDomKey(input.key, input.modifiers);
        if (!key) return { ok: false, code: 'input_failed', message: 'Empty key.' };
        const plainPrintable =
          input.key.length === 1 &&
          !input.modifiers?.ctrl &&
          !input.modifiers?.meta &&
          !input.modifiers?.alt;
        if (input.type === 'press') {
          if (plainPrintable && kb.type) await kb.type(input.key);
          else if (kb.press) await kb.press(key);
          else return { ok: false, code: 'unsupported', message: 'Key press is unavailable.' };
        } else if (input.type === 'down') {
          await kb.down?.(key);
        } else {
          await kb.up?.(key);
        }
        return { ok: true };
      }
      case 'text': {
        const kb = page.keyboard;
        if (!kb) return { ok: false, code: 'unsupported', message: 'Keyboard is unavailable.' };
        if (kb.insertText) await kb.insertText(input.text);
        else if (kb.type) await kb.type(input.text);
        else return { ok: false, code: 'unsupported', message: 'Text input is unavailable.' };
        return { ok: true };
      }
      default: {
        const _exhaustive: never = input;
        void _exhaustive;
        return { ok: false, code: 'unsupported', message: 'Unknown input.' };
      }
    }
  } catch (err) {
    return {
      ok: false,
      code: 'input_failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Human URL-bar navigation. Public-web uses the same egress policy as the
 * agent's `navigate` op. Preview-drive stays origin-pinned to the page the
 * agent already opened (loopback of that preview is allowed; leaving it is
 * not).
 */
export function navigateBrowserViewer(
  chatSessionId: string,
  url: string,
): Promise<BrowserViewerNavigateResult> {
  // Same ordered queue as viewer input while a demo is recording or draining.
  return browserDemoRecorder.recordNavigation(chatSessionId, () =>
    navigateBrowserViewerNow(chatSessionId, url),
  );
}

async function navigateBrowserViewerNow(
  chatSessionId: string,
  url: string,
): Promise<BrowserViewerNavigateResult> {
  const browserSessionId = resolveViewerRegistryId(chatSessionId);
  const session = browserSessionId ? getBrowserSession(browserSessionId) : undefined;
  if (!session) {
    return { ok: false, code: 'no_browser', message: 'The agent has not opened a browser yet.' };
  }
  if (isAgentDrivingBrowser(chatSessionId)) {
    return { ok: false, code: 'agent_busy', message: AGENT_BUSY_MESSAGE };
  }
  if (browserSessionId && browserScreencastSurfaceOf(browserSessionId) === 'script') {
    return { ok: false, code: 'refused', message: SCRIPT_NO_URL_BAR_MESSAGE };
  }
  const previewOrigins =
    browserSessionId && browserScreencastSurfaceOf(browserSessionId) === 'preview'
      ? previewAllowOrigins(session)
      : undefined;
  if (browserSessionId && browserScreencastSurfaceOf(browserSessionId) === 'preview') {
    if (!previewOrigins) {
      return {
        ok: false,
        code: 'refused',
        message: 'The preview has no page yet — wait for the agent to open one.',
      };
    }
    let destOrigin: string | null = null;
    try {
      destOrigin = new URL(url).origin;
    } catch {
      destOrigin = null;
    }
    if (!destOrigin || !previewOrigins.includes(destOrigin)) {
      return { ok: false, code: 'refused', message: PREVIEW_OFF_ORIGIN_HINT };
    }
  }
  const r = await browserNavigate(
    session,
    url,
    session.timeoutMs || DEFAULT_TIMEOUT_MS,
    previewOrigins ? { allowOrigins: previewOrigins } : undefined,
  );
  if (!r.ok) return { ok: false, code: 'refused', message: r.error ?? 'Navigation failed' };
  const landed = (r.data as { url?: string } | undefined)?.url ?? url;
  return { ok: true, url: landed };
}

function previewAllowOrigins(session: BrowserSession): string[] | undefined {
  const href = safeUrl(pageOf(session));
  if (!href) return undefined;
  try {
    return [new URL(href).origin];
  } catch {
    return undefined;
  }
}

browserDemoRecorder.configure({
  currentUrl: (chatSessionId) => {
    const id = resolveViewerRegistryId(chatSessionId);
    const session = id ? getBrowserSession(id) : undefined;
    return session ? safeUrl(pageOf(session)) : null;
  },
  isAgentDriving: isAgentDrivingBrowser,
});
// Agent op start/end are observation points for crediting URL changes.
subscribeBrowserToolOpActivity((ev) => {
  browserDemoRecorder.observeAgentActivity(chatSessionIdOfBrowserRegistryId(ev.id));
});

/** Test-only: drop every feed without touching Chromium. */
export async function __resetBrowserScreencastForTests(): Promise<void> {
  for (const router of Array.from(routers.values())) router.dispose();
  routers.clear();
  const all = Array.from(feeds.values());
  feeds.clear();
  await Promise.allSettled(all.map((f) => f.dispose()));
}
