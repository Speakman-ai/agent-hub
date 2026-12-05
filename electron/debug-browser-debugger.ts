/**
 * The agent's JavaScript debugger on a Code mode window's debug browser (op
 * definitions in shared/utils/devtoolsDebugger.ts). It uses the recorder's
 * own DevTools protocol client (`capture.command`); the local server checked
 * the site policy and approvals before an op reaches here.
 *
 * The Debugger domain is turned on for a tab at its first debugger op and
 * off again once no breakpoint is set, exceptions do not pause and nothing
 * is paused, so pages the agent never debugs pay nothing for it.
 *
 * A paused page is never left frozen. Main resumes it:
 * - when the pause timeout fires (`nextAutoResumeAt`: each debugger op of the
 *   agent on the paused tab restarts it, within a hard maximum);
 * - when the agent's interaction ends (`turnEnded`, on the server's agent
 *   idle message, after the ReAct actions ran), and at once when the page
 *   pauses while no turn of the agent runs;
 * - when the person presses Resume or Reset in the Browser view;
 * - when the tab closes or the window closes (`dispose`);
 * - when the protocol connection drops or DevTools takes over the tab:
 *   Chromium resumes a page whose debugging client goes away.
 * The agent reads what happened in its next observation.
 *
 * Breakpoints and pause on exceptions are removed when the agent's turn
 * ends unless set with `keep`. Library code (node_modules, ignore-listed
 * sources, scripts with no source in the worktree) is skipped when stepping
 * unless the agent turns that off.
 *
 * Scope values are what the page holds in memory: values of secret-looking
 * names are masked unless the person turned masking off for the site.
 */
import { promises as fsp } from 'fs';
import {
  DEBUGGER_CONTEXT_LINES,
  DEBUGGER_MAX_BREAKPOINTS,
  DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
  DEBUGGER_VALUE_CHARS,
  debuggerBadgeText,
  devtoolsDebuggerActionKind,
  isSecretVariableName,
  describeBreakpoint,
  frameWhere,
  logpointCondition,
  nextAutoResumeAt,
  remoteObjectText,
  type DebugBreakpointInfo,
  type DebugFrameInfo,
  type DebugLocation,
  type DebugPausedInfo,
  type DebugScopeInfo,
  type DebugSourceLocation,
  type DebugVar,
  type DebuggerSettings,
  type DevtoolsDebuggerAction,
  type DevtoolsDebuggerData,
  type PauseOnExceptionsState,
} from '../shared/utils/devtoolsDebugger.js';
import type {
  DevtoolsEvaluateError,
  DevtoolsEvaluateValue,
} from '../shared/utils/devtoolsControl.js';
import {
  webOriginOf,
  type DevtoolsErrorCode,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../shared/utils/devtoolsTool.js';
import { MASK, captureSiteOf } from '../shared/utils/devtoolsCapture.js';
import type { CaptureAttachState } from '../shared/utils/devtoolsCapture.js';
import { decodeDataUrl } from '../shared/utils/sourceMap.js';
import {
  DESKTOP_RUNNER_IPC_AGENT_ACTIVE,
  DESKTOP_RUNNER_IPC_AGENT_IDLE,
} from '../shared/utils/desktopRunnerProtocol.js';
import { createSourceResolver, type SourceResolver } from './debug-browser-sources.js';
import { SERIALIZE_VALUE } from './debug-browser-page-scripts.js';
import { resolveWorktreePath, type WorktreePathResult } from './code-mode-worktree-path.js';

/** Library code by URL, skipped when stepping: node_modules, Vite's client and prebundled deps, webpack's runtime. */
export const BLACKBOX_PATTERNS = [
  '/node_modules/',
  '/\\.vite/deps/',
  '/@vite/',
  '/@react-refresh',
  'webpack/runtime',
  'webpack/bootstrap',
];
const OBJECT_GROUP = 'agenthub-debugger';
const COMMAND_TIMEOUT_MS = 26_000;
const SNIPPET_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SNIPPET_LINE_CHARS = 200;
/** The longest a script waits, before it runs, for breakpoints to be placed in it. */
const INSTRUMENTATION_PLACE_MS = 3000;
/** Cleanup passes that may fail before the debugger is turned off to undo everything at once. */
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 200;
/** When even turning the debugger off failed: the next try. */
const CLEANUP_RETRY_LATER_MS = 5000;
/** How long `pause` waits for the page to stop before reporting that it will at its next script. */
const PAUSE_SETTLE_MS = 1000;

export interface DebuggerCapture {
  command(tabId: number, method: string, params?: object, sessionId?: string): Promise<any>;
  watchProtocol(
    tabId: number,
    watcher: (method: string, params: any, sessionId: string | undefined) => void,
  ): () => void;
  attachState(tabId: number): CaptureAttachState | null;
  isMasked(site: string): boolean;
}

export interface DebuggerBrowser {
  listTabs(): Array<{ id: number; url: string; title: string; loading: boolean }>;
  state(): { activeId: number | null };
}

export interface BrowserDebuggerDeps {
  capture: DebuggerCapture;
  browser: DebuggerBrowser;
  /** The session's worktree on this machine; ops can also name it (see `run`). */
  worktree?(): string | null;
  resolvePath?: (worktree: string, requested: string) => Promise<WorktreePathResult>;
  readFile?: (absPath: string) => Promise<string>;
  /**
   * A source map at a loopback URL, when the page's own network context
   * cannot load it; absent to load maps only through the page.
   */
  fetchLoopback?: (url: string, maxBytes: number) => Promise<string | null>;
  /** Badge or paused state changed. */
  onChange?(): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
  pauseTimeoutMs?: number;
}

class DebugError extends Error {
  constructor(
    readonly code: DevtoolsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Breakpoint {
  info: DebugBreakpointInfo;
  /** Protocol breakpoint ids, one per script it was placed in. */
  placed: Map<string, Placement>;
}

/**
 * One protocol breakpoint of an agent breakpoint, set by script id in one
 * loaded script at the generated position its map gave. A reload brings new
 * scripts, which get their own placements; nothing carries over.
 */
interface Placement {
  scriptId: string;
  line: number;
  column: number | undefined;
  /** Where Chromium placed it, as listed in the agent breakpoint's locations. */
  locations: DebugBreakpointInfo['locations'];
}

interface Paused {
  params: any;
  pausedAt: number;
  deadline: number;
  timer: unknown;
  /** Mapped top frame, filled in after the pause for the Browser view. */
  top: DebugFrameInfo | null;
  /** Which Debugger.paused event this is (see `TabDebug.currentPause`). */
  pauseId: number;
}

interface TabDebug {
  tabId: number;
  enabled: boolean;
  attachedSince: number | null;
  unwatch: (() => void) | null;
  sources: SourceResolver;
  breakpoints: Map<string, Breakpoint>;
  byProtocolId: Map<string, string>;
  pauseOnExceptions: PauseOnExceptionsState;
  keepPauseOnExceptions: boolean;
  blackbox: boolean;
  pauseTimeoutMs: number;
  paused: Paused | null;
  /** Counts pauses, so a wait can tell a new one from the one before. */
  pauseSeq: number;
  resumeSeq: number;
  waiters: Set<() => void>;
  notes: string[];
  queue: Promise<unknown>;
  /** Security origin of each frame by frame id (null: no site). */
  frames: Map<string, string | null>;
  mainFrameId: string | null;
  /** The main document's origin as last seen; null while unknown. */
  mainOrigin: string | null;
  /** Counts main-document changes, so an op can tell its page was replaced while it ran. */
  navSeq: number;
  /** The frame each script runs in. */
  scriptFrames: Map<string, string>;
  /** The site the agent's breakpoints and exception pausing were set up on; null when none are. */
  boundOrigin: string | null;
  /**
   * Generation of the debugger's state on the tab. Reset, the end of the
   * agent's turn, leaving the site, a lost connection and closing the tab
   * start a new one; an op or a placement of an older one sets nothing.
   */
  epoch: number;
  /** The beforeScriptExecution instrumentation breakpoint while breakpoints exist. */
  instrumentationId: string | null;
  /** What Chromium still has to be told to undo; see `reconcile`. */
  cleanup: Cleanup;
  /**
   * The page is stopped in a pause the agent may not read (the script pause,
   * another site's frame, a pause the debugger's state cannot explain) and
   * has not been released yet. Shown in the Browser view with Resume.
   */
  stuck: { reason: string; since: number; pauseId: number } | null;
  /**
   * The Debugger.paused event the page is stopped in now (numbered per tab),
   * null while it runs. A release names the pause it is for, so one issued
   * for a pause that has since ended never resumes a newer one.
   */
  currentPause: number | null;
  pauseCounter: number;
  /**
   * What Chromium's Debugger domain is on this client, by evidence only:
   * `on` once Debugger.enable answered or any Debugger event arrived, `off`
   * only after a confirmed Debugger.disable or a new client (nothing enabled
   * yet), `unknown` while an enable is in flight or after one failed or timed
   * out (it may still land). Only `off` means Chromium holds nothing of the
   * agent's; `unknown` is reconciled like `on`.
   */
  domain: 'off' | 'on' | 'unknown';
  reconciling: Promise<void> | null;
  reconcileAgain: boolean;
}

/**
 * The ledger of protocol state that has to go. Nothing is forgotten until
 * Chromium confirms it: a failed command stays here and is tried again, and
 * when retries keep failing the debugger is turned off, which drops every
 * breakpoint and lets the page run.
 */
interface Cleanup {
  /** Protocol breakpoint ids (placements and the script pause) to remove. */
  remove: Set<string>;
  /** Exception pausing must be turned off. */
  pauseOnExceptionsOff: boolean;
  /** The pause (by id) that must be let run; null when none. */
  release: number | null;
  /** The domain must be turned off. */
  disable: boolean;
  /** Passes in a row that left something undone. */
  failures: number;
  timer: unknown;
}

function emptyCleanup(): Cleanup {
  return {
    remove: new Set(),
    pauseOnExceptionsOff: false,
    release: null,
    disable: false,
    failures: 0,
    timer: null,
  };
}

function lineCol(l: { lineNumber?: number; columnNumber?: number }) {
  return { line: Number(l.lineNumber ?? 0), column: Number(l.columnNumber ?? 0) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** A breakpoint URL argument as the protocol takes it: an exact URL, or a pattern. */
export function breakpointUrlTarget(url: string): { url: string } | { urlRegex: string } {
  if (/^https?:\/\/\S+$/i.test(url) && !url.includes('*')) return { url };
  return { urlRegex: url.split('*').map(escapeRegExp).join('.*') };
}

/** The lines around a paused line, 1-based, cut to a readable width. */
export function snippetAround(
  text: string,
  line: number,
  context = DEBUGGER_CONTEXT_LINES,
): { startLine: number; lines: string[]; current: number } | null {
  const all = text.split(/\r?\n/);
  if (line < 1 || line > all.length) return null;
  const start = Math.max(1, line - context);
  const end = Math.min(all.length, line + context);
  const lines = all
    .slice(start - 1, end)
    .map((l) => (l.length > SNIPPET_LINE_CHARS ? `${l.slice(0, SNIPPET_LINE_CHARS)}…` : l));
  return { startLine: start, lines, current: line };
}

/** A property of a scope or object as the agent sees it. */
export function propertyVar(
  p: { name: string; value?: unknown; get?: unknown; set?: unknown },
  masked: boolean,
): DebugVar {
  const secret = masked && isSecretVariableName(p.name);
  if (!p.value && (p.get || p.set)) {
    return { name: p.name, type: 'accessor', value: p.get ? '[getter]' : '[setter]' };
  }
  const v = remoteObjectText(
    p.value,
    DEBUGGER_VALUE_CHARS,
    masked ? isSecretVariableName : undefined,
  );
  if (secret) return { name: p.name, type: v.type, value: MASK, masked: true };
  return {
    name: p.name,
    type: v.type,
    value: v.text,
    ...(v.expandable ? { expandable: true } : {}),
  };
}

export function createBrowserDebugger(deps: BrowserDebuggerDeps) {
  const { capture, browser } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const resolvePath = deps.resolvePath ?? resolveWorktreePath;
  const readFile = deps.readFile ?? ((p: string) => fsp.readFile(p, 'utf8'));
  const tabs = new Map<number, TabDebug>();
  let nextBreakpoint = 1;
  /** An op of the agent arrived and no turn end followed yet. */
  let turnActive = false;
  let disposed = false;
  /** The worktree the latest op named. */
  let opWorktree: string | null = null;
  const worktree = () => deps.worktree?.() ?? opWorktree;

  const changed = () => {
    try {
      deps.onChange?.();
    } catch (err) {
      log(`[debugger] onChange failed: ${(err as Error)?.message ?? err}`);
    }
  };

  /**
   * Send a protocol command, giving up after COMMAND_TIMEOUT_MS. A command
   * that changes Chromium's state passes `late`: if Chromium answers after
   * the timeout (it did act, the caller just stopped waiting), `late` gets
   * the answer so what it did can be recorded or undone.
   */
  function cmd(
    tabId: number,
    method: string,
    params?: object,
    late?: (result: any) => void,
  ): Promise<any> {
    let timer: unknown;
    let timedOut = false;
    const sent = capture.command(tabId, method, params);
    if (late) {
      sent.then(
        (result: any) => {
          if (timedOut) late(result);
        },
        () => {},
      );
    }
    return Promise.race([
      sent,
      new Promise((_, reject) => {
        timer = setTimer(() => {
          timedOut = true;
          reject(new DebugError('timeout', `${method} did not answer in time.`));
        }, COMMAND_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimer(timer));
  }

  /** Chromium's exception pausing back to what the agent's state says. */
  function syncPauseOnExceptions(t: TabDebug) {
    if (t.pauseOnExceptions === 'none') void owe(t, (c) => (c.pauseOnExceptionsOff = true));
    else
      void cmd(t.tabId, 'Debugger.setPauseOnExceptions', { state: t.pauseOnExceptions }).catch(
        () => {},
      );
  }

  async function loadMap(tabId: number, url: string, maxBytes: number): Promise<string | null> {
    if (url.startsWith('data:')) return decodeDataUrl(url);
    try {
      const tree = await cmd(tabId, 'Page.getFrameTree');
      const frameId = tree?.frameTree?.frame?.id;
      const res = await cmd(tabId, 'Network.loadNetworkResource', {
        ...(frameId ? { frameId } : {}),
        url,
        options: { disableCache: false, includeCredentials: false },
      });
      const r = res?.resource;
      if (r?.success && r.stream) {
        let text = '';
        try {
          for (;;) {
            const chunk = await cmd(tabId, 'IO.read', { handle: r.stream, size: 1 << 20 });
            const data = String(chunk?.data ?? '');
            text += chunk?.base64Encoded ? Buffer.from(data, 'base64').toString('utf8') : data;
            if (text.length > maxBytes) return null;
            if (chunk?.eof || !data) break;
          }
        } finally {
          await cmd(tabId, 'IO.close', { handle: r.stream }).catch(() => {});
        }
        return text;
      }
    } catch (err) {
      log(`[debugger] loading ${url} through the page failed: ${(err as Error)?.message ?? err}`);
    }
    if (deps.fetchLoopback && webOriginOf(url) && isLoopbackUrl(url)) {
      return deps.fetchLoopback(url, maxBytes).catch(() => null);
    }
    return null;
  }

  function newTab(tabId: number): TabDebug {
    const t: TabDebug = {
      tabId,
      enabled: false,
      attachedSince: null,
      unwatch: null,
      sources: createSourceResolver({
        loadMap: (url, max) => loadMap(tabId, url, max),
        resolveInWorktree: async (c) => {
          const root = worktree();
          if (!root) return null;
          const r = await resolvePath(root, c.path);
          return r.ok ? r.relative : null;
        },
        log,
      }),
      breakpoints: new Map(),
      byProtocolId: new Map(),
      pauseOnExceptions: 'none',
      keepPauseOnExceptions: false,
      blackbox: true,
      pauseTimeoutMs: deps.pauseTimeoutMs ?? DEBUGGER_PAUSE_TIMEOUT_DEFAULT_MS,
      paused: null,
      pauseSeq: 0,
      resumeSeq: 0,
      waiters: new Set(),
      notes: [],
      queue: Promise.resolve(),
      frames: new Map(),
      mainFrameId: null,
      mainOrigin: null,
      navSeq: 0,
      scriptFrames: new Map(),
      boundOrigin: null,
      epoch: 0,
      instrumentationId: null,
      cleanup: emptyCleanup(),
      stuck: null,
      currentPause: null,
      pauseCounter: 0,
      domain: 'off',
      reconciling: null,
      reconcileAgain: false,
    };
    tabs.set(tabId, t);
    watch(t);
    return t;
  }

  function hasState(t: TabDebug): boolean {
    return !!(t.breakpoints.size || t.pauseOnExceptions !== 'none' || t.paused);
  }

  /** The origin of the frame a script runs in; undefined when it is not known. */
  function scriptOrigin(t: TabDebug, scriptId: string): string | null | undefined {
    const frameId = t.scriptFrames.get(scriptId);
    return frameId === undefined ? undefined : t.frames.get(frameId);
  }

  /** Read the frame tree: every frame's origin and the main document's. */
  async function refreshFrames(t: TabDebug): Promise<string | null> {
    try {
      const tree = await cmd(t.tabId, 'Page.getFrameTree');
      const walk = (node: any) => {
        const f = node?.frame;
        if (f?.id) t.frames.set(String(f.id), webOriginOf(String(f.securityOrigin ?? '')));
        for (const child of (node?.childFrames ?? []) as any[]) walk(child);
      };
      walk(tree?.frameTree);
      const main = tree?.frameTree?.frame;
      if (main?.id) t.mainFrameId = String(main.id);
      t.mainOrigin = main ? webOriginOf(String(main.securityOrigin ?? '')) : null;
      return t.mainOrigin;
    } catch {
      return null;
    }
  }

  /**
   * End the tab's current generation now: ops, waits and placements in
   * flight belong to the state about to be cleared and stop. Synchronous, so
   * it preempts an op that is waiting; the cleanup itself is queued.
   */
  function invalidate(t: TabDebug) {
    t.epoch++;
    wake(t);
  }

  /**
   * Run `fn` in the tab's queue, the one every op runs in, so cleanup and
   * ops never interleave: an op queued after a cleanup sees its result, and
   * a cleanup never clears state an op of a later generation set up.
   * Never call from code already running in the queue (an op): it would wait
   * on itself.
   */
  function enqueue(t: TabDebug, fn: () => Promise<void>): Promise<void> {
    const next = t.queue.then(fn, fn);
    t.queue = next.catch(() => {});
    return next.catch((err: unknown) =>
      log(`[debugger] cleanup failed on tab ${t.tabId}: ${(err as Error)?.message ?? err}`),
    );
  }

  /**
   * End the generation and queue the cleanup. A paused page is released at
   * once (a release names its pause, so it cannot touch a later one); the
   * rest waits for the op in flight to stop.
   */
  function endGeneration(t: TabDebug, note: string | null, onlyUnkept: boolean): Promise<void> {
    invalidate(t);
    if (t.paused || t.stuck) void resume(t, note);
    return enqueue(t, () => clearAll(t, null, onlyUnkept));
  }

  function leftSiteNote(t: TabDebug, origin: string | null): string {
    const from = t.boundOrigin ?? 'the site they were set on';
    return `The tab left ${from} for ${origin ?? 'a page with no site'}, so your breakpoints and exception pausing were removed; they only ever apply to the site they were set on.`;
  }

  function wake(t: TabDebug) {
    for (const w of [...t.waiters]) w();
  }

  function clearPause(t: TabDebug) {
    if (t.paused?.timer) clearTimer(t.paused.timer);
    t.paused = null;
    t.resumeSeq++;
    wake(t);
  }

  /**
   * Pause `pauseId` is over (Chromium resumed it, or said nothing is
   * paused). Only what belongs to that pause is cleared: a newer pause stays.
   */
  function released(t: TabDebug, pauseId: number | null) {
    if (pauseId === null) return;
    if (t.cleanup.release === pauseId) t.cleanup.release = null;
    if (t.stuck?.pauseId === pauseId) t.stuck = null;
    if (t.paused?.pauseId === pauseId) clearPause(t);
    if (t.currentPause === pauseId) t.currentPause = null;
    changed();
  }

  /**
   * Tell Chromium what the ledger says has to go, and keep it on record until
   * Chromium confirms. Failures are retried; after CLEANUP_ATTEMPTS failing
   * passes the debugger is turned off, which removes every breakpoint, stops
   * exception pausing and lets the page run (the agent is told its state is
   * gone). If even that fails the ledger stays and is tried again later, and
   * the Browser view keeps showing the page as paused with Resume.
   */
  function reconcile(t: TabDebug): Promise<void> {
    if (t.reconciling) {
      t.reconcileAgain = true;
      return t.reconciling;
    }
    if (t.cleanup.timer) {
      clearTimer(t.cleanup.timer);
      t.cleanup.timer = null;
    }
    t.reconciling = (async () => {
      do {
        t.reconcileAgain = false;
        await reconcileOnce(t);
      } while (t.reconcileAgain && tabs.has(t.tabId) && !disposed);
    })().finally(() => {
      t.reconciling = null;
    });
    return t.reconciling;
  }

  /**
   * Record something Chromium has to undo, and reconcile. The only way the
   * ledger gains an entry outside reconcile itself, so no obligation is ever
   * left without a pass and its retries.
   */
  function owe(t: TabDebug, change: (c: Cleanup) => unknown): Promise<void> {
    change(t.cleanup);
    return reconcile(t);
  }

  /** What Chromium has not confirmed yet, for the agent's result. */
  function pendingCleanup(t: TabDebug): string[] {
    const c = t.cleanup;
    const out: string[] = [];
    if (c.release !== null || t.stuck) out.push('the page running again');
    if (c.remove.size) out.push(`${c.remove.size} breakpoint(s) removed`);
    if (c.pauseOnExceptionsOff) out.push('exception pausing off');
    if (c.disable) out.push('the debugger off');
    return out;
  }

  async function reconcileOnce(t: TabDebug) {
    const c = t.cleanup;
    if (!tabs.has(t.tabId) || disposed) return;
    if (t.domain === 'off') {
      // A confirmed Debugger.disable (or a client that never enabled it)
      // holds no breakpoints, no exception pausing and no pause.
      c.remove.clear();
      c.pauseOnExceptionsOff = false;
      c.disable = false;
      if (c.release !== null) released(t, c.release);
      c.failures = 0;
      return;
    }
    let failed = false;
    const attempt = async (what: string, fn: () => Promise<unknown>, gone: RegExp | null) => {
      try {
        await fn();
        return true;
      } catch (err) {
        const message = String((err as Error)?.message ?? err);
        if (gone?.test(message)) return true;
        log(`[debugger] ${what} failed on tab ${t.tabId}: ${message}`);
        failed = true;
        return false;
      }
    };
    if (c.release !== null && c.release !== t.currentPause) {
      // The pause it was for already ended; a newer pause is not its to resume.
      c.release = null;
    }
    if (c.release !== null) {
      const target = c.release;
      // Chromium's answer when nothing is paused: the page already runs.
      const ok = await attempt(
        'resume',
        () => cmd(t.tabId, 'Debugger.resume', { terminateOnResume: false }),
        /while paused/i,
      );
      if (ok) released(t, target);
    }
    for (const pid of [...c.remove]) {
      const ok = await attempt(
        `removing breakpoint ${pid}`,
        () => cmd(t.tabId, 'Debugger.removeBreakpoint', { breakpointId: pid }),
        /not found/i,
      );
      if (ok) c.remove.delete(pid);
    }
    if (c.pauseOnExceptionsOff) {
      const ok = await attempt(
        'turning exception pausing off',
        () => cmd(t.tabId, 'Debugger.setPauseOnExceptions', { state: 'none' }),
        null,
      );
      if (ok) c.pauseOnExceptionsOff = false;
    }
    if (c.disable) {
      const ok = await attempt(
        'turning the debugger off',
        () => cmd(t.tabId, 'Debugger.disable'),
        null,
      );
      if (ok) disabled(t, null);
    }
    if (t.cleanup !== c) return;
    if (!failed) {
      c.failures = 0;
      return;
    }
    c.failures++;
    if (c.failures >= CLEANUP_ATTEMPTS && !c.disable) {
      const ok = await attempt(
        'turning the debugger off',
        () => cmd(t.tabId, 'Debugger.disable'),
        null,
      );
      if (ok) {
        disabled(
          t,
          'Undoing debugger state kept failing, so the debugger was turned off: the page runs, and your breakpoints and exception pausing are gone.',
        );
        return;
      }
    }
    c.timer = setTimer(
      () => {
        c.timer = null;
        if (t.cleanup === c) void reconcile(t);
      },
      c.failures >= CLEANUP_ATTEMPTS ? CLEANUP_RETRY_LATER_MS : CLEANUP_RETRY_MS * c.failures,
    );
    changed();
  }

  /** Chromium confirmed the domain is off: it holds nothing of the agent's any more. */
  function disabled(t: TabDebug, note: string | null) {
    const hadState = t.breakpoints.size > 0 || t.pauseOnExceptions !== 'none';
    t.domain = 'off';
    if (t.cleanup.timer) clearTimer(t.cleanup.timer);
    t.cleanup = emptyCleanup();
    t.stuck = null;
    t.currentPause = null;
    if (hadState || t.paused || t.enabled) dropState(t, hadState ? note : null);
    else changed();
  }

  /**
   * Let the page run. A pause the agent may read stays on record until
   * Chromium confirms; one it may not read is recorded as `stuck` so the
   * Browser view still offers Resume while it lasts.
   */
  function requestRelease(t: TabDebug, pauseId: number, stuckReason: string | null): Promise<void> {
    // Only the pause the page is in now can be released; an older one is over.
    if (pauseId !== t.currentPause) return Promise.resolve();
    if (!t.paused && stuckReason && !t.stuck) {
      t.stuck = { reason: stuckReason, since: now(), pauseId };
    }
    changed();
    return owe(t, (c) => (c.release = pauseId));
  }

  /** Resume the pause the page is in now; the agent reads `note` next time. Never throws. */
  async function resume(t: TabDebug, note: string | null): Promise<void> {
    if (!t.paused && !t.stuck) return;
    if (t.currentPause === null) {
      // Chromium already reported the page running; nothing is left to release.
      released(t, t.paused?.pauseId ?? t.stuck?.pauseId ?? null);
      return;
    }
    if (note) t.notes.push(note);
    await requestRelease(t, t.currentPause, null);
  }

  /** Everything the debugger had on a tab is gone (Chromium dropped it, or it was turned off). */
  function dropState(t: TabDebug, note: string | null) {
    t.epoch++;
    if (t.cleanup.timer) clearTimer(t.cleanup.timer);
    t.cleanup = emptyCleanup();
    // Turned off (confirmed) or a new client: nothing of the agent's is enabled.
    t.domain = 'off';
    t.stuck = null;
    // Turned off or disconnected: Chromium let the page run.
    t.currentPause = null;
    if (t.paused?.timer) clearTimer(t.paused.timer);
    t.paused = null;
    t.enabled = false;
    t.boundOrigin = null;
    t.instrumentationId = null;
    t.breakpoints.clear();
    t.byProtocolId.clear();
    t.pauseOnExceptions = 'none';
    t.keepPauseOnExceptions = false;
    t.sources.clear();
    t.scriptFrames.clear();
    wake(t);
    if (note) t.notes.push(note);
    changed();
  }

  function schedule(t: TabDebug) {
    const p = t.paused;
    if (!p) return;
    if (p.timer) clearTimer(p.timer);
    p.deadline = nextAutoResumeAt({
      pausedAt: p.pausedAt,
      now: now(),
      timeoutMs: t.pauseTimeoutMs,
    });
    const secs = Math.round((p.deadline - p.pausedAt) / 1000);
    p.timer = setTimer(
      () => {
        if (t.paused !== p) return;
        void resume(
          t,
          `The page was paused for ${secs} s with no debugger op from you, so it resumed on its own (the pause timeout; change it with {"op":"debugger","pauseTimeoutSec":120}).`,
        );
      },
      Math.max(0, p.deadline - now()),
    );
  }

  /**
   * What a pause is, decided before anything of it is kept. Only `agent`
   * pauses are ever stored as readable (`t.paused`): the agent's own pause,
   * during its interaction, with every frame on the bound site. All others
   * are released without being read, as `stuck` until Chromium confirms.
   */
  function classifyPause(
    t: TabDebug,
    params: any,
  ):
    | { kind: 'instrumentation'; scriptId: string }
    | { kind: 'foreign'; other: string | null }
    | { kind: 'stray'; exception: boolean; breakpoints: string[] }
    | { kind: 'idle' }
    | { kind: 'agent' } {
    if (params?.reason === 'instrumentation') {
      return {
        kind: 'instrumentation',
        scriptId: String(
          params?.data?.scriptId ?? params?.callFrames?.[0]?.location?.scriptId ?? '',
        ),
      };
    }
    // Every frame of the stack must be on the bound site, whoever caused the pause.
    const stack = (params?.callFrames ?? []) as any[];
    const origins = stack.map((cf) => scriptOrigin(t, String(cf?.location?.scriptId ?? '')));
    if (!t.boundOrigin || !stack.length || origins.some((o) => o !== t.boundOrigin)) {
      const other = origins.find((o) => typeof o === 'string' && o !== t.boundOrigin);
      return { kind: 'foreign', other: typeof other === 'string' ? other : null };
    }
    // A pause the agent's state says cannot happen: an exception after
    // exception pausing was turned off, or a breakpoint the agent removed,
    // whose removal Chromium did not take.
    const hitIds = ((params?.hitBreakpoints ?? []) as unknown[]).map(String);
    const exception =
      (params?.reason === 'exception' || params?.reason === 'promiseRejection') &&
      t.pauseOnExceptions === 'none';
    const strayIds =
      hitIds.length > 0 && hitIds.every((pid) => !t.byProtocolId.has(pid)) ? hitIds : [];
    if (exception || strayIds.length) {
      return {
        kind: 'stray',
        exception,
        breakpoints: strayIds.filter((pid) => pid !== t.instrumentationId),
      };
    }
    if (!turnActive || disposed) return { kind: 'idle' };
    return { kind: 'agent' };
  }

  function onPaused(t: TabDebug, params: any) {
    const pauseId = ++t.pauseCounter;
    t.currentPause = pauseId;
    const c = classifyPause(t, params);
    switch (c.kind) {
      case 'instrumentation': {
        // A script is about to run: place breakpoints in it, then let it go.
        // Never longer than the placement cap.
        let timer: unknown = null;
        void Promise.race([
          c.scriptId ? placeAllIn(t, c.scriptId, t.epoch) : Promise.resolve(),
          new Promise<void>((r) => {
            timer = setTimer(r, INSTRUMENTATION_PLACE_MS);
          }),
        ])
          .finally(() => {
            clearTimer(timer);
            // This script pause only: if it already ended (Reset, a resume),
            // a newer pause is not released by it.
            return requestRelease(t, pauseId, 'a script about to run');
          })
          .then(() => changed());
        return;
      }
      case 'foreign':
        t.notes.push(
          `The page paused in ${c.other ? `a script of ${c.other}` : 'a frame whose site is not known'}, not ${t.boundOrigin ?? 'the site the debugger was set up on'}, so it was resumed without reading it.`,
        );
        void requestRelease(t, pauseId, 'a script the agent may not read');
        return;
      case 'stray':
        if (c.exception) void owe(t, (l) => (l.pauseOnExceptionsOff = true));
        for (const pid of c.breakpoints) void owe(t, (l) => l.remove.add(pid));
        void requestRelease(t, pauseId, 'a pause of something the agent already removed');
        return;
      case 'idle':
        // No interaction of the agent is running: nothing may hold the page,
        // and nothing of it is kept for the agent to read later.
        t.notes.push(
          `The page paused (${String(params?.reason ?? 'other')}) while no turn of yours was running, so it was resumed at once.`,
        );
        void requestRelease(t, pauseId, "a pause outside the agent's turn");
        return;
      case 'agent':
        break;
    }
    if (t.paused?.timer) clearTimer(t.paused.timer);
    const hits: string[] = [];
    for (const pid of (params?.hitBreakpoints ?? []) as string[]) {
      const id = t.byProtocolId.get(pid);
      if (id && !hits.includes(id)) hits.push(id);
    }
    for (const id of hits) {
      const bp = t.breakpoints.get(id);
      if (bp) bp.info.hits++;
    }
    const p: Paused = { params, pausedAt: now(), deadline: 0, timer: null, top: null, pauseId };
    t.paused = p;
    t.pauseSeq++;
    schedule(t);
    wake(t);
    changed();
    // Where it stopped, in worktree terms, for the Browser view.
    void frameInfo(t, params?.callFrames?.[0], 0, false)
      .then((f) => {
        if (t.paused === p) {
          p.top = f;
          changed();
        }
      })
      .catch(() => {});
  }

  async function applyBlackbox(t: TabDebug, scriptId?: string) {
    if (!t.enabled) return;
    const ids = scriptId ? [scriptId] : t.sources.scripts().map((s) => s.scriptId);
    for (const id of ids) {
      let positions: Array<{ lineNumber: number; columnNumber: number }> = [];
      if (t.blackbox) {
        const st = await t.sources.libraryStatus(id);
        positions = st.all
          ? [{ lineNumber: 0, columnNumber: 0 }]
          : st.ranges.map((r) => ({ lineNumber: r.line, columnNumber: r.column }));
      }
      if (!t.enabled) return;
      await cmd(t.tabId, 'Debugger.setBlackboxedRanges', { scriptId: id, positions }).catch(
        () => {},
      );
    }
  }

  function onScriptParsed(t: TabDebug, p: any) {
    const script = t.sources.addScript({
      scriptId: String(p?.scriptId ?? ''),
      url: String(p?.url ?? ''),
      sourceMapURL: String(p?.sourceMapURL ?? ''),
      hash: String(p?.hash ?? ''),
      startLine: Number(p?.startLine ?? 0),
      startColumn: Number(p?.startColumn ?? 0),
      executionContextId: typeof p?.executionContextId === 'number' ? p.executionContextId : null,
    });
    if (!script.scriptId) return;
    const frameId = p?.executionContextAuxData?.frameId;
    if (typeof frameId === 'string') t.scriptFrames.set(script.scriptId, frameId);
    if (t.blackbox && script.url) void applyBlackbox(t, script.scriptId).catch(() => {});
    // Placed at the instrumentation pause before the script runs; without
    // that pause (the protocol refused it), as soon as the script is known.
    if (t.breakpoints.size && !t.instrumentationId) void placeAllIn(t, script.scriptId, t.epoch);
  }

  function watch(t: TabDebug) {
    t.unwatch?.();
    t.unwatch = capture.watchProtocol(t.tabId, (method, params, sessionId) => {
      if (sessionId) return;
      // Chromium only sends Debugger events with the domain on: evidence that
      // beats what the commands' answers (or their timeouts) suggested.
      if (method.startsWith('Debugger.')) t.domain = 'on';
      switch (method) {
        case 'Debugger.scriptParsed':
          onScriptParsed(t, params);
          break;
        case 'Debugger.paused':
          onPaused(t, params);
          break;
        case 'Debugger.resumed':
          // Chromium resumed whatever was paused: that pause is over.
          released(t, t.currentPause);
          t.currentPause = null;
          break;
        case 'Debugger.breakpointResolved': {
          const pid = String(params?.breakpointId ?? '');
          const id = t.byProtocolId.get(pid);
          const bp = id ? t.breakpoints.get(id) : null;
          if (bp && params?.location) {
            void mapLocation(t, params.location).then((l) => {
              const placement = bp.placed.get(pid);
              if (l && placement) {
                placement.locations.push(l);
                bp.info.locations.push(l);
              }
              changed();
            });
          }
          break;
        }
        case 'Runtime.executionContextsCleared':
          // The main document was replaced: everything of the old one goes,
          // including the breakpoints placed in its scripts. The new
          // document's scripts get their own as they load, when their frame
          // is on the bound site.
          t.navSeq++;
          for (const bp of t.breakpoints.values()) {
            for (const pid of bp.placed.keys()) {
              t.byProtocolId.delete(pid);
              void owe(t, (c) => c.remove.add(pid));
            }
            bp.placed.clear();
            bp.info.locations = [];
          }
          if (t.cleanup.remove.size) void reconcile(t);
          t.sources.clear();
          t.scriptFrames.clear();
          t.frames.clear();
          t.mainOrigin = null;
          wake(t);
          break;
        case 'Runtime.executionContextCreated': {
          const ctx = params?.context;
          const frameId = ctx?.auxData?.frameId;
          if (!ctx?.auxData?.isDefault || typeof frameId !== 'string') break;
          const origin = webOriginOf(String(ctx.origin ?? ''));
          t.frames.set(frameId, origin);
          if (frameId === t.mainFrameId) {
            t.mainOrigin = origin;
            if (hasState(t) && origin !== t.boundOrigin) {
              t.notes.push(leftSiteNote(t, origin));
              void endGeneration(t, null, false);
            }
          }
          break;
        }
        case 'Runtime.executionContextDestroyed':
          if (typeof params?.executionContextId === 'number') {
            t.sources.clear(params.executionContextId);
          }
          break;
      }
    });
  }

  /**
   * Turn the Debugger domain on for an op. Only ops the site policy judged
   * as pausing or evaluating (`pause` / `evaluate` kinds, approved off
   * loopback) may: once on, any pause on the bound site, a page's own
   * `debugger` statement included, is the agent's. A read op that could
   * turn it on would pause pages nobody approved.
   */
  async function enable(t: TabDebug, epoch: number, action: DevtoolsDebuggerAction) {
    const kind = devtoolsDebuggerActionKind(action);
    if (kind !== 'pause' && kind !== 'evaluate') {
      throw new DebugError('refused', `${action.op} cannot turn the debugger on.`);
    }
    if (t.enabled) return;
    checkLive(t, epoch);
    // A cleanup pass may be turning the domain off right now: let it finish,
    // so an older turn-off never lands after this turn-on.
    while (t.reconciling) await t.reconciling;
    checkLive(t, epoch);
    if (t.enabled) return;
    const attach = capture.attachState(t.tabId);
    if (attach?.state !== 'recording') {
      throw new DebugError(
        'not_attached',
        attach?.state === 'paused'
          ? 'The human paused recording for this tab, which disconnects the debugger. Ask them to resume recording (the Rec button).'
          : "The tab's DevTools connection is not there right now (DevTools may be open on it). Try again in a moment.",
      );
    }
    if (!t.mainOrigin) {
      throw new DebugError(
        'failed',
        'The tab shows a page with no site (blank or data:), so there is nothing to debug. Load the app first.',
      );
    }
    t.attachedSince = attach.since;
    t.boundOrigin = t.mainOrigin;
    // A turn-off still waiting in the ledger would undo what this sets up.
    t.cleanup.disable = false;
    t.enabled = true;
    // From the moment the enable is sent the domain may be on, whether or not
    // its answer arrives in time.
    t.domain = 'unknown';
    try {
      await cmd(t.tabId, 'Debugger.enable', { maxScriptsCacheSize: 10_000_000 }, () => {
        // It landed after all: the domain is on, and what the failed enable
        // owed (turning it off) still applies.
        t.domain = 'on';
        void reconcile(t);
      });
      t.domain = 'on';
      await cmd(t.tabId, 'Debugger.setBlackboxPatterns', {
        patterns: t.blackbox ? BLACKBOX_PATTERNS : [],
      });
      if (t.pauseOnExceptions !== 'none') {
        await cmd(t.tabId, 'Debugger.setPauseOnExceptions', { state: t.pauseOnExceptions }, () =>
          syncPauseOnExceptions(t),
        );
      }
      checkLive(t, epoch);
    } catch (err) {
      t.enabled = false;
      t.boundOrigin = null;
      t.instrumentationId = null;
      void owe(t, (c) => (c.disable = true));
      await reconcile(t);
      throw err;
    }
    changed();
  }

  /** Turn the domain off when nothing needs it. */
  async function maybeDisable(t: TabDebug) {
    if (!t.enabled || t.paused || t.breakpoints.size || t.pauseOnExceptions !== 'none') return;
    t.enabled = false;
    t.boundOrigin = null;
    t.instrumentationId = null;
    t.sources.clear();
    t.scriptFrames.clear();
    void owe(t, (c) => (c.disable = true));
    await reconcile(t);
    changed();
  }

  async function mapLocation(
    t: TabDebug,
    l: { scriptId?: string; lineNumber?: number; columnNumber?: number },
  ): Promise<{ generated: DebugLocation; source: DebugSourceLocation | null } | null> {
    const scriptId = String(l?.scriptId ?? '');
    const script = t.sources.script(scriptId);
    const { line, column } = lineCol(l);
    const generated = { url: script?.url ?? '', line: line + 1, column: column + 1 };
    const o = scriptId ? await t.sources.originalLocation(scriptId, line, column) : null;
    return { generated, source: o ? sourceOf(o) : null };
  }

  function sourceOf(o: {
    path: string | null;
    url: string;
    line: number;
    column: number;
  }): DebugSourceLocation {
    return o.path
      ? { path: o.path, line: o.line + 1, column: o.column + 1 }
      : { url: o.url, line: o.line + 1, column: o.column + 1 };
  }

  async function snippetFor(path: string, line: number) {
    const root = worktree();
    if (!root) return undefined;
    try {
      const r = await resolvePath(root, path);
      if (!r.ok) return undefined;
      const st = await fsp.stat(r.path).catch(() => null);
      if (st && st.size > SNIPPET_MAX_FILE_BYTES) return undefined;
      return snippetAround(await readFile(r.path), line) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async function frameInfo(
    t: TabDebug,
    cf: any,
    index: number,
    withSnippet: boolean,
  ): Promise<DebugFrameInfo | null> {
    if (!cf) return null;
    const l = cf.location ?? {};
    const scriptId = String(l.scriptId ?? '');
    const { line, column } = lineCol(l);
    const script = t.sources.script(scriptId);
    const url = String(cf.url || script?.url || '');
    const o = await t.sources.originalLocation(scriptId, line, column).catch(() => null);
    const source = o ? sourceOf(o) : null;
    const frame: DebugFrameInfo = {
      index,
      functionName: String(cf.functionName ?? '') || (o?.name ?? ''),
      generated: { url, line: line + 1, column: column + 1 },
      source,
      library: o ? o.library : true,
    };
    if (withSnippet && source?.path) {
      const snip = await snippetFor(source.path, source.line);
      if (snip) frame.snippet = snip;
    }
    return frame;
  }

  async function pausedInfo(t: TabDebug, withSnippet: boolean): Promise<DebugPausedInfo | null> {
    const p = t.paused;
    if (!p) return null;
    const frames = (p.params?.callFrames ?? []) as any[];
    const top = await frameInfo(t, frames[0], 0, withSnippet);
    const hits: string[] = [];
    for (const pid of (p.params?.hitBreakpoints ?? []) as string[]) {
      const id = t.byProtocolId.get(pid);
      if (id && !hits.includes(id)) hits.push(id);
    }
    const reason = String(p.params?.reason ?? 'other');
    let exception: string | undefined;
    if ((reason === 'exception' || reason === 'promiseRejection') && p.params?.data) {
      exception = remoteObjectText(p.params.data, 300).text;
    }
    if (t.paused === p) p.top = top;
    return {
      reason,
      since: p.pausedAt,
      autoResumeAt: p.deadline,
      hitBreakpoints: hits,
      ...(exception ? { exception } : {}),
      top,
      frameCount: frames.length,
    };
  }

  /**
   * Wait until `done`, for at most `timeoutMs`. Ends early (false) when the
   * page navigates or the op's generation `epoch` ends: whatever pauses then
   * belongs to another document or to state the op did not set up.
   */
  function waitFor(
    t: TabDebug,
    done: () => boolean,
    timeoutMs: number,
    epoch: number,
  ): Promise<boolean> {
    if (t.epoch !== epoch) return Promise.resolve(false);
    if (done()) return Promise.resolve(true);
    const nav = t.navSeq;
    return new Promise((resolve) => {
      let timer: unknown = null;
      const finish = (v: boolean) => {
        t.waiters.delete(check);
        if (timer) clearTimer(timer);
        resolve(v);
      };
      const check = () => {
        if (t.navSeq !== nav || t.epoch !== epoch) finish(false);
        else if (done()) finish(true);
        else if (!tabs.has(t.tabId) || disposed) finish(false);
      };
      t.waiters.add(check);
      timer = setTimer(() => finish(done()), timeoutMs);
    });
  }

  function requirePaused(t: TabDebug): Paused {
    if (!t.paused) {
      throw new DebugError(
        'failed',
        'The page is not paused. Set a breakpoint ({"op":"set_breakpoint","file":"src/app.ts","line":12}) and trigger it, then {"op":"wait_for_pause"}.',
      );
    }
    return t.paused;
  }

  function callFrame(t: TabDebug, index: number): any {
    const p = requirePaused(t);
    const frames = (p.params?.callFrames ?? []) as any[];
    const cf = frames[index];
    if (!cf) {
      throw new DebugError(
        'bad_request',
        `There is no frame ${index}; the stack has ${frames.length} frame(s).`,
      );
    }
    return cf;
  }

  function siteMasked(tabId: number): boolean {
    const tab = browser.listTabs().find((x) => x.id === tabId);
    return capture.isMasked(captureSiteOf(tab?.url ?? ''));
  }

  async function properties(tabId: number, objectId: string): Promise<any[]> {
    const r = await cmd(tabId, 'Runtime.getProperties', {
      objectId,
      ownProperties: true,
      generatePreview: true,
    });
    return [...((r?.result ?? []) as any[])].filter((p) => p && typeof p.name === 'string');
  }

  // ------------------------------------------------------------ breakpoints

  /** The op's generation ended (Reset, turn end, the tab left the site, a lost connection). */
  function checkLive(t: TabDebug, epoch: number) {
    if (t.epoch !== epoch || !tabs.has(t.tabId) || disposed) {
      throw new DebugError(
        'busy',
        'The debugger was reset while the op ran (the person pressed Reset, your turn ended, or the tab left the site), so nothing was set. Run it again if you still need it.',
      );
    }
  }

  function conditionFor(bp: Breakpoint): string | undefined {
    return bp.info.log
      ? logpointCondition(bp.info.id, bp.info.log, bp.info.condition)
      : bp.info.condition;
  }

  /** Whether a URL breakpoint's pattern names a script URL. */
  function urlMatches(spec: string, url: string): boolean {
    if (!url) return false;
    const target = breakpointUrlTarget(spec);
    return 'url' in target ? target.url === url : new RegExp(target.urlRegex).test(url);
  }

  /**
   * Place an agent breakpoint in one script, by script id. Only scripts that
   * run in a frame of the bound site get one: the frame's origin comes from
   * Chromium (the frame tree and its context events), not from anything the
   * page can set, so a breakpoint or its condition never runs on another
   * site. A placement that completes after the breakpoint was removed or the
   * debugger was reset is taken out again at once.
   */
  async function placeInScript(
    t: TabDebug,
    bp: Breakpoint,
    scriptId: string,
    epoch: number,
  ): Promise<void> {
    if (t.epoch !== epoch) return;
    if (!t.boundOrigin || scriptOrigin(t, scriptId) !== t.boundOrigin) return;
    if ([...bp.placed.values()].some((p) => p.scriptId === scriptId)) return;
    const script = t.sources.script(scriptId);
    if (!script) return;
    let line: number;
    let column: number | undefined;
    if (bp.info.file) {
      const found = (
        await t.sources.generatedLocations(
          bp.info.file,
          bp.info.line - 1,
          bp.info.column !== undefined ? bp.info.column - 1 : undefined,
        )
      ).find((g) => g.script.scriptId === scriptId);
      if (!found) return;
      line = found.line;
      column = found.column;
    } else {
      if (!urlMatches(bp.info.url ?? '', script.url)) return;
      line = bp.info.line - 1;
      column = bp.info.column !== undefined ? bp.info.column - 1 : undefined;
    }
    if (t.epoch !== epoch || t.breakpoints.get(bp.info.id) !== bp) return;
    if ([...bp.placed.values()].some((p) => p.scriptId === scriptId)) return;
    const condition = conditionFor(bp);
    const res = await cmd(
      t.tabId,
      'Debugger.setBreakpoint',
      {
        location: {
          scriptId,
          lineNumber: line,
          ...(column !== undefined ? { columnNumber: column } : {}),
        },
        ...(condition ? { condition } : {}),
      },
      (late) => {
        // Set after the placement gave up on it: nobody tracks this id, and a
        // logpoint would never pause to be caught as stray. Take it out.
        const id = String(late?.breakpointId ?? '');
        if (id) void owe(t, (c) => c.remove.add(id));
      },
    );
    const pid = String(res?.breakpointId ?? '');
    if (!pid) return;
    if (t.epoch !== epoch || t.breakpoints.get(bp.info.id) !== bp || !t.enabled) {
      void owe(t, (c) => c.remove.add(pid));
      await reconcile(t);
      return;
    }
    const placement: Placement = { scriptId, line, column, locations: [] };
    bp.placed.set(pid, placement);
    t.byProtocolId.set(pid, bp.info.id);
    if (res?.actualLocation) {
      const m = await mapLocation(t, res.actualLocation);
      if (m && bp.placed.get(pid) === placement) {
        placement.locations.push(m);
        bp.info.locations.push(m);
      }
    }
  }

  /** Every breakpoint into a script, before it runs (the instrumentation pause) or when set. */
  async function placeAllIn(t: TabDebug, scriptId: string, epoch: number) {
    for (const bp of [...t.breakpoints.values()]) {
      await placeInScript(t, bp, scriptId, epoch).catch((err: unknown) =>
        log(`[debugger] placing ${bp.info.id} failed: ${(err as Error)?.message ?? err}`),
      );
    }
  }

  /**
   * While breakpoints exist, Chromium pauses before each new script runs so
   * they can be placed in it first (code that runs as the script loads would
   * otherwise pass before an asynchronous placement lands).
   */
  async function syncInstrumentation(t: TabDebug) {
    const want = t.enabled && t.breakpoints.size > 0;
    if (want && !t.instrumentationId) {
      // If this fails after Chromium did set it, any script pause it causes is
      // still released (onPaused answers every instrumentation pause), and the
      // turn-off that follows the last breakpoint removes it.
      const r = await cmd(
        t.tabId,
        'Debugger.setInstrumentationBreakpoint',
        { instrumentation: 'beforeScriptExecution' },
        (late) => {
          const id = String(late?.breakpointId ?? '');
          if (!id) return;
          // Still wanted and none recorded: adopt it; otherwise take it out.
          if (!t.instrumentationId && t.enabled && t.breakpoints.size > 0) t.instrumentationId = id;
          else void owe(t, (c) => c.remove.add(id));
        },
      ).catch(() => null);
      if (r?.breakpointId) t.instrumentationId = String(r.breakpointId);
    } else if (!want && t.instrumentationId) {
      // An instrumentation breakpoint is an ordinary protocol breakpoint id.
      const id = t.instrumentationId;
      t.instrumentationId = null;
      await owe(t, (c) => c.remove.add(id));
    }
  }

  /** The agent's breakpoint goes; its protocol breakpoints stay in the ledger until Chromium removed them. */
  async function removeBreakpoint(t: TabDebug, bp: Breakpoint) {
    t.breakpoints.delete(bp.info.id);
    for (const pid of bp.placed.keys()) {
      t.byProtocolId.delete(pid);
      void owe(t, (c) => c.remove.add(pid));
    }
    bp.placed.clear();
    await reconcile(t);
  }

  async function setBreakpoint(
    t: TabDebug,
    a: Extract<DevtoolsDebuggerAction, { op: 'set_breakpoint' }>,
    epoch: number,
  ): Promise<DevtoolsDebuggerData> {
    if (t.breakpoints.size >= DEBUGGER_MAX_BREAKPOINTS) {
      throw new DebugError(
        'refused',
        `There are ${t.breakpoints.size} breakpoints on this tab, the most allowed. Remove some with {"op":"remove_breakpoint","id":"b1"}.`,
      );
    }
    let file: string | undefined;
    if (a.file) {
      const root = worktree();
      if (!root) {
        throw new DebugError(
          'failed',
          "This session's worktree is not on this computer, so a file cannot be mapped. Set the breakpoint by url instead.",
        );
      }
      const r = await resolvePath(root, a.file);
      checkLive(t, epoch);
      if (!r.ok) throw new DebugError('bad_request', r.error);
      file = r.relative;
    }
    await enable(t, epoch, a);
    const id = `b${nextBreakpoint++}`;
    const bp: Breakpoint = {
      info: {
        id,
        ...(file ? { file } : {}),
        ...(a.url ? { url: a.url } : {}),
        line: a.line,
        ...(a.column !== undefined ? { column: a.column } : {}),
        ...(a.condition ? { condition: a.condition } : {}),
        ...(a.log ? { log: a.log } : {}),
        keep: a.keep,
        locations: [],
        hits: 0,
      },
      placed: new Map(),
    };
    t.breakpoints.set(id, bp);
    try {
      await syncInstrumentation(t);
      checkLive(t, epoch);
      for (const script of t.sources.scripts()) {
        await placeInScript(t, bp, script.scriptId, epoch);
        checkLive(t, epoch);
      }
    } catch (err) {
      if (t.breakpoints.get(id) === bp) await removeBreakpoint(t, bp);
      await syncInstrumentation(t);
      await maybeDisable(t);
      throw err;
    }
    changed();
    const what = bp.info.log ? 'Logpoint' : 'Breakpoint';
    const details: string[] = [];
    if (!bp.info.locations.length) {
      details.push(
        file
          ? `No loaded script runs ${file} line ${a.line} yet; it is placed when the page loads code for that file (a reload or a route that imports it). Check with {"op":"breakpoints"}.`
          : `No loaded script of ${t.boundOrigin} matches yet; it is placed before a matching script of that site runs.`,
      );
    } else if (file && bp.info.locations[0]?.source?.path === file) {
      const placedLine = bp.info.locations[0].source.line;
      if (placedLine !== a.line)
        details.push(`Line ${a.line} has no code; it was placed on line ${placedLine}.`);
    }
    if (bp.info.log) {
      details.push(
        `It logs without pausing; read it with {"op":"console","text":"[logpoint ${id}]"}.`,
      );
    } else {
      details.push('Trigger it in the page, then {"op":"wait_for_pause"}.');
    }
    details.push(
      a.keep
        ? 'It stays after your turn ends (the page still never stays paused outside your turn).'
        : 'It is removed when your turn ends; pass "keep": true to keep it.',
    );
    return {
      op: 'set_breakpoint',
      summary: `${what} ${describeBreakpoint(bp.info)}`,
      details,
    };
  }

  function breakpointList(t: TabDebug): DebugBreakpointInfo[] {
    return [...t.breakpoints.values()].map((b) => ({
      ...b.info,
      locations: [...b.info.locations],
    }));
  }

  function settings(t: TabDebug): DebuggerSettings {
    return {
      enabled: t.enabled,
      pauseOnExceptions: t.pauseOnExceptions,
      pauseTimeoutMs: t.pauseTimeoutMs,
      blackbox: t.blackbox,
    };
  }

  // ------------------------------------------------------------ scope

  async function scope(
    t: TabDebug,
    a: Extract<DevtoolsDebuggerAction, { op: 'scope' }>,
  ): Promise<DevtoolsDebuggerData> {
    const cf = callFrame(t, a.frame);
    const masked = siteMasked(t.tabId);
    const chain = (cf.scopeChain ?? []) as any[];
    const frame = await frameInfo(t, cf, a.frame, false);
    const at = frame
      ? `frame #${a.frame} ${frame.functionName || '(anonymous)'} at ${frameWhere(frame)}`
      : `frame #${a.frame}`;
    const data: DevtoolsDebuggerData = { op: 'scope', summary: `Scope of ${at}.` };
    if (masked) {
      data.details = ['Values of secret-looking names (token, password, key…) are masked.'];
    }
    if (a.path) {
      data.expanded = await expand(
        t,
        cf,
        chain,
        a.path,
        a.pathText ?? a.path.join('.'),
        a.maxProps,
        masked,
      );
      return data;
    }
    const scopes: DebugScopeInfo[] = [];
    let closures = 0;
    for (const sc of chain) {
      const type = String(sc?.type ?? '');
      if (type === 'global') continue;
      if (type === 'closure' && ++closures > 2) continue;
      const objectId = sc?.object?.objectId;
      if (!objectId) continue;
      const props = await properties(t.tabId, objectId);
      const vars = props.slice(0, a.maxProps).map((p) => propertyVar(p, masked));
      if (type === 'local' && cf.this && cf.this.type !== 'undefined') {
        vars.unshift(propertyVar({ name: 'this', value: cf.this }, masked));
      }
      scopes.push({
        type,
        ...(sc.name ? { name: String(sc.name) } : {}),
        vars,
        total: props.length,
      });
    }
    if (a.globals?.length) {
      const g = chain.find((sc) => sc?.type === 'global');
      const vars: DebugVar[] = [];
      if (g?.object?.objectId) {
        const want = new Set(a.globals);
        const props = await properties(t.tabId, g.object.objectId);
        for (const p of props) if (want.has(p.name)) vars.push(propertyVar(p, masked));
        for (const name of a.globals) {
          if (!vars.some((v) => v.name === name))
            vars.push({ name, type: 'undefined', value: '(not defined)' });
        }
      }
      scopes.push({ type: 'global', vars, total: vars.length });
    }
    data.scopes = scopes;
    if (closures > 2) {
      (data.details ??= []).push(
        `${closures - 2} outer closure scope(s) not shown; expand a name with "path".`,
      );
    }
    return data;
  }

  async function expand(
    t: TabDebug,
    cf: any,
    chain: any[],
    path: string[],
    pathText: string,
    maxProps: number,
    masked: boolean,
  ): Promise<NonNullable<DevtoolsDebuggerData['expanded']>> {
    let value: any = null;
    const [first, ...rest] = path;
    if (first === 'this') {
      value = cf.this;
    } else {
      // The innermost scope that has the name wins, globals last.
      const ordered = [
        ...chain.filter((s) => s?.type !== 'global'),
        ...chain.filter((s) => s?.type === 'global'),
      ];
      for (const sc of ordered) {
        if (!sc?.object?.objectId) continue;
        const props = await properties(t.tabId, sc.object.objectId);
        const hit = props.find((p) => p.name === first);
        if (hit) {
          value = hit.value ?? null;
          if (!value)
            throw new DebugError(
              'failed',
              `${first} is an accessor; read it with evaluate_on_frame.`,
            );
          break;
        }
      }
      if (!value)
        throw new DebugError('no_match', `No variable named ${first} in scope of this frame.`);
    }
    const seen = [first];
    for (const seg of rest) {
      if (masked && seen.some(isSecretVariableName)) break;
      if (!value?.objectId) {
        throw new DebugError(
          'failed',
          `${seen.join('.')} is ${remoteObjectText(value).text}, which has no properties.`,
        );
      }
      const props = await properties(t.tabId, value.objectId);
      const hit = props.find((p) => p.name === seg);
      if (!hit) throw new DebugError('no_match', `${seen.join('.')} has no own property ${seg}.`);
      if (!hit.value)
        throw new DebugError(
          'failed',
          `${seen.join('.')}.${seg} is an accessor; read it with evaluate_on_frame.`,
        );
      value = hit.value;
      seen.push(seg);
    }
    if (masked && seen.some(isSecretVariableName)) {
      return { path: pathText, type: 'masked', description: MASK, props: [], total: 0 };
    }
    const head = remoteObjectText(value, 300, masked ? isSecretVariableName : undefined);
    if (!value?.objectId)
      return { path: pathText, type: head.type, description: head.text, props: [], total: 0 };
    const props = await properties(t.tabId, value.objectId);
    return {
      path: pathText,
      type: head.type,
      description: head.text,
      props: props.slice(0, maxProps).map((p) => propertyVar(p, masked)),
      total: props.length,
    };
  }

  // ------------------------------------------------------------ evaluate

  async function evaluateOnFrame(
    t: TabDebug,
    a: Extract<DevtoolsDebuggerAction, { op: 'evaluate_on_frame' }>,
  ): Promise<DevtoolsDebuggerData> {
    const cf = callFrame(t, a.frame);
    try {
      const res = await cmd(t.tabId, 'Debugger.evaluateOnCallFrame', {
        callFrameId: cf.callFrameId,
        expression: a.expression,
        objectGroup: OBJECT_GROUP,
        timeout: a.timeoutMs,
      });
      const shaped = await shapeResult(t.tabId, res, a.maxBytes);
      return { op: 'evaluate_on_frame', summary: `Evaluated in frame #${a.frame}.`, ...shaped };
    } finally {
      await cmd(t.tabId, 'Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch(
        () => {},
      );
    }
  }

  async function shapeResult(
    tabId: number,
    res: any,
    maxBytes: number,
  ): Promise<{ value?: DevtoolsEvaluateValue; exception?: DevtoolsEvaluateError }> {
    if (res?.exceptionDetails) {
      const d = res.exceptionDetails;
      const description = String(
        d.exception?.description ?? d.exception?.value ?? d.text ?? 'Error',
      );
      const [first, ...rest] = description.split('\n');
      return {
        exception: {
          message: first.slice(0, 1000) || 'Error',
          stack: rest.length ? rest.join('\n').slice(0, 4000) : null,
          line: typeof d.lineNumber === 'number' ? d.lineNumber + 1 : null,
          column: typeof d.columnNumber === 'number' ? d.columnNumber + 1 : null,
        },
      };
    }
    const r = res?.result;
    const cap = (type: string, text: string, chars = text.length): DevtoolsEvaluateValue => ({
      type,
      text: text.length > maxBytes ? text.slice(0, maxBytes) : text,
      chars,
      truncated: chars > maxBytes || text.length > maxBytes,
    });
    if (!r?.objectId || r.subtype === 'node' || r.type === 'function' || r.subtype === 'error') {
      const v = remoteObjectText(r, maxBytes);
      return { value: cap(v.type, v.text) };
    }
    try {
      const out = await cmd(tabId, 'Runtime.callFunctionOn', {
        objectId: r.objectId,
        functionDeclaration: SERIALIZE_VALUE,
        arguments: [{ value: maxBytes + 1 }],
        returnByValue: true,
        objectGroup: OBJECT_GROUP,
      });
      const v = out?.result?.value;
      if (v && typeof v.text === 'string') {
        return { value: cap(r.subtype ?? r.type, v.text, Number(v.chars) || v.text.length) };
      }
    } catch {
      // the description below
    }
    return { value: cap(r.subtype ?? r.type, String(r.description ?? r.type)) };
  }

  // ------------------------------------------------------------ ops

  async function withPaused(
    t: TabDebug,
    data: DevtoolsDebuggerData,
    snippet = true,
  ): Promise<DevtoolsDebuggerData> {
    return { ...data, paused: await pausedInfo(t, snippet) };
  }

  async function step(
    t: TabDebug,
    a: Extract<DevtoolsDebuggerAction, { op: 'step_over' | 'step_into' | 'step_out' }>,
    epoch: number,
  ): Promise<DevtoolsDebuggerData> {
    checkLive(t, epoch);
    requirePaused(t);
    const seq = t.pauseSeq;
    const method =
      a.op === 'step_over'
        ? 'Debugger.stepOver'
        : a.op === 'step_into'
          ? 'Debugger.stepInto'
          : 'Debugger.stepOut';
    await cmd(t.tabId, method, a.op === 'step_into' ? { breakOnAsyncCall: false } : {});
    const stopped = await waitFor(t, () => t.pauseSeq !== seq && !!t.paused, a.timeoutMs, epoch);
    const name = a.op.replace('_', ' ');
    if (!stopped) {
      return {
        op: a.op,
        summary: `Did a ${name}; the page ran on and did not pause again within ${a.timeoutMs} ms (the paused function returned to code that is not paused, or to library code that is skipped).`,
        paused: t.paused ? await pausedInfo(t, true) : null,
      };
    }
    return withPaused(t, { op: a.op, summary: `Did a ${name}.` });
  }

  async function runOp(
    t: TabDebug,
    a: DevtoolsDebuggerAction,
    epoch: number,
  ): Promise<DevtoolsDebuggerData> {
    switch (a.op) {
      case 'set_breakpoint':
        return setBreakpoint(t, a, epoch);
      case 'remove_breakpoint': {
        const list =
          a.id === 'all'
            ? [...t.breakpoints.values()]
            : [t.breakpoints.get(a.id)].filter((b): b is Breakpoint => !!b);
        if (!list.length && a.id !== 'all') {
          throw new DebugError(
            'no_match',
            `No breakpoint ${a.id} on this tab. List them with {"op":"breakpoints"}.`,
          );
        }
        for (const bp of list) await removeBreakpoint(t, bp);
        await syncInstrumentation(t);
        await maybeDisable(t);
        changed();
        return {
          op: a.op,
          summary: a.id === 'all' ? `Removed ${list.length} breakpoint(s).` : `Removed ${a.id}.`,
          breakpoints: breakpointList(t),
        };
      }
      case 'breakpoints':
        return withPaused(
          t,
          {
            op: a.op,
            summary: 'Breakpoints on this tab.',
            breakpoints: breakpointList(t),
            settings: settings(t),
          },
          false,
        );
      case 'pause_on_exceptions': {
        if (a.state !== 'none') await enable(t, epoch, a);
        checkLive(t, epoch);
        if (a.state === 'none') {
          t.pauseOnExceptions = 'none';
          t.keepPauseOnExceptions = false;
          if (t.enabled) {
            void owe(t, (c) => (c.pauseOnExceptionsOff = true));
            await reconcile(t);
          }
        } else {
          await cmd(t.tabId, 'Debugger.setPauseOnExceptions', { state: a.state }, () =>
            // Landed after the op gave up: back to what the agent's state says.
            syncPauseOnExceptions(t),
          );
          t.pauseOnExceptions = a.state;
          t.keepPauseOnExceptions = a.keep;
          t.cleanup.pauseOnExceptionsOff = false;
          if (t.epoch !== epoch) {
            // Reset while it was being set: Reset's own clear may have run first.
            t.pauseOnExceptions = 'none';
            void owe(t, (c) => (c.pauseOnExceptionsOff = true));
            await reconcile(t);
            checkLive(t, epoch);
          }
        }
        await maybeDisable(t);
        changed();
        return {
          op: a.op,
          summary:
            a.state === 'none'
              ? 'Exceptions no longer pause the page.'
              : `The page pauses on ${a.state === 'uncaught' ? 'uncaught' : 'all'} exceptions${a.keep ? ', also after your turn ends' : ' until your turn ends'}. Trigger the failure, then {"op":"wait_for_pause"}.`,
        };
      }
      case 'pause': {
        await enable(t, epoch, a);
        if (t.paused) return withPaused(t, { op: a.op, summary: 'The page is already paused.' });
        const seq = t.pauseSeq;
        await cmd(t.tabId, 'Debugger.pause');
        const stopped = await waitFor(
          t,
          () => t.pauseSeq !== seq && !!t.paused,
          PAUSE_SETTLE_MS,
          epoch,
        );
        if (!stopped) {
          return {
            op: a.op,
            summary:
              'No script is running right now, so the page pauses at the next script that runs (an event handler, a timer). Use {"op":"wait_for_pause"}.',
            paused: null,
          };
        }
        return withPaused(t, { op: a.op, summary: 'Paused the page.' });
      }
      case 'wait_for_pause': {
        // A read: it waits on what an approved op set up and never turns the
        // debugger on itself.
        if (!t.enabled) {
          return {
            op: a.op,
            summary:
              'Nothing is set up to pause the page: set a breakpoint, turn on pause_on_exceptions or use pause first.',
            paused: null,
          };
        }
        const stopped = await waitFor(t, () => !!t.paused, a.timeoutMs, epoch);
        if (!stopped) {
          const data: DevtoolsDebuggerData = {
            op: a.op,
            summary: `The page did not pause within ${a.timeoutMs} ms.`,
            paused: null,
            breakpoints: breakpointList(t),
          };
          await maybeDisable(t);
          return data;
        }
        schedule(t);
        return withPaused(t, { op: a.op, summary: 'The page is paused.' });
      }
      case 'call_stack': {
        const p = requirePaused(t);
        const frames = (p.params?.callFrames ?? []) as any[];
        const out: DebugFrameInfo[] = [];
        let snippets = 0;
        for (let i = 0; i < Math.min(frames.length, a.frames); i++) {
          const f = await frameInfo(t, frames[i], i, false);
          if (!f) continue;
          // Source around the top frame and the first frame in the worktree's own code.
          if (f.source?.path && !f.library && snippets < 2 && (i === 0 || snippets === 0)) {
            const snip = await snippetFor(f.source.path, f.source.line);
            if (snip) {
              f.snippet = snip;
              snippets++;
            }
          }
          out.push(f);
        }
        const details: string[] = [];
        if (frames.length > out.length)
          details.push(
            `${frames.length - out.length} more frame(s); pass "frames": ${Math.min(frames.length, 50)}.`,
          );
        if (p.params?.asyncStackTrace) {
          details.push(
            `The stack continues across an async boundary (${String(p.params.asyncStackTrace.description || 'async')}).`,
          );
        }
        return {
          op: a.op,
          summary: `Call stack (${frames.length} frame(s)).`,
          frames: out,
          ...(details.length ? { details } : {}),
          paused: await pausedInfo(t, false),
        };
      }
      case 'scope':
        return scope(t, a);
      case 'evaluate_on_frame':
        return evaluateOnFrame(t, a);
      case 'step_over':
      case 'step_into':
      case 'step_out':
        return step(t, a, epoch);
      case 'resume': {
        if (!t.paused && !t.stuck) {
          return { op: a.op, summary: 'The page is not paused.', paused: null };
        }
        await resume(t, null);
        if (t.paused || t.stuck) {
          // Report what Chromium confirmed, not what was asked.
          return {
            op: a.op,
            summary:
              'Asked the page to resume, but Chromium has not confirmed it runs yet; it is tried again on its own (and the debugger is turned off if resuming keeps failing). Check with {"op":"debugger"}.',
            paused: t.paused ? await pausedInfo(t, false) : null,
            ...(t.stuck ? { details: [`Still stopped: ${t.stuck.reason}.`] } : {}),
          };
        }
        await maybeDisable(t);
        return { op: a.op, summary: 'Resumed the page.', paused: null };
      }
      case 'debugger': {
        const changes: string[] = [];
        if (a.off) {
          await clearAll(t, null);
          changes.push(
            'Removed every breakpoint, stopped pausing on exceptions and turned the debugger off.',
          );
        }
        if (a.pauseTimeoutMs !== undefined) {
          t.pauseTimeoutMs = a.pauseTimeoutMs;
          if (t.paused) schedule(t);
          changes.push(
            `Pauses now auto-resume after ${Math.round(a.pauseTimeoutMs / 1000)} s without a debugger op.`,
          );
        }
        if (a.blackbox !== undefined) {
          t.blackbox = a.blackbox;
          if (t.enabled) {
            await cmd(t.tabId, 'Debugger.setBlackboxPatterns', {
              patterns: t.blackbox ? BLACKBOX_PATTERNS : [],
            });
            await applyBlackbox(t);
          }
          changes.push(
            a.blackbox ? 'Stepping skips library code.' : 'Stepping goes into library code too.',
          );
        }
        changed();
        return withPaused(
          t,
          {
            op: a.op,
            summary: changes.length ? changes.join(' ') : 'Debugger state of this tab.',
            settings: settings(t),
            breakpoints: breakpointList(t),
          },
          false,
        );
      }
    }
  }

  /**
   * Remove the agent's breakpoints (all, or those not kept), stop exception
   * pauses, resume, turn off. Runs in the tab's queue (an op, or a cleanup
   * `endGeneration` queued), so it only ever clears the state of the
   * generation before it; it does not end a generation itself.
   */
  async function clearAll(t: TabDebug, note: string | null, onlyUnkept = false) {
    for (const bp of [...t.breakpoints.values()]) {
      if (onlyUnkept && bp.info.keep) continue;
      await removeBreakpoint(t, bp);
    }
    if (!onlyUnkept || !t.keepPauseOnExceptions) {
      if (t.pauseOnExceptions !== 'none' && t.enabled) {
        // Owed even when nothing below talks to Chromium (the page runs and a
        // kept breakpoint keeps the domain on): owe() reconciles by itself.
        void owe(t, (c) => (c.pauseOnExceptionsOff = true));
      }
      t.pauseOnExceptions = 'none';
      t.keepPauseOnExceptions = false;
    }
    await resume(t, note);
    await syncInstrumentation(t);
    await maybeDisable(t);
    changed();
  }

  function forget(tabId: number) {
    const t = tabs.get(tabId);
    if (!t) return;
    t.epoch++;
    if (t.paused?.timer) clearTimer(t.paused.timer);
    if (t.cleanup.timer) clearTimer(t.cleanup.timer);
    t.paused = null;
    t.stuck = null;
    t.unwatch?.();
    wake(t);
    tabs.delete(tabId);
  }

  function tabInfo(tabId: number, documentOrigin: string | null): DevtoolsTabInfo | null {
    const tab = browser.listTabs().find((x) => x.id === tabId);
    if (!tab) return null;
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: browser.state().activeId === tab.id,
      loading: tab.loading,
      capture: capture.attachState(tab.id),
      documentOrigin: documentOrigin ?? webOriginOf(tab.url),
    };
  }

  return {
    /** Run one debugger op on a tab; `expectOrigin` is the site the server checked. */
    async run(
      action: DevtoolsDebuggerAction,
      tabId: number | null,
      expectOrigin?: string | null,
      opts: { worktree?: string | null } = {},
    ): Promise<DevtoolsResult> {
      if (opts.worktree !== undefined) opWorktree = opts.worktree;
      const fail = (
        code: DevtoolsErrorCode,
        error: string,
        tab?: DevtoolsTabInfo | null,
      ): DevtoolsResult => ({
        ok: false,
        op: action.op,
        code,
        error,
        ...(tab !== undefined ? { tab } : {}),
      });
      if (disposed) return fail('no_window', 'The Code mode window is closed.');
      if (tabId === null || !browser.listTabs().some((x) => x.id === tabId)) {
        return fail('no_tab', 'The Browser view has no such tab. List them with {"op":"tabs"}.');
      }
      turnActive = true;
      const t = tabs.get(tabId) ?? newTab(tabId);
      // The op's one generation, from being queued to its result. Every await
      // below is followed by a check against it: a Reset, turn end or lost
      // connection while the op waits (in the queue, for the frame tree, for
      // Chromium) means the op sets nothing and reports nothing it found.
      const opEpoch = t.epoch;
      const resetMessage =
        'The debugger was reset before this op could run (the person pressed Reset, your turn ended, or the connection to the tab changed). Run it again if you still need it.';
      const run = async (): Promise<DevtoolsResult> => {
        if (t.epoch !== opEpoch) return fail('busy', resetMessage, tabInfo(tabId, t.mainOrigin));
        const origin = await refreshFrames(t);
        if (t.epoch !== opEpoch) return fail('busy', resetMessage, tabInfo(tabId, origin));
        if (expectOrigin !== undefined) {
          const url = browser.listTabs().find((x) => x.id === tabId)?.url ?? '';
          const nowOrigin = origin ?? webOriginOf(url);
          if (nowOrigin !== expectOrigin) {
            return fail(
              'tab_changed',
              `The tab moved to another site (${nowOrigin ?? 'a page with no site'}) before the op ran. Run the op again.`,
              tabInfo(tabId, origin),
            );
          }
        }
        // State set up on another site (a navigation the events did not show)
        // goes first; that ends the generation, so the op does not run on it.
        if (hasState(t) && origin !== t.boundOrigin) {
          invalidate(t);
          await clearAll(t, leftSiteNote(t, origin));
          return fail(
            'tab_changed',
            'The tab left the site the debugger was set up on, so its breakpoints and exception pausing were removed. Run the op again.',
            tabInfo(tabId, origin),
          );
        }
        // Any debugger op keeps a pause alive: the agent is working on it.
        if (t.paused) schedule(t);
        const nav = t.navSeq;
        let data: DevtoolsDebuggerData | null = null;
        let error: DebugError | null = null;
        try {
          data = await runOp(t, action, opEpoch);
        } catch (err) {
          error =
            err instanceof DebugError
              ? err
              : new DebugError('failed', (err as Error)?.message ?? String(err));
        }
        // The document the op worked on must still be the one that was checked:
        // the result carries the origin read now, never the one from before.
        const after = await refreshFrames(t);
        const tab = tabInfo(tabId, after);
        const notes = t.notes.splice(0);
        if (t.navSeq !== nav || after !== origin) {
          if (data && devtoolsDebuggerActionKind(action) === 'none') {
            return {
              ok: true,
              tab,
              data: {
                op: data.op,
                summary: data.summary,
                ...(data.settings ? { settings: data.settings } : {}),
                ...(data.breakpoints
                  ? { breakpoints: breakpointList(t).map((b) => ({ ...b, locations: [] })) }
                  : {}),
                notes: [...notes, 'The page navigated while the op ran.'],
              },
            };
          }
          t.notes.unshift(...notes);
          return fail(
            'tab_changed',
            'The page navigated while the op ran, so nothing it read is shown. Run the op again.',
            tab,
          );
        }
        if (error) return fail(error.code, error.message, tab);
        if (t.epoch !== opEpoch && devtoolsDebuggerActionKind(action) !== 'none') {
          // Reset (or the end of the turn) landed while it ran: what it found is gone.
          t.notes.unshift(...notes);
          return fail(
            'busy',
            'The debugger was reset while the op ran (the person pressed Reset, your turn ended, or the tab left the site). Run it again if you still need it.',
            tab,
          );
        }
        if (notes.length) data!.notes = [...notes, ...(data!.notes ?? [])];
        const pending = pendingCleanup(t);
        if (pending.length && action.op !== 'resume') {
          data!.details = [
            ...(data!.details ?? []),
            `Not confirmed by Chromium yet (retrying on its own): ${pending.join(', ')}.`,
          ];
        }
        return { ok: true, tab, data: data! };
      };
      const next = t.queue.then(run, run);
      t.queue = next.catch(() => {});
      return next;
    },
    /** Whether the agent has the tab paused; page ops wait until it resumes. */
    isPaused: (tabId: number) => {
      const t = tabs.get(tabId);
      return !!(t?.paused || t?.stuck);
    },
    /**
     * The agent's interaction with the session started (the server's agent
     * active message): pauses of kept breakpoints are the agent's again.
     */
    turnStarted(): void {
      turnActive = true;
    },
    /**
     * The agent's turn ended: resume, and drop breakpoints and exception
     * pausing that were not set with `keep`.
     */
    async turnEnded(): Promise<void> {
      turnActive = false;
      await Promise.all(
        [...tabs.values()].map((t) =>
          endGeneration(
            t,
            t.paused ? 'Your turn ended while the page was paused, so it was resumed.' : null,
            true,
          ),
        ),
      );
    },
    /** The person pressed Resume in the Browser view; it wins. */
    async resumeByHuman(tabId: number): Promise<void> {
      const t = tabs.get(tabId);
      if (!t?.paused && !t?.stuck) return;
      await resume(
        t,
        'The person pressed Resume in the Browser view, so the page is running again.',
      );
      await enqueue(t, () => maybeDisable(t));
    },
    /** The person pressed Reset: every breakpoint goes and the page runs. */
    async resetByHuman(tabId: number): Promise<void> {
      const t = tabs.get(tabId);
      if (!t) return;
      const had = t.breakpoints.size || t.pauseOnExceptions !== 'none' || t.paused;
      await endGeneration(t, null, false);
      if (had)
        t.notes.push(
          'The person pressed Reset in the Browser view: your breakpoints were removed, exceptions no longer pause and the page runs.',
        );
    },
    /** The recorder's connection changed: Chromium dropped breakpoints and resumed when it was not the same one. */
    connectionChanged(tabId: number): void {
      const t = tabs.get(tabId);
      if (!t) return;
      const attach = capture.attachState(tabId);
      if (!t.enabled) {
        // An op may be turning the debugger on over the connection that just changed.
        t.epoch++;
        return;
      }
      if (attach?.state === 'recording' && attach.since === t.attachedSince) return;
      const had = t.breakpoints.size || t.paused || t.pauseOnExceptions !== 'none';
      dropState(
        t,
        !had
          ? null
          : attach?.state === 'paused'
            ? 'The person paused recording for this tab, which disconnected the debugger: your breakpoints are gone and the page runs.'
            : 'The DevTools connection to the tab dropped (DevTools may have been opened on it): your breakpoints are gone and the page runs.',
      );
    },
    tabClosed(tabId: number): void {
      forget(tabId);
    },
    /** The window is closing: resume every paused tab and turn the debugger off. */
    dispose(): void {
      if (disposed) return;
      disposed = true;
      // Best effort: the tabs' webContents go with the window, and a debugger
      // client that detaches makes Chromium resume the page and drop its breakpoints.
      for (const t of [...tabs.values()]) {
        if (t.paused) void cmd(t.tabId, 'Debugger.resume', {}).catch(() => {});
        if (t.enabled) void cmd(t.tabId, 'Debugger.disable').catch(() => {});
        forget(t.tabId);
      }
    },
    /** For the Browser view: the badge words, its tooltip lines, and the agent's pause. */
    tabStatus(tabId: number): {
      badge: string | null;
      detail: string[];
      paused: { where: string; reason: string; autoResumeAt: number } | null;
    } {
      const t = tabs.get(tabId);
      if (!t) return { badge: null, detail: [], paused: null };
      const list = [...t.breakpoints.values()];
      const badge = debuggerBadgeText({
        breakpoints: list.filter((b) => !b.info.log).length,
        logpoints: list.filter((b) => b.info.log).length,
        pauseOnExceptions: t.pauseOnExceptions,
      });
      const detail = list.map((b) => describeBreakpoint(b.info));
      if (t.pauseOnExceptions !== 'none') detail.push(`Pause on ${t.pauseOnExceptions} exceptions`);
      let paused = null;
      if (!t.paused && t.stuck) {
        paused = {
          where: t.stuck.reason,
          reason: 'not released yet',
          autoResumeAt: now() + CLEANUP_RETRY_LATER_MS,
        };
      }
      if (t.paused) {
        const cf = t.paused.params?.callFrames?.[0];
        const where = t.paused.top
          ? frameWhere(t.paused.top)
          : cf
            ? `${String(cf.url || t.sources.script(String(cf.location?.scriptId ?? ''))?.url || 'script').replace(/\?.*$/, '')}:${Number(cf.location?.lineNumber ?? 0) + 1}`
            : 'a script';
        paused = {
          where,
          reason: String(t.paused.params?.reason ?? 'other'),
          autoResumeAt: t.paused.deadline,
        };
      }
      return { badge, detail, paused };
    },
  };
}

export type BrowserDebugger = ReturnType<typeof createBrowserDebugger>;

/**
 * The session whose agent interaction is over, when a message from the
 * bundled server says so (server/devtools/agent-activity.ts): its CLIs
 * exited, the ReAct actions they emitted ran, and no continuation follows.
 */
export function agentActiveOf(msg: unknown): string | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.type !== DESKTOP_RUNNER_IPC_AGENT_ACTIVE) return null;
  return typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : null;
}

export function agentIdleOf(msg: unknown): string | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.type !== DESKTOP_RUNNER_IPC_AGENT_IDLE) return null;
  return typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : null;
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
  } catch {
    return false;
  }
}
