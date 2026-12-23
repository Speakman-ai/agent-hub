/**
 * The Code view: a session's workbench (editor, debug browser and the shell
 * page drawing their toolbar and states) shown inside the main window, over a
 * rectangle the page reserves. The page's own session chat sits outside that
 * rectangle, so the workbench has no panel column.
 *
 * Sessions go through the shared lifecycle registry
 * (code-mode-sessions.ts): one code-server per folder, the auth cookie before
 * the editor loads, the per-session workspace file, the editor bridge and the
 * ship state and epic followers. This module supplies the registry's handle
 * for a hosted session and decides which one is attached: one at a time, the
 * others detached but running, at most `CODE_VIEW_MAX_LOADED` loaded, the
 * least recently shown closed first (through the unsaved files check).
 *
 * Editor commands for chat (composer inserts, tab focus, the chat toggle) goes to the main window's page as events, only
 * while that page is on the session's Hub.
 *
 * Electron lives behind `HostedWorkbench` and `CodeViewPage`, so this runs
 * under plain Node in tests.
 */
import type {
  CodeModeOpenTarget,
  CodeModeStatus,
  CodeModeSessionHandle,
} from './code-mode-sessions.js';
import { codeModeSessionKey } from './code-mode-sessions.js';
import type { CodeModeHub } from './code-mode-bridge.js';
import type { ComposerInsert, EditorPanelTarget } from './code-mode-editor-protocol.js';
import type { CodeModePane, KeyInput } from './code-mode-shortcuts.js';
import type { PanelTab } from '../shared/utils/editorNavigation.js';
import type { Rect } from './code-mode-layout.js';
import type { DebugBrowser } from './debug-browser.js';
import type { CaptureRecorder } from './debug-browser-capture.js';
import type { BrowserControl } from './debug-browser-control.js';
import type { BrowserDebugger } from './debug-browser-debugger.js';
import type { FrameMapper } from './debug-browser-frames.js';
import type { FlowRunSecrets } from './debug-browser-flows.js';
import { urlOrigin } from './remote-auth-scope.js';

/** Page to main: show a session's workbench in the main window. */
export const CODE_VIEW_SHOW_CHANNEL = 'code-view:show';
/** Page to main: the rectangle the workbench fills, in CSS pixels, or null to hide it. */
export const CODE_VIEW_RECT_CHANNEL = 'code-view:rect';
/** Page to main: close a session's workbench (asks about unsaved files). */
export const CODE_VIEW_CLOSE_CHANNEL = 'code-view:close';
/** Page to main: the current state, answered at once. */
export const CODE_VIEW_STATE_CHANNEL = 'code-view:state';
/** Page to main: still images of the workbench, for drawing it under the page's menus. */
export const CODE_VIEW_SNAPSHOT_CHANNEL = 'code-view:snapshot';
/** Acknowledged visibility swap after the page has painted snapshot images. */
export const CODE_VIEW_OVERLAY_CHANNEL = 'code-view:overlay';
export const CODE_VIEW_PAGE_FOCUS_CHANNEL = 'code-view:confirm-page-focus';
/** Page to main: open a worktree file in a loaded session's editor, at a line. */
export const CODE_VIEW_OPEN_FILE_CHANNEL = 'code-view:open-file';
/** Page to main: open an image from chat or an artifact in a loaded session's editor. */
export const CODE_VIEW_OPEN_IMAGE_CHANNEL = 'code-view:open-image';
/** Page to main: open a web address in a loaded session's Browser tab, such as its dev preview. */
export const CODE_VIEW_OPEN_URL_CHANNEL = 'code-view:open-url';
/** Page to main: show a loaded session's Browser tab, with an empty tab when it has none. */
export const CODE_VIEW_SHOW_BROWSER_CHANNEL = 'code-view:show-browser';
/** Page to main: show the live Agent browser in a session's Browser tab. */
export const CODE_VIEW_SHOW_AGENT_BROWSER_CHANNEL = 'code-view:show-agent-browser';
/** Page to main: reveal a loaded session's Agent changes view in its editor. */
export const CODE_VIEW_SHOW_CHANGES_CHANNEL = 'code-view:show-changes';
/** Page to main: search a loaded session's worktree files and symbols for the composer's `@` picker. */
export const CODE_VIEW_SEARCH_REFS_CHANNEL = 'code-view:search-refs';
/** Page to main: a loaded session's active editor file and selection, read now. */
export const CODE_VIEW_ACTIVE_REF_CHANNEL = 'code-view:active-ref';
/** Preload to main (sync): may this page use the Code view? */
export const CODE_VIEW_ALLOWED_CHANNEL = 'code-view:allowed';
/** Main to page: the state changed. */
export const CODE_VIEW_STATE_EVENT = 'code-view:state-changed';
/** Main to page: something from a hosted session's editor for the page. */
export const CODE_VIEW_EVENT = 'code-view:event';

/**
 * Whether a page call names a session loaded in the Code view, on the same
 * Hub. Main runs this after the sender and origin checks, so a page can reach
 * only its own Hub's sessions and only while their editor is loaded.
 */
export function isLoadedCodeViewSession(
  loaded: ReadonlyArray<{ hubUrl: string; sessionId: string }>,
  ref: { hubUrl: string; sessionId: string },
): boolean {
  const origin = (url: string): string | null => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };
  const want = origin(ref.hubUrl);
  return !!want && loaded.some((s) => s.sessionId === ref.sessionId && origin(s.hubUrl) === want);
}

/** Sessions kept loaded in the main window; the least recently shown beyond it is closed. */
export const CODE_VIEW_MAX_LOADED = 4;

export interface CodeViewSessionRef {
  hubUrl: string;
  projectId: string;
  sessionId: string;
}

export type CodeViewSessionState = CodeViewSessionRef & { status: CodeModeStatus };

export interface CodeViewState {
  /** The session the Code view shows (or is opening); null when none. */
  shown: CodeViewSessionState | null;
  /** The workbench is on screen: a session is shown and the page set a rectangle. */
  visible: boolean;
  /** Every loaded session of the page's Hub, most recently shown first. */
  loaded: CodeViewSessionState[];
}

/** What the page receives for a hosted session's editor. */
export type CodeViewPageEvent =
  | (CodeViewSessionRef & { type: 'insertIntoComposer'; insert: ComposerInsert })
  | (CodeViewSessionRef & { type: 'focusPanelTab'; tab: PanelTab; target?: EditorPanelTarget })
  | (CodeViewSessionRef & { type: 'toggleChat' });

/** One still image of the workbench, placed in the page's CSS pixels. */
export type CodeViewSnapshotPart = Rect & { dataUrl: string; frame?: Rect };

/** The Electron side of one hosted session (code-view-workbench.ts). */
export interface HostedWorkbench {
  /** Put the workbench into the main window. */
  attach(): void;
  /** Take it out; everything in it keeps running. */
  detach(): void;
  /** Its place in the main window's content area; null hides it. */
  setBounds(bounds: Rect | null): void;
  showStatus(status: CodeModeStatus): void;
  setCookie(origin: string, cookie: { name: string; value: string }): Promise<void>;
  loadEditor(url: string): Promise<void>;
  onRetry(listener: () => void): void;
  switchFocus(): void;
  pageKey?(event: { preventDefault(): void }, input: KeyInput): void;
  /** Toggle the Browser tab, or show/hide it when `show` is given. */
  toggleBrowser(show?: boolean): void;
  /** Show the live Agent browser in the Browser tab; `auto` at most once an agent turn. */
  showAgentBrowser?(auto: boolean): { ok: true } | { ok: false; message: string };
  /** The agent acts on a debug browser page: bring the Browser tab forward on it, once a turn. */
  revealForAgent?(tabId: number | null): void;
  /** The agent's interaction with the session started. */
  agentTurnStarted?(): void;
  /** Reveal the editor's Agent changes view. */
  showChanges?(): void;
  openInBrowser(
    url: string,
    opts?: { newTab?: boolean; focus?: boolean },
  ): { ok: true } | { ok: false; message: string };
  debugBrowser(): DebugBrowser | null;
  browserCapture(): CaptureRecorder | null;
  browserControl(): BrowserControl | null;
  browserDebugger(): BrowserDebugger | null;
  flowSecrets(): FlowRunSecrets | null;
  browserFrames(): FrameMapper | null;
  pane(): CodeModePane | null;
  focusEditorView(): void;
  /** Images of what is on screen, in window content coordinates relative to the workbench. */
  snapshot(): Promise<CodeViewSnapshotPart[]>;
  restoreOverlayFocus(): void;
  confirmPageFocus(): void;
  prepareClose?(): Promise<void>;
  dispose(): void;
}

/** What a hosted session asks of the main window around it. */
export interface HostedWorkbenchEvents {
  insertIntoComposer(insert: ComposerInsert): { ok: true } | { ok: false; message: string };
  togglePanel(): void;
  close(): void;
  /** Keyboard focus to the page's chat; false when the page cannot take it. */
  focusChat(): boolean;
  shortcutsAllowed?(): boolean;
}

/** The main window's page, as the host sees it. */
export interface CodeViewPage {
  /** False while there is no main window. */
  alive(): boolean;
  /** The main window's content area, in window coordinates. */
  contentSize(): { width: number; height: number };
  /** The page's origin, to match events to the session's Hub. */
  origin(): string | null;
  /** CSS pixels to window content coordinates. */
  zoomFactor(): number;
  isFocused(): boolean;
  /** Bring the main window forward. */
  focus(): void;
  send(channel: string, payload: unknown): void;
}

export interface CodeViewHostDeps {
  createWorkbench(opts: {
    sessionId: string;
    hubUrl: string;
    projectId: string;
    hub: CodeModeHub;
    folder?: string;
    events: HostedWorkbenchEvents;
  }): HostedWorkbench;
  /** The registry's open, which calls `createHandle` for a session it has no entry for. */
  open(target: CodeModeOpenTarget): Promise<{ ok: true } | { ok: false; error: string }>;
  page: CodeViewPage;
  /** One dialog about unsaved files in `sessionIds`; resolves true when they may close. */
  confirmClose?(sessionIds: () => string[]): Promise<boolean>;
  /**
   * The session on screen in the main window, whether it is visible, or
   * whether its editor is ready changed (the macOS menu acts on that session).
   */
  onActiveChange?(): void;
  maxLoaded?: number;
  log?: (message: string) => void;
}

/** The page's rectangle in window content coordinates: CSS pixels times the page zoom. */
export function codeViewBounds(rect: Rect, zoomFactor: number): Rect {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const x = Math.round(rect.x * zoom);
  const y = Math.round(rect.y * zoom);
  return {
    x,
    y,
    width: Math.max(0, Math.round((rect.x + rect.width) * zoom) - x),
    height: Math.max(0, Math.round((rect.y + rect.height) * zoom) - y),
  };
}

/** A rectangle from the page: finite, non-negative size, or null; anything else is refused. */
export function parseCodeViewRect(raw: unknown): { ok: true; rect: Rect | null } | { ok: false } {
  if (raw === null) return { ok: true, rect: null };
  if (!raw || typeof raw !== 'object') return { ok: false };
  const r = raw as Record<string, unknown>;
  const nums = [r.x, r.y, r.width, r.height];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100_000)) {
    return { ok: false };
  }
  const [x, y, width, height] = nums as number[];
  if (width < 0 || height < 0) return { ok: false };
  return { ok: true, rect: { x, y, width, height } };
}

/**
 * Whether an IPC sender may use the Code view: only the main window's own
 * page, and only while it may open Code mode (a configured remote Hub or the
 * app's local UI). A Code mode panel, another app window, the editor and the
 * debug browser's pages never pass.
 */
export function codeViewSenderAllowed(params: {
  supported: boolean;
  isMainWindowPage: boolean;
  isPanel: boolean;
  mayOpenCodeMode: boolean;
}): boolean {
  return params.supported && params.isMainWindowPage && !params.isPanel && params.mayOpenCodeMode;
}

type OpenResult = { ok: true } | { ok: false; error: string };

const CLOSED: OpenResult = { ok: false, error: 'The Code view for this session was closed.' };

/**
 * How a close ended: `closed`; `kept` by the person (unsaved files); or
 * `skipped` because the eviction that started it was no longer needed.
 */
type CloseOutcome = 'closed' | 'kept' | 'skipped';

interface Opening {
  key: string;
  /** Closed (or the page left) before the open finished. */
  cancelled: boolean;
  promise: Promise<OpenResult>;
  /**
   * Its place under the limit. A cancelled open gives its place up, so
   * asking for it again takes a new reservation, which replaces this one.
   */
  reservation: Promise<string | null>;
}

interface Slot {
  key: string;
  ref: CodeViewSessionRef;
  wb: HostedWorkbench;
  status: CodeModeStatus;
  lastShown: number;
  disposed: boolean;
  closing: Promise<CloseOutcome> | null;
  closedListeners: Array<() => void>;
  focusListeners: Array<() => void>;
  guard: { needed(): boolean; confirm(): Promise<boolean> } | null;
}

export function createCodeViewHost(deps: CodeViewHostDeps) {
  const log = deps.log ?? (() => {});
  const maxLoaded = deps.maxLoaded ?? CODE_VIEW_MAX_LOADED;
  const slots = new Map<string, Slot>();
  // The session the page last asked for, shown or still opening. Only the page
  // (show, close, navigating) and a person's action in an editor change it;
  // a session brought forward for a moment (Save As while it closes) never
  // does, so the page's request is what comes back.
  let requested: { key: string; ref: CodeViewSessionRef } | null = null;
  // Reservations run one at a time, each against the state the last one left.
  let reservations: Promise<unknown> = Promise.resolve();
  // One record per session still opening (no slot yet). Every rule about an
  // open in progress reads it: repeated shows join it, it holds one place
  // against the limit, a close cancels it, and its focus waits while another
  // session is asked for.
  const opening = new Map<string, Opening>();
  // Why the session the page asked for did not open, until it is asked for again.
  const failed = new Map<string, CodeModeStatus>();
  let attached: Slot | null = null;
  // What `onActiveChange` last reported.
  let lastActive: string | null = null;
  // Sessions the person answered for in the main window close under way.
  let mainCloseAcked: Set<Slot> | null = null;
  // A session shown over the whole window for its Save As while it cannot be
  // shown in the page's rectangle (hidden, or the page is on another Hub).
  let reveal: Slot | null = null;
  // Saves with an editor on screen, one at a time.
  let saves: Promise<unknown> = Promise.resolve();
  let rect: Rect | null = null;
  let overlayHidden = false;
  let pageShortcutsBlocked = false;
  let captured: Slot | null = null;
  let clock = 0;

  const live = (slot: Slot | null | undefined): slot is Slot => !!slot && !slot.disposed;

  async function captureStills(hold: boolean): Promise<CodeViewSnapshotPart[]> {
    if (
      !live(attached) ||
      !rect ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      !pageOnHub(attached.ref.hubUrl)
    )
      return [];
    const at = rect;
    const zoom = deps.page.zoomFactor() || 1;
    const slot = attached;
    if (hold) captured = slot;
    const parts = await slot.wb.snapshot();
    if (
      attached !== slot ||
      (hold && captured !== slot) ||
      !live(slot) ||
      !rect ||
      !pageOnHub(slot.ref.hubUrl)
    )
      return [];
    // Divider movement and zoom can change geometry while capture is pending.
    // Keep the successful still for this hold, fitted to the current slot;
    // only leaving the view/session invalidates it, not a layout update.
    const currentRect = rect;
    const scaleX = currentRect.width / at.width / zoom;
    const scaleY = currentRect.height / at.height / zoom;
    return parts.map((p) => ({
      x: currentRect.x + p.x * scaleX,
      y: currentRect.y + p.y * scaleY,
      width: p.width * scaleX,
      height: p.height * scaleY,
      dataUrl: p.dataUrl,
      // Carry the exact coordinate frame across IPC: the page may have sent
      // another rectangle before this response reaches it.
      frame: { ...currentRect },
    }));
  }

  function pageOnHub(hubUrl: string): boolean {
    const origin = urlOrigin(deps.page.origin());
    return deps.page.alive() && !!origin && origin === urlOrigin(hubUrl);
  }

  function statusOf(key: string): CodeModeStatus {
    const slot = slots.get(key);
    if (live(slot)) return slot.status;
    return failed.get(key) ?? { state: 'resolving' };
  }

  function state(): CodeViewState {
    // What is on screen wins; otherwise the session the page is waiting for.
    const onScreen = live(attached) && pageOnHub(attached.ref.hubUrl) ? attached : null;
    const shown = onScreen ?? (requested && pageOnHub(requested.ref.hubUrl) ? requested : null);
    return {
      shown: shown ? { ...shown.ref, status: statusOf(shown.key) } : null,
      visible: !overlayHidden && !!onScreen && (!!rect || onScreen === reveal),
      loaded: [...slots.values()]
        .filter((s) => live(s) && pageOnHub(s.ref.hubUrl))
        .sort((a, b) => b.lastShown - a.lastShown)
        .map((s) => ({ ...s.ref, status: s.status })),
    };
  }

  /**
   * After any change: place the views for the state as it is now, then tell
   * the page. Placing here, not at each change, keeps the screen and the
   * reported state from drifting apart.
   */
  function emit() {
    applyBounds();
    const now = state();
    if (deps.page.alive()) deps.page.send(CODE_VIEW_STATE_EVENT, now);
    // Everything that follows the session on screen hears it from here, as the page does.
    const active = live(attached)
      ? `${attached.key}\n${now.visible}\n${attached.status.state}`
      : requested && rect
        ? `${requested.key}\nloading`
        : null;
    if (active !== lastActive) {
      lastActive = active;
      deps.onActiveChange?.();
    }
  }

  function applyBounds() {
    if (!live(attached)) return;
    if (overlayHidden) {
      attached.wb.setBounds(null);
      return;
    }
    // A Save As uses the page's rectangle while it can, and the whole window
    // while it cannot (hidden, or the page on another Hub), decided each time
    // the views are placed.
    if (attached === reveal && !(rect && pageOnHub(attached.ref.hubUrl))) {
      const { width, height } = deps.page.contentSize();
      attached.wb.setBounds({ x: 0, y: 0, width, height });
      return;
    }
    attached.wb.setBounds(rect ? codeViewBounds(rect, deps.page.zoomFactor()) : null);
  }

  function sendToPage(slot: Slot, event: CodeViewPageEvent): boolean {
    if (!pageOnHub(slot.ref.hubUrl)) return false;
    deps.page.send(CODE_VIEW_EVENT, event);
    return true;
  }

  /**
   * Attach `slot` in place of the one shown. `byRequest`: the page or a
   * person's action in the editor asked for it, so it becomes the page's
   * request, unless the page is still waiting for another session to open or
   * this one is closing (it only comes forward for its Save As).
   */
  function present(slot: Slot, byRequest: boolean): boolean {
    // The rectangle belongs to the page on screen; another Hub's session never goes into it.
    if (!live(slot) || !pageOnHub(slot.ref.hubUrl)) return false;
    // A Save As over the whole window keeps the screen until it is done.
    if (reveal && reveal !== slot) return false;
    const waiting = !!requested && requested.key !== slot.key && opening.has(requested.key);
    if (byRequest && !waiting && !slot.closing) requested = { key: slot.key, ref: slot.ref };
    failed.delete(slot.key);
    slot.lastShown = ++clock;
    if (attached !== slot) {
      if (live(attached)) attached.wb.detach();
      attached = slot;
      slot.wb.attach();
    }
    applyBounds();
    emit();
    if (deps.page.isFocused()) for (const l of slot.focusListeners) l();
    return true;
  }

  /**
   * Make room for a session before it opens: close the least recently shown
   * ones while the distinct sessions loaded or opening (the one asking among
   * them) exceed the limit. Null when there is room; otherwise why the open
   * must not go ahead (the person kept a session with unsaved files, or
   * nothing can close).
   */
  function reserve(record: Opening): Promise<string | null> {
    const turn = reservations.then(() => reserveNow(record));
    reservations = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Distinct sessions that need a place: loaded ones and opens still wanted.
   * A cancelled open (closed, or its page left) needs none.
   */
  function demand(): number {
    const keys = new Set([...slots.values()].filter(live).map((s) => s.key));
    for (const open of opening.values()) if (!open.cancelled) keys.add(open.key);
    return keys.size;
  }

  /**
   * One open's reservation. Everything it reads can change while it waits
   * (its queue turn, a close question), so the demand and its own open are
   * checked again before each close, and once more before a close finishes.
   */
  async function reserveNow(record: Opening): Promise<string | null> {
    // Sessions the person kept open while this reservation waited: never asked about again in it.
    const kept = new Set<Slot>();
    const needed = () => !record.cancelled && demand() > maxLoaded;
    for (;;) {
      if (!needed()) return null;
      const loaded = [...slots.values()].filter(live);
      // A close already asking (the person's own, say) may make the room: wait for it first.
      const asking = loaded.find((s) => s.closing);
      if (asking) {
        if ((await asking.closing) === 'kept') kept.add(asking);
        continue;
      }
      const oldest = loaded
        .filter((s) => !opening.has(s.key) && !kept.has(s))
        .sort((a, b) => a.lastShown - b.lastShown)[0];
      if (!oldest) return `${maxLoaded} sessions are already open in the Code view.`;
      log(`[code-view] ${oldest.ref.sessionId}: closing, ${loaded.length} sessions loaded`);
      if ((await closeSlot(oldest, needed)) === 'kept') {
        return `${maxLoaded} sessions are open in the Code view and one has unsaved files. Close a session, then try again.`;
      }
    }
  }

  let mainClosing = false;

  let mainPreparation: Promise<Slot[]> | undefined;

  function prepareMainClose() {
    if (mainPreparation) return mainPreparation;
    mainClosing = true;
    for (const open of opening.values()) open.cancelled = true;
    const prepared = [...slots.values()].filter(live);
    mainPreparation = Promise.all(prepared.map((s) => s.wb.prepareClose?.()))
      .then(() => prepared)
      .catch((err: unknown) => {
        mainPreparation = undefined;
        mainClosing = false;
        throw err;
      });
    return mainPreparation;
  }

  function dispose(slot: Slot) {
    if (slot.disposed) return;
    slot.disposed = true;
    if (reveal === slot) reveal = null;
    if (attached === slot) {
      slot.wb.detach();
      attached = null;
    }
    if (requested?.key === slot.key) requested = null;
    slots.delete(slot.key);
    slot.wb.dispose();
    for (const l of slot.closedListeners) l();
    // Something else was on screen for a moment (Save As while closing): the page's request comes back.
    const back = requested ? slots.get(requested.key) : undefined;
    if (!live(attached) && live(back)) present(back, false);
    else emit();
  }

  /**
   * Close through the unsaved files check. `stillNeeded` (an eviction's) is
   * asked before the check and again after it: when the room is no longer
   * needed the session stays.
   */
  function closeSlot(slot: Slot, stillNeeded: () => boolean = () => true): Promise<CloseOutcome> {
    if (!live(slot)) return Promise.resolve('closed');
    if (slot.closing) return slot.closing;
    if (!stillNeeded()) return Promise.resolve('skipped');
    // Marked closing before the guard runs, so a Save As bringing it forward
    // never takes over the page's request.
    let settle!: (outcome: CloseOutcome) => void;
    const closing = new Promise<CloseOutcome>((r) => (settle = r));
    slot.closing = closing;
    void (async (): Promise<CloseOutcome> => {
      if (slot.guard?.needed()) {
        const ok = await slot.guard.confirm().catch(() => false);
        if (!ok) return 'kept';
      }
      if (!stillNeeded()) return 'skipped';
      await slot.wb.prepareClose?.();
      dispose(slot);
      return 'closed';
    })()
      .catch((): CloseOutcome => 'kept')
      .then((outcome) => {
        slot.closing = null;
        settle(outcome);
      });
    return closing;
  }

  /** A close the person asked for: one that joined an eviction no longer needed is run again. */
  async function closeByRequest(slot: Slot): Promise<boolean> {
    let outcome = await closeSlot(slot);
    if (outcome === 'skipped') outcome = await closeSlot(slot);
    return outcome !== 'kept';
  }

  /** Run one session's open: room first, then the registry; a cancel closes what it made. */
  /** The open's latest reservation, waiting again if a new one replaced it meanwhile. */
  async function granted(record: Opening): Promise<string | null> {
    for (;;) {
      const current = record.reservation;
      const refused = await current;
      if (record.reservation === current) return refused;
    }
  }

  async function runOpen(
    record: Opening,
    target: CodeViewSessionRef & { hub: CodeModeHub },
  ): Promise<OpenResult> {
    const { key } = record;
    const fail = (error: string): OpenResult => {
      if (requested?.key === key) failed.set(key, { state: 'error', message: error });
      emit();
      return { ok: false, error };
    };
    // Closed while it was opening: close what the open made, which stops its editor.
    const discard = () => {
      const made = slots.get(key);
      if (live(made)) dispose(made);
    };
    try {
      const refused = await granted(record);
      if (record.cancelled) return CLOSED;
      if (refused) return fail(refused);
      const result = await deps.open({ ...target, waitForEditor: true });
      if (record.cancelled) {
        discard();
        emit();
        return CLOSED;
      }
      if (!result.ok) return fail(result.error);
      // Asked for again after a cancel during the open: that request's reservation decides.
      const again = await granted(record);
      if (record.cancelled || again) {
        discard();
        return record.cancelled ? (emit(), CLOSED) : fail(again!);
      }
      // The registry's focus during the open is ignored; the page's latest request decides.
      const made = slots.get(key);
      if (requested?.key === key && live(made)) present(made, true);
      return result;
    } finally {
      if (opening.get(key) === record) opening.delete(key);
    }
  }

  /**
   * Bring `slot` forward for its Save As and return the release that puts
   * the screen back. Only `saveInView` calls it, one save at a time.
   */
  function revealNow(slot: Slot): () => void {
    // Every Save As goes through the same record, so the same release undoes it.
    reveal = slot;
    if (attached !== slot) {
      if (live(attached)) attached.wb.detach();
      attached = slot;
      slot.wb.attach();
    }
    applyBounds();
    emit();
    deps.page.focus();
    slot.wb.focusEditorView();
    return () => {
      if (reveal !== slot) return;
      reveal = null;
      if (attached === slot) {
        slot.wb.detach();
        attached = null;
      }
      // Back to what the page asks for now (it may have changed during the save).
      const back = requested ? slots.get(requested.key) : undefined;
      if (live(back) && present(back, false)) return;
      applyBounds();
      emit();
    };
  }

  /** The registry's handle for a session hosted in the main window. */
  function createHandle(opts: {
    sessionId: string;
    hubUrl: string;
    projectId: string;
    hub: CodeModeHub;
    folder?: string;
  }): CodeModeSessionHandle {
    const key = codeModeSessionKey(opts.hubUrl, opts.sessionId);
    const ref = { hubUrl: opts.hubUrl, projectId: opts.projectId, sessionId: opts.sessionId };
    // Set below, before anything can call the events.
    let slot!: Slot;
    const wb = deps.createWorkbench({
      ...opts,
      events: {
        insertIntoComposer: (insert) => handle.insertIntoComposer(insert),
        togglePanel: () => handle.togglePanel(),
        close: () => handle.close(),
        shortcutsAllowed: () =>
          live(slot) &&
          attached === slot &&
          !!rect &&
          !overlayHidden &&
          !pageShortcutsBlocked &&
          !captured &&
          pageOnHub(ref.hubUrl),
        focusChat: () => {
          if (!sendToPage(slot, { ...ref, type: 'focusPanelTab', tab: 'chat' })) return false;
          deps.page.focus();
          return true;
        },
      },
    });
    slot = {
      key,
      ref,
      wb,
      status: { state: 'resolving' },
      lastShown: ++clock,
      disposed: false,
      closing: null,
      closedListeners: [],
      focusListeners: [],
      guard: null,
    };
    const previous = slots.get(key);
    if (live(previous)) dispose(previous);
    slots.set(key, slot);

    const shown = () => live(slot) && attached === slot && !!rect;
    const handle: CodeModeSessionHandle = {
      focus() {
        if (!live(slot)) return;
        // While it opens, its open presents it if the page still asks for it.
        if (opening.has(key)) return;
        if (present(slot, true)) deps.page.focus();
      },
      isDestroyed: () => !live(slot),
      isFocused: () => shown() && deps.page.isFocused(),
      onClosed: (listener) => slot.closedListeners.push(listener),
      onFocused: (listener) => slot.focusListeners.push(listener),
      onRetry: (listener) => wb.onRetry(listener),
      showStatus(status) {
        if (!live(slot)) return;
        slot.status = status;
        wb.showStatus(status);
        if (slots.get(key) === slot) emit();
      },
      setCookie: (origin, cookie) => wb.setCookie(origin, cookie),
      loadEditor: (url) => wb.loadEditor(url),
      togglePanel() {
        if (live(slot)) sendToPage(slot, { ...ref, type: 'toggleChat' });
      },
      switchFocus: () => wb.switchFocus(),
      toggleBrowser: (show) => wb.toggleBrowser(show),
      showAgentBrowser: (auto) =>
        live(slot) && wb.showAgentBrowser
          ? wb.showAgentBrowser(auto)
          : { ok: false, message: 'The Code view is closed.' },
      revealForAgent(tabId) {
        if (live(slot)) wb.revealForAgent?.(tabId);
      },
      agentTurnStarted() {
        if (live(slot)) wb.agentTurnStarted?.();
      },
      showChanges() {
        if (live(slot)) wb.showChanges?.();
      },
      openInBrowser: (url, o) =>
        live(slot) ? wb.openInBrowser(url, o) : { ok: false, message: 'The Code view is closed.' },
      debugBrowser: () => (live(slot) ? wb.debugBrowser() : null),
      browserCapture: () => (live(slot) ? wb.browserCapture() : null),
      browserControl: () => (live(slot) ? wb.browserControl() : null),
      browserDebugger: () => (live(slot) ? wb.browserDebugger() : null),
      flowSecrets: () => (live(slot) ? wb.flowSecrets() : null),
      browserFrames: () => (live(slot) ? wb.browserFrames() : null),
      focusedPane: () => (shown() && deps.page.isFocused() ? wb.pane() : null),
      setCloseGuard(guard) {
        slot.guard = guard;
      },
      focusPanelTab(tab, target) {
        if (!present(slot, true)) return;
        sendToPage(slot, { ...ref, type: 'focusPanelTab', tab, ...(target ? { target } : {}) });
        deps.page.focus();
      },
      focusEditor() {
        if (!present(slot, true)) return;
        deps.page.focus();
        wb.focusEditorView();
      },
      insertIntoComposer(insert) {
        if (!live(slot)) return { ok: false, message: 'The Code view is closed.' };
        if (!pageOnHub(ref.hubUrl)) {
          return {
            ok: false,
            message: 'The Agent Hub window is not showing this session. Open it, then send again.',
          };
        }
        present(slot, true);
        sendToPage(slot, { ...ref, type: 'insertIntoComposer', insert });
        deps.page.focus();
        return { ok: true };
      },
      close() {
        void closeByRequest(slot);
      },
    };
    emit();
    return handle;
  }

  return {
    createHandle,

    /** Show a session, starting its editor or reusing the running one. */
    async show(
      target: CodeViewSessionRef & { hub: CodeModeHub },
    ): Promise<{ ok: true } | { ok: false; error: string }> {
      if (mainClosing) return { ok: false, error: 'The main window is closing.' };
      const key = codeModeSessionKey(target.hubUrl, target.sessionId);
      const ref = {
        hubUrl: target.hubUrl,
        projectId: target.projectId,
        sessionId: target.sessionId,
      };
      requested = { key, ref };
      const slot = slots.get(key);
      if (live(slot) && !opening.has(key)) {
        present(slot, true);
        return { ok: true };
      }
      failed.delete(key);
      // Nothing of the session is ready: take the last one off screen meanwhile.
      if (live(attached) && attached !== reveal) {
        attached.wb.detach();
        attached = null;
      }
      emit();
      const joined = opening.get(key);
      if (joined) {
        // Asked for again: the same open. After a cancel it had given up its
        // place, so it reserves one again before it may be shown.
        if (joined.cancelled) {
          joined.cancelled = false;
          joined.reservation = reserve(joined);
        }
        return joined.promise;
      }
      const record: Opening = {
        key,
        cancelled: false,
        promise: Promise.resolve(CLOSED),
        reservation: Promise.resolve(null),
      };
      // Registered before the open runs, so its reservation counts it.
      opening.set(key, record);
      record.reservation = reserve(record);
      record.promise = runOpen(record, target);
      return record.promise;
    },

    /** The page's rectangle for the workbench in CSS pixels; null hides it and stops nothing. */
    setRect(next: Rect | null) {
      rect = next;
      if (!next) {
        overlayHidden = false;
        captured = null;
      }
      applyBounds();
      emit();
    },

    /** The renderer finished a page interaction without opening an overlay. */
    confirmPageFocus() {
      if (!overlayHidden && !captured && live(attached) && pageOnHub(attached.ref.hubUrl)) {
        attached.wb.confirmPageFocus();
      }
    },

    /** Keep bounds while hidden. Restore focus only to the captured session,
     * after its views are visible, and never on a different page/session. */
    setOverlayHidden(hidden: boolean) {
      const wasHidden = overlayHidden;
      overlayHidden = hidden && !!rect;
      applyBounds();
      if (!hidden) {
        if (
          wasHidden &&
          rect &&
          live(captured) &&
          attached === captured &&
          pageOnHub(captured.ref.hubUrl) &&
          deps.page.isFocused()
        ) {
          captured.wb.restoreOverlayFocus();
        }
        captured = null;
      }
      emit();
    },

    /** Window resize, page zoom or display change: place the workbench again. */
    refreshBounds() {
      applyBounds();
    },

    /**
     * Run `save` (the editor's Save All, which opens Save As for new files)
     * with the session's editor forward where the person can use it: in the
     * page's rectangle when it can, otherwise over the whole window (Code view
     * hidden, or the page on another Hub), and the screen put back after.
     * Saves run one at a time, each with its own editor on screen, however
     * many sessions are saved at once. Null when the session has no hosted
     * workbench.
     */
    saveInView<T>(sessionId: string, save: () => Promise<T>): Promise<T> | null {
      const find = () => [...slots.values()].find((s) => live(s) && s.ref.sessionId === sessionId);
      if (!find()) return null;
      const run = saves.then(async () => {
        // Looked up again at its turn: it may have closed while waiting.
        const slot = find();
        const release = slot ? revealNow(slot) : () => {};
        try {
          return await save();
        } finally {
          release();
        }
      });
      saves = run.catch(() => undefined);
      return run;
    },

    /** Close a session's workbench; false when the person kept it for unsaved files. */
    async close(target: CodeViewSessionRef): Promise<boolean> {
      const key = codeModeSessionKey(target.hubUrl, target.sessionId);
      const slot = slots.get(key);
      if (!live(slot)) {
        const open = opening.get(key);
        if (open) open.cancelled = true;
        if (requested?.key === key) requested = null;
        failed.delete(key);
        emit();
        return true;
      }
      return closeByRequest(slot);
    },

    state,
    /** Logical Code view, including a workbench temporarily covered by a popup. */
    activeSession() {
      const ref = live(attached) ? attached.ref : requested?.ref;
      return ref && rect && pageOnHub(ref.hubUrl) ? ref.sessionId : null;
    },
    shortcutsBlocked: () => pageShortcutsBlocked || overlayHidden || !!captured,
    setShortcutsBlocked(blocked: boolean) {
      pageShortcutsBlocked = blocked;
    },
    pageKey(event: { preventDefault(): void }, input: KeyInput) {
      if (
        live(attached) &&
        rect &&
        !pageShortcutsBlocked &&
        !overlayHidden &&
        !captured &&
        pageOnHub(attached.ref.hubUrl)
      ) {
        attached.wb.pageKey?.(event, input);
      }
    },

    /** Still images of the shown workbench, in the page's CSS pixels. Holds
     * the workbench for the overlay swap that follows. */
    snapshot: () => captureStills(true),

    /** The same images for a screenshot of the window, without a hold. Empty
     * while an overlay hides the workbench: the page then paints its own stills. */
    stills: (): Promise<CodeViewSnapshotPart[]> =>
      overlayHidden ? Promise.resolve([]) : captureStills(false),

    /** The page navigated: nothing is shown until it asks again; sessions stay loaded. */
    pageNavigated() {
      pageShortcutsBlocked = false;
      overlayHidden = false;
      captured = null;
      // Opens the previous page asked for are its own; they stop.
      for (const open of opening.values()) open.cancelled = true;
      failed.clear();
      // A Save As over the whole window stays until its save is done.
      if (live(attached) && attached !== reveal) attached.wb.detach();
      attached = reveal;
      requested = null;
      rect = null;
      emit();
    },

    /** The main window came to the front. */
    pageFocused() {
      if (live(attached) && rect) for (const l of attached.focusListeners) l();
    },

    /** Whether closing must check unsaved files or finish layout persistence. */
    closeNeeded(): boolean {
      return [...slots.values()].some(
        (s) => live(s) && (!!s.guard?.needed() || !!s.wb.prepareClose) && !mainCloseAcked?.has(s),
      );
    },

    /** After quit/update has confirmed unsaved files, flush while servers still run. */
    async prepareQuit(): Promise<void> {
      mainCloseAcked = new Set(await prepareMainClose());
    },

    /** Ask once about unsaved files in every loaded session; true when the window may close. */
    async confirmMainClose(): Promise<boolean> {
      // Asks again until no loaded session needs asking: one that became
      // ready while a dialog was open is asked about in the next round, so
      // true always means every loaded session was checked. The answers
      // belong to this close attempt only: no session's own check changes,
      // and a Cancel in any round drops them all.
      if (!deps.confirmClose) {
        mainCloseAcked = new Set(await prepareMainClose());
        return true;
      }
      const acked = mainCloseAcked ?? new Set<Slot>();
      for (;;) {
        const asked = new Set<Slot>();
        const asking = () => {
          const now = [...slots.values()].filter(
            (s) => live(s) && !!s.guard?.needed() && !acked.has(s),
          );
          for (const s of now) asked.add(s);
          return now.map((s) => s.ref.sessionId);
        };
        if (asking().length === 0) {
          for (const slot of await prepareMainClose()) acked.add(slot);
          mainCloseAcked = acked;
          return true;
        }
        const ok = await deps.confirmClose(asking).catch(() => false);
        if (!ok) {
          mainCloseAcked = null;
          return false;
        }
        for (const s of asked) acked.add(s);
      }
    },

    /** The main window is gone: its views went with it. */
    mainWindowClosed() {
      mainClosing = false;
      mainPreparation = undefined;
      pageShortcutsBlocked = false;
      for (const slot of [...slots.values()]) dispose(slot);
      attached = null;
      reveal = null;
      mainCloseAcked = null;
      requested = null;
      rect = null;
      for (const open of opening.values()) open.cancelled = true;
      failed.clear();
    },
  };
}

export type CodeViewHost = ReturnType<typeof createCodeViewHost>;

/**
 * The main window's `close` handler: with a loaded session that may hold
 * unsaved files, the close waits for one question about all of them. The
 * check is synchronous when no unsaved-files or persistence work remains.
 */
export function createMainWindowCloseGuard(deps: {
  needed(): boolean;
  confirm(): Promise<boolean>;
  /** Close the window again once allowed. */
  close(): void;
}) {
  let allowed = false;
  let asking = false;
  return (event: { preventDefault(): void }) => {
    if (allowed || !deps.needed()) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    void deps
      .confirm()
      .catch(() => false)
      .then((ok) => {
        asking = false;
        if (!ok) return;
        // The answer covers what was asked; anything that needs asking now
        // (ready during the dialog) holds the close for another round.
        if (!deps.needed()) allowed = true;
        deps.close();
      });
  };
}
