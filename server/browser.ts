/**
 * Shared Playwright browser plumbing.
 *
 * Centralizes Chromium lifecycle for agent chat sessions. Higher-level
 * tools live in `browser-tools.ts` and drive a session through the
 * `BrowserSession` handle returned from `launchBrowserSession()`.
 *
 * Design notes:
 *   • Each call to `launchBrowserSession()` spins up a dedicated Playwright
 *     Chromium + BrowserContext. That gives every agent session cookie/storage
 *     isolation — two agents acting on the same URL cannot see each other's
 *     auth state.
 *   • Navigate / screenshot / selector click use Playwright. Natural-language
 *     `act` / `extract` may still talk to Stagehand when a test fake (or a
 *     future attach) provides `session.stagehand`.
 *   • A module-level `sessions` registry tracks live sessions so that a
 *     graceful process shutdown can close all of them in one call.
 *   • Global concurrency, idle auto-close, the single CDP Fetch guard (ad /
 *     tracker blocking + document URL policy), the download listener, and
 *     operator audit lines are configured via `AppConfig`
 *     (`browserMaxConcurrentContexts`, `browserIdleTimeoutMs`, …).
 *   • The `playwright` import is deferred to the first launch so
 *     `import './browser.js'` stays cheap at module-load time.
 */

import { installBrowserDialogs, disposeBrowserDialogs } from './browser-dialogs.js';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import {
  browserAllowDownloadsFromConfig,
  browserBlockAdsTrackersFromConfig,
  getBrowserIdleTimeoutMs,
  getBrowserMaxConcurrentContexts,
} from './browser-host-policy.js';
import {
  startBrowserEgressProxy,
  type BrowserConfinement,
  type BrowserEgressProxy,
} from './browser-egress-proxy.js';
import { installBrowserSessionHardening } from './browser-session-hardening.js';
import { installContextFetchGuard, type CdpSessionLike } from './browser-context-fetch-guard.js';
import {
  openBrowserProfileBinding,
  type BrowserProfileBinding,
} from './browser-profile-binding.js';
import type { BrowserProfileKey } from './browser-profiles-store.js';
import { applyBrowserScreen, type BrowserScreen } from './browser-screen.js';

// Public defaults

/** Sensible default viewport for AI-agent browsing — roughly a laptop. */
export const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

/** Default per-operation timeout applied to navigation, act(), extract(). */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Chromium flags required for reliable headless operation on the EC2 Linux
 * hosts. `--no-sandbox` is mandatory because the agenthub user does not have
 * the CAP_SYS_ADMIN capability needed for Chromium's sandbox. The remaining
 * flags avoid /dev/shm size limits and GPU probes that have no effect on a
 * headless server.
 */
export const DEFAULT_CHROMIUM_ARGS: readonly string[] = Object.freeze([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
]);

// Types

export interface BrowserSessionOptions {
  /** Run without a visible window. Defaults to `true`. */
  headless?: boolean;
  /** Viewport dimensions. Defaults to {@link DEFAULT_VIEWPORT}. */
  viewport?: { width: number; height: number };
  /** Per-operation timeout in milliseconds. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Chromium CLI args. Overrides — does NOT extend — {@link DEFAULT_CHROMIUM_ARGS}. */
  args?: readonly string[];
  /**
   * Path to the Chromium/Chrome executable. When omitted we fall back to the
   * Chromium binary managed by the `playwright` npm package (installed via
   * `npx playwright install chromium`). This keeps us self-contained and
   * avoids requiring a system-level `google-chrome` install on hosts like
   * our EC2 box.
   */
  executablePath?: string;
  /**
   * Optional LLM model name for Stagehand act()/extract() when a Stagehand
   * instance is attached to the session. Navigate / screenshot do not use it.
   */
  model?: string;
  /** Optional stable session id — useful when the caller already owns one (agent session id). */
  id?: string;
  /**
   * Saved browser profile to load at launch and write back while open. Only
   * the public-web agent browser passes this; preview and design surfaces
   * never do, and ids under those prefixes are refused regardless.
   */
  profile?: BrowserProfileKey;
  /**
   * Keep pages off this machine's own addresses, except the returned origin
   * (see browser-egress-proxy.ts). For a browser whose app runs elsewhere.
   */
  hubGuard?: { allowedOrigin: () => string; confine?: BrowserConfinement };
  /**
   * Device to emulate from this step on; null is the browser's own size. Unlike
   * the other options it is applied before every step, not only at launch.
   */
  screen?: BrowserScreen | null;
}

/**
 * A live browser session handle.
 *
 * `page` / `context` are Playwright objects in production (typed `unknown` so
 * this module does not pull Playwright types into every consumer). Test fakes
 * may omit them and provide `stagehand` with `context.activePage()` instead.
 */
export interface BrowserSession {
  id: string;
  /** Playwright Page (production). */
  page?: unknown;
  /** Playwright BrowserContext (production) — hardening + CDP. */
  context?: unknown;
  /**
   * Optional Stagehand instance for natural-language act/extract fallback.
   * Production launches do not attach one; unit tests still register fakes.
   */
  stagehand?: unknown;
  createdAt: number;
  /** Saved-profile binding when the session was launched with one. */
  profile?: Pick<BrowserProfileBinding, 'writable' | 'takeNotice' | 'save'>;
  /** Per-op timeout used for navigation waits (see {@link BrowserSessionOptions.timeoutMs}). */
  timeoutMs: number;
  close: () => Promise<void>;
}

// Shared defaults object

/**
 * The canonical default options passed to `new Stagehand(...)`. Exported so
 * tests can assert on them and so higher-level modules (audit logs, UI)
 * can surface the active configuration.
 */
export const DEFAULT_STAGEHAND_OPTIONS = Object.freeze({
  env: 'LOCAL' as const,
  verbose: 0 as const,
  localBrowserLaunchOptions: Object.freeze({
    headless: true,
    viewport: DEFAULT_VIEWPORT,
    args: DEFAULT_CHROMIUM_ARGS,
    chromiumSandbox: false,
    // `connectTimeoutMs` covers the CDP handshake; per-action timeouts are
    // applied separately via `actTimeoutMs` and `domSettleTimeout`.
    connectTimeoutMs: DEFAULT_TIMEOUT_MS,
  }),
  actTimeoutMs: DEFAULT_TIMEOUT_MS,
  domSettleTimeout: DEFAULT_TIMEOUT_MS,
});

// Options builder (pure / test-friendly)

type StagehandOptions = {
  env: 'LOCAL';
  verbose: 0 | 1 | 2;
  localBrowserLaunchOptions: {
    headless: boolean;
    viewport: { width: number; height: number };
    args: string[];
    chromiumSandbox: boolean;
    connectTimeoutMs: number;
    executablePath?: string;
  };
  actTimeoutMs: number;
  domSettleTimeout: number;
  model?: string;
};

/**
 * Resolve a default Chromium executable path by asking the `playwright`
 * package where it installed its managed binary. Isolated as a function so
 * unit tests can stub it out without importing the full Playwright runtime.
 *
 * Returns `undefined` if Playwright cannot resolve a path — in that case
 * launch fails rather than probing system Chrome.
 */
export async function resolveDefaultChromiumPath(): Promise<string | undefined> {
  try {
    const pw = (await import('playwright')) as {
      chromium: { executablePath: () => string };
    };
    return pw.chromium.executablePath();
  } catch {
    return undefined;
  }
}

/**
 * Build a one-line, human-readable diagnostic describing how Chromium will be
 * located for a launch. Surfaced in the error message (and a server log) when
 * Chromium launch fails, so a bare `ECONNREFUSED` / spawn error becomes
 * actionable: it tells you the resolved executable path, whether that path
 * actually exists on disk, and the value of `PLAYWRIGHT_BROWSERS_PATH` (the env
 * that pins the browser location across image build vs. runtime).
 *
 * Side-effect-free apart from a single `existsSync` stat, so it is
 * cheap to call on the error path.
 */
export function describeChromiumLaunchEnv(executablePath: string | undefined): string {
  const browsersPath =
    process.env.PLAYWRIGHT_BROWSERS_PATH || '(unset → defaults to ~/.cache/ms-playwright)';
  let execNote: string;
  if (!executablePath) {
    execNote = 'executablePath=(unresolved — Playwright Chromium is not installed)';
  } else {
    const exists = existsSync(executablePath) ? 'exists' : 'MISSING ON DISK';
    execNote = `executablePath=${executablePath} [${exists}]`;
  }
  return `PLAYWRIGHT_BROWSERS_PATH=${browsersPath}; ${execNote}`;
}

/**
 * Merge caller overrides onto {@link DEFAULT_STAGEHAND_OPTIONS} and return
 * a plain (non-frozen, mutation-safe) object suitable for handing to the
 * Stagehand constructor.
 *
 * This is exported separately from `launchBrowserSession` so unit tests
 * can assert merge behavior without spinning up Chromium.
 */
export function buildStagehandOptions(opts: BrowserSessionOptions = {}): StagehandOptions {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result: StagehandOptions = {
    env: 'LOCAL',
    verbose: 0,
    localBrowserLaunchOptions: {
      headless: opts.headless ?? DEFAULT_STAGEHAND_OPTIONS.localBrowserLaunchOptions.headless,
      viewport: opts.viewport ?? DEFAULT_VIEWPORT,
      args: [...(opts.args ?? DEFAULT_CHROMIUM_ARGS)],
      chromiumSandbox: false,
      connectTimeoutMs: timeout,
    },
    actTimeoutMs: timeout,
    domSettleTimeout: timeout,
  };
  if (opts.executablePath) result.localBrowserLaunchOptions.executablePath = opts.executablePath;
  if (opts.model) result.model = opts.model;
  return result;
}

// Session registry

/**
 * Preview and design browsers are host-internal surfaces: they must never
 * see or persist the owner's logins.
 */
export function profileAllowedForBrowserSessionId(id: string): boolean {
  return !id.startsWith('preview:') && !id.startsWith('design:');
}

const sessions = new Map<string, BrowserSession>();
/** In-flight {@link launchBrowserSession} for pinned ids — prevents duplicate Chromium for concurrent callers. */
const launchInFlight = new Map<string, Promise<BrowserSession>>();
/** In-flight launches reserved against the cap (incremented before the gate; includes init before {@link sessions} insert). */
let pendingBrowserConstruction = 0;
/** Auto-close timers — one per live {@link BrowserSession} id. */
const idleCloseTimerBySessionId = new Map<string, NodeJS.Timeout>();
/** In-flight host browser (`runBrowserReActStep`) nesting — idle close defers until zero. */
const activeBrowserToolOpsBySessionId = new Map<string, number>();
/** Non-agent holds (a pending sign-in handoff) that also defer idle close. */
const idleHoldsBySessionId = new Map<string, number>();
/** Last time each live session finished a step or was otherwise touched (epoch ms). */
const lastActivityAtBySessionId = new Map<string, number>();

// Lifecycle listeners

export type BrowserSessionLifecycleEvent =
  | { type: 'registered'; id: string; session: BrowserSession }
  | { type: 'closed'; id: string };

const lifecycleListeners = new Set<(ev: BrowserSessionLifecycleEvent) => void>();

export interface BrowserToolOpActivityEvent {
  type: 'entered' | 'ended';
  id: string;
  /** Not an agent step: a person watching holds the browser open. */
  viewer?: boolean;
}

const opActivityListeners = new Set<(ev: BrowserToolOpActivityEvent) => void>();

/** Work a launch waits for before returning the browser, each bounded by this. */
export const BROWSER_LAUNCH_HOOK_TIMEOUT_MS = 3000;
type BrowserHook = (session: BrowserSession) => Promise<unknown>;
const launchHooks = new Set<BrowserHook>();
/** How long closing a browser waits for the close hooks. */
export const BROWSER_CLOSE_HOOK_TIMEOUT_MS = 5000;
const closeHooks = new Set<BrowserHook>();
let artifactsDirFor: ((id: string) => string | undefined) | null = null;

/**
 * Run `hook` on every launched browser before the launch returns it, so the
 * first op runs after it (the page recorder must be listening before the
 * first navigation). Bounded and best effort: a slow or failing hook never
 * fails the launch. Returns the unregister.
 */
export function addBrowserLaunchHook(hook: BrowserHook): () => void {
  launchHooks.add(hook);
  return () => {
    launchHooks.delete(hook);
  };
}

/**
 * Run `hook` on every browser from {@link launchBrowserSession} while its page
 * is still open, before it closes for any reason. Bounded and best effort: the
 * browser closes when the time is up. Returns the unregister.
 */
export function addBrowserCloseHook(hook: BrowserHook): () => void {
  closeHooks.add(hook);
  return () => {
    closeHooks.delete(hook);
  };
}

/**
 * Where Playwright keeps the files of the browser about to be launched under
 * an id. It leaves a directory given here alone when the browser closes or
 * dies, and deletes its own.
 */
export function setBrowserArtifactsDirResolver(
  resolve: ((id: string) => string | undefined) | null,
): void {
  artifactsDirFor = resolve;
}

function resolveArtifactsDir(id: string): string | undefined {
  try {
    return artifactsDirFor?.(id);
  } catch (err) {
    console.warn(`[browser] artifacts directory for ${id} failed: ${String(err)}`);
    return undefined;
  }
}

async function runHooks(
  what: string,
  hooks: ReadonlySet<BrowserHook>,
  session: BrowserSession,
  timeoutMs: number,
): Promise<void> {
  await Promise.all(
    [...hooks].map((hook) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        Promise.resolve()
          .then(() => hook(session))
          .catch((err: unknown) => console.warn(`[browser] ${what} hook failed: ${String(err)}`)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
    }),
  );
}

/**
 * Observe browser sessions entering / leaving the registry. Used by the live
 * screencast feed so a viewer pane opened before the agent's first `browser`
 * action attaches the moment Chromium comes up, and drops cleanly when the
 * session closes (idle timeout, explicit `close` op, shutdown).
 */
export function subscribeBrowserSessionLifecycle(
  listener: (ev: BrowserSessionLifecycleEvent) => void,
): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

/**
 * Observe in-flight agent browser/preview ops. The Agent browser pane uses
 * this to follow whichever Chromium the agent is driving (public-web vs
 * preview) without waiting for a registry register/close.
 */
export function subscribeBrowserToolOpActivity(
  listener: (ev: BrowserToolOpActivityEvent) => void,
): () => void {
  opActivityListeners.add(listener);
  return () => {
    opActivityListeners.delete(listener);
  };
}

function emitBrowserToolOpActivity(ev: BrowserToolOpActivityEvent): void {
  for (const l of Array.from(opActivityListeners)) {
    try {
      l(ev);
    } catch (err) {
      console.warn(`[browser] op-activity listener failed: ${String(err)}`);
    }
  }
}

function emitBrowserSessionLifecycle(ev: BrowserSessionLifecycleEvent): void {
  for (const l of Array.from(lifecycleListeners)) {
    try {
      l(ev);
    } catch (err) {
      console.warn(`[browser] lifecycle listener failed: ${String(err)}`);
    }
  }
}

const pageChangedListeners = new Set<(id: string) => void>();

/**
 * Observe a registered browser switching the page it shows. Sessions whose
 * page is fixed at launch fire this only when the page's screen size changes;
 * the script browser does whenever the agent's script opens, navigates or
 * closes a page.
 */
export function subscribeBrowserSessionPageChanged(listener: (id: string) => void): () => void {
  pageChangedListeners.add(listener);
  return () => {
    pageChangedListeners.delete(listener);
  };
}

export function notifyBrowserSessionPageChanged(id: string): void {
  if (!sessions.has(id)) return;
  for (const l of Array.from(pageChangedListeners)) {
    try {
      l(id);
    } catch (err) {
      console.warn(`[browser] page-changed listener failed: ${String(err)}`);
    }
  }
}

const screenChangingHooks = new Set<(id: string) => void>();

/**
 * Run `hook` right before a browser's screen changes, for whoever must not take
 * pictures of the change itself. It must not throw. Returns the unregister.
 */
export function addBrowserScreenChangingHook(hook: (id: string) => void): () => void {
  screenChangingHooks.add(hook);
  return () => {
    screenChangingHooks.delete(hook);
  };
}

/**
 * Give an open browser the screen its next step needs. Resolves to whether it
 * changed; the video and the live view then start over at the new size.
 */
export async function setBrowserSessionScreen(
  session: BrowserSession,
  screen: BrowserScreen | null,
): Promise<boolean> {
  const changed = await applyBrowserScreen(session, screen, () => {
    for (const hook of screenChangingHooks) hook(session.id);
  });
  if (changed) notifyBrowserSessionPageChanged(session.id);
  return changed;
}

/** Number of in-flight agent `browser` steps against `id` (0 when idle or unknown). */
export function browserToolOpsInFlight(id: string): number {
  return activeBrowserToolOpsBySessionId.get(id) ?? 0;
}

/**
 * Pick the live session that has sat idle longest and is safe to close: no
 * agent step in flight and no hold (sign-in handoff, pane viewer). Returns
 * null when every session is busy.
 */
export function pickBrowserSessionToEvict(now: number = Date.now()): string | null {
  let best: string | null = null;
  let bestAt = Number.POSITIVE_INFINITY;
  for (const id of sessions.keys()) {
    if ((activeBrowserToolOpsBySessionId.get(id) ?? 0) > 0) continue;
    if ((idleHoldsBySessionId.get(id) ?? 0) > 0) continue;
    const at = lastActivityAtBySessionId.get(id) ?? now;
    if (at < bestAt) {
      bestAt = at;
      best = id;
    }
  }
  return best;
}

function clearBrowserIdleTimer(id: string): void {
  const t = idleCloseTimerBySessionId.get(id);
  if (t) clearTimeout(t);
  idleCloseTimerBySessionId.delete(id);
}

function scheduleBrowserIdleClose(id: string): void {
  clearBrowserIdleTimer(id);
  lastActivityAtBySessionId.set(id, Date.now());
  const ms = getBrowserIdleTimeoutMs();
  const t = setTimeout(() => {
    idleCloseTimerBySessionId.delete(id);
    if (
      (activeBrowserToolOpsBySessionId.get(id) ?? 0) > 0 ||
      (idleHoldsBySessionId.get(id) ?? 0) > 0
    ) {
      scheduleBrowserIdleClose(id);
      return;
    }
    void closeBrowserSession(id).catch(() => {});
  }, ms);
  idleCloseTimerBySessionId.set(id, t);
}

/**
 * Keep `id` open past its idle timeout without counting as an agent step, so
 * the human can still drive the pane (sign-in handoff). Returns the release.
 */
export function holdBrowserSessionOpen(id: string): () => void {
  idleHoldsBySessionId.set(id, (idleHoldsBySessionId.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (idleHoldsBySessionId.get(id) ?? 1) - 1;
    if (n <= 0) idleHoldsBySessionId.delete(id);
    else idleHoldsBySessionId.set(id, n);
    bumpBrowserSessionActivity(id);
  };
}

/**
 * Mark the beginning of `runBrowserReActStep`; pairs with {@link notifyBrowserToolOpEnded}.
 * `viewer`: a watching person's hold, not an agent step. Pass it to both.
 */
export function incrementBrowserToolOpEntered(
  chatSessionId: string,
  opts: { viewer?: boolean } = {},
): void {
  activeBrowserToolOpsBySessionId.set(
    chatSessionId,
    (activeBrowserToolOpsBySessionId.get(chatSessionId) ?? 0) + 1,
  );
  emitBrowserToolOpActivity({ type: 'entered', id: chatSessionId, ...opts });
}

/** Mark the end of `runBrowserReActStep` and restart the idle countdown from completion. */
export function notifyBrowserToolOpEnded(
  chatSessionId: string,
  opts: { viewer?: boolean } = {},
): void {
  const prior = activeBrowserToolOpsBySessionId.get(chatSessionId) ?? 0;
  const n = Math.max(0, prior - 1);
  if (n <= 0) activeBrowserToolOpsBySessionId.delete(chatSessionId);
  else activeBrowserToolOpsBySessionId.set(chatSessionId, n);
  bumpBrowserSessionActivity(chatSessionId);
  emitBrowserToolOpActivity({ type: 'ended', id: chatSessionId, ...opts });
}

/**
 * Restart the idle auto-close countdown (`browserIdleTimeoutMs`) starting **now**.
 * Idle teardown is deferred while any {@link incrementBrowserToolOpEntered} pairing is pending.
 *
 * Typical callers: notifyBrowserToolOpEnded (browser-tools after each completed step).
 */
export function bumpBrowserSessionActivity(id: string): void {
  if (!sessions.has(id)) return;
  scheduleBrowserIdleClose(id);
}

type PlaywrightPage = {
  setDefaultTimeout?: (ms: number) => void;
  setDefaultNavigationTimeout?: (ms: number) => void;
  close?: () => Promise<void>;
};

type PlaywrightContext = {
  storageState?: (opts: { indexedDB: boolean }) => Promise<unknown>;
  newPage: () => Promise<PlaywrightPage>;
  close: () => Promise<void>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  route?: (pattern: string, handler: (...args: unknown[]) => unknown) => Promise<unknown>;
  newCDPSession?: (page: PlaywrightPage) => Promise<CdpSessionLike>;
};

type PlaywrightBrowser = {
  newContext: (opts?: {
    viewport?: { width: number; height: number };
    storageState?: unknown;
  }) => Promise<PlaywrightContext>;
  newBrowserCDPSession?: () => Promise<CdpSessionLike>;
  close: () => Promise<void>;
};

type PlaywrightChromium = {
  executablePath: () => string;
  launch: (opts: {
    headless?: boolean;
    executablePath?: string;
    args?: string[];
    artifactsDir?: string;
    proxy?: { server: string; bypass?: string };
    handleSIGINT?: boolean;
    handleSIGTERM?: boolean;
    handleSIGHUP?: boolean;
  }) => Promise<PlaywrightBrowser>;
};

async function loadPlaywrightChromium(): Promise<PlaywrightChromium> {
  const pw = (await import('playwright')) as unknown as { chromium: PlaywrightChromium };
  return pw.chromium;
}

/** Test-only: leftover from the Stagehand launcher — kept so older tests still import it. */
export function __resetStagehandLoaderForTests(): void {
  /* Playwright launch has no constructor cache. */
}

/**
 * Capacity gate evaluated **after** this launch has reserved a slot (`pendingBrowserConstruction++`),
 * eliminating a TOCTOU where parallel callers observed `pending === 0` before any reservation.
 *
 * Exported for invariant tests in `browser-launch-capacity-gate.test.ts`.
 */
export function exceedsBrowserConcurrencyAfterReservation(
  liveSessionsCount: number,
  pendingIncludingThisReservation: number,
  maxContexts: number,
): boolean {
  return liveSessionsCount + pendingIncludingThisReservation > maxContexts;
}

/**
 * Launch an isolated browser session. Each call creates a fresh Playwright
 * Chromium + BrowserContext so sessions do not share cookies, local storage,
 * or service-worker caches.
 *
 * When `opts.id` is set, concurrent calls with the same id share one launch
 * (singleflight) and reuse an existing registered session if present.
 * Unpinned launches always create a new browser.
 *
 * Throws if Chromium is not installed or Playwright fails to launch.
 */
export async function launchBrowserSession(
  opts: BrowserSessionOptions = {},
): Promise<BrowserSession> {
  const pinnedId = opts.id;
  if (pinnedId) {
    // In flight first: a browser registered but still running its launch
    // hooks is returned to every caller only once they finish.
    let inflight = launchInFlight.get(pinnedId);
    if (!inflight) {
      const hit = sessions.get(pinnedId);
      if (hit) return hit;
      inflight = launchWithHooks(opts).finally(() => {
        launchInFlight.delete(pinnedId);
      });
      launchInFlight.set(pinnedId, inflight);
    }
    return inflight;
  }
  return launchWithHooks(opts);
}

/**
 * Launch, then run the launch hooks. The hooks run after the launch gave
 * back its construction reservation, so the browser counts once (as live)
 * against capacity meanwhile, and under a hold so the capacity reclaim of
 * an overlapping launch never closes it before it is returned.
 */
async function launchWithHooks(opts: BrowserSessionOptions): Promise<BrowserSession> {
  const session = await performLaunchBrowserSession(opts);
  if (launchHooks.size === 0) return session;
  const release = holdBrowserSessionOpen(session.id);
  try {
    await runHooks('launch', launchHooks, session, BROWSER_LAUNCH_HOOK_TIMEOUT_MS);
  } finally {
    release();
  }
  return session;
}

/**
 * Drop `session`'s registry entry and per-id state, but only while it is
 * still the one registered under `id`. A close that finishes after another
 * launch took the id over must not unregister, untime or un-count that one.
 */
function releaseRegistration(id: string, session: BrowserSession): void {
  disposeBrowserDialogs(session);
  if (sessions.get(id) !== session) return;
  clearBrowserIdleTimer(id);
  activeBrowserToolOpsBySessionId.delete(id);
  sessions.delete(id);
  emitBrowserSessionLifecycle({ type: 'closed', id });
}

/**
 * Reclaim idle browsers until this (already reserved) launch fits, or throw.
 * Callers hold a `pendingBrowserConstruction` reservation around it.
 */
async function makeRoomForReservedLaunch(): Promise<void> {
  const maxContexts = getBrowserMaxConcurrentContexts();
  // At capacity, reclaim the longest-idle browser rather than refusing: the
  // idle window is long so a human can finish a form between turns, and that
  // must not lock other sessions out of a browser.
  while (
    exceedsBrowserConcurrencyAfterReservation(
      sessions.size,
      pendingBrowserConstruction,
      maxContexts,
    )
  ) {
    const victim = pickBrowserSessionToEvict();
    if (!victim) break;
    console.warn(`[browser] At capacity (${maxContexts}); closing idle session ${victim}`);
    await closeBrowserSession(victim).catch(() => false);
    if (sessions.has(victim)) break;
  }
  if (
    exceedsBrowserConcurrencyAfterReservation(
      sessions.size,
      pendingBrowserConstruction,
      maxContexts,
    )
  ) {
    throw new Error(
      `Host browser capacity reached (${maxContexts} concurrent contexts). Close an idle browser session or retry later.`,
    );
  }
}

async function performLaunchBrowserSession(opts: BrowserSessionOptions): Promise<BrowserSession> {
  pendingBrowserConstruction++;
  try {
    await makeRoomForReservedLaunch();
    const chromium = await loadPlaywrightChromium();
    const effectiveOpts: BrowserSessionOptions = { ...opts };
    if (!effectiveOpts.executablePath) {
      effectiveOpts.executablePath = await resolveDefaultChromiumPath();
    }
    const timeoutMs = effectiveOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const launchDiag = describeChromiumLaunchEnv(effectiveOpts.executablePath);
    const id = opts.id ?? randomUUID();
    const profileBinding =
      opts.profile && profileAllowedForBrowserSessionId(id)
        ? openBrowserProfileBinding(opts.profile, id)
        : null;
    let browser: PlaywrightBrowser | undefined;
    let context: PlaywrightContext | undefined;
    let page: PlaywrightPage | undefined;
    let egressProxy: BrowserEgressProxy | undefined;
    try {
      if (opts.hubGuard) {
        egressProxy = await startBrowserEgressProxy(opts.hubGuard.allowedOrigin, {
          confine: opts.hubGuard.confine,
        });
      }
      const artifactsDir = resolveArtifactsDir(id);
      browser = await chromium.launch({
        headless:
          effectiveOpts.headless ?? DEFAULT_STAGEHAND_OPTIONS.localBrowserLaunchOptions.headless,
        executablePath: effectiveOpts.executablePath,
        args: [...(effectiveOpts.args ?? DEFAULT_CHROMIUM_ARGS)],
        ...(artifactsDir ? { artifactsDir } : {}),
        // Chromium skips a proxy for loopback unless told not to.
        ...(egressProxy ? { proxy: { server: egressProxy.url, bypass: '<-loopback>' } } : {}),
        // Playwright's own signal handlers kill Chromium before our shutdown
        // hook can save the profile; the hook closes these sessions instead.
        ...(profileBinding
          ? { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
          : {}),
      });
      const viewport = effectiveOpts.viewport ?? DEFAULT_VIEWPORT;
      if (profileBinding?.initialState) {
        try {
          context = await browser.newContext({
            viewport,
            storageState: profileBinding.initialState,
          });
        } catch (stateErr) {
          console.warn(
            `[browser] Saved profile rejected by Chromium, starting fresh: ${
              stateErr instanceof Error ? stateErr.name : 'error'
            }`,
          );
        }
      }
      context ??= await browser.newContext({ viewport });
      try {
        await installBrowserSessionHardening(context, {
          allowDownloads: browserAllowDownloadsFromConfig(),
        });
      } catch (hardErr) {
        console.warn(`[browser] Session hardening (downloads) failed: ${String(hardErr)}`);
      }
      page = await context.newPage();
      page.setDefaultTimeout?.(timeoutMs);
      page.setDefaultNavigationTimeout?.(timeoutMs);
      // Before the launch hooks, so the video starts at this size.
      if (opts.screen) await applyBrowserScreen({ page, context }, opts.screen);
      // The single CDP Fetch owner for this browser: ad/tracker blocking plus
      // the mutable document URL policy that navigate-time and
      // preview-origin-pin callers install into it. It is attached to the
      // browser, not the page: a page's session never sees the first request of
      // a popup that page opens, so the popup could reach a blocked address.
      if (browser.newBrowserCDPSession || context.newCDPSession) {
        try {
          const cdp = browser.newBrowserCDPSession
            ? await browser.newBrowserCDPSession()
            : await context.newCDPSession!(page);
          await installContextFetchGuard(context, cdp, {
            blockAdsTrackers: browserBlockAdsTrackersFromConfig(),
          });
        } catch (guardErr) {
          console.warn(
            `[browser] Context Fetch guard (ad-block + document policy) failed: ${String(guardErr)}`,
          );
        }
      }
    } catch (initErr) {
      const msg = initErr instanceof Error ? initErr.message : String(initErr);
      // No context reached the binding, so close() only releases the lease.
      await profileBinding?.close().catch(() => {});
      egressProxy?.close();
      try {
        await page?.close?.();
      } catch {
        /* already dead */
      }
      try {
        await context?.close();
      } catch {
        /* already dead */
      }
      try {
        await browser?.close();
      } catch {
        /* already dead */
      }
      console.warn(`[browser] Playwright launch failed: ${msg} — ${launchDiag}`);
      throw new Error(`Chromium launch failed: ${msg}. ${launchDiag}`);
    }
    if (!browser || !context || !page) {
      await profileBinding?.close().catch(() => {});
      throw new Error(`Chromium launch failed: incomplete Playwright session. ${launchDiag}`);
    }
    const launchedBrowser = browser;
    const launchedContext = context;
    const launchedPage = page;
    if (profileBinding && typeof launchedContext.storageState === 'function') {
      const ctxStorage = launchedContext.storageState.bind(launchedContext);
      profileBinding.attach({ storageState: ctxStorage });
    }

    const session: BrowserSession = {
      id,
      page: launchedPage,
      context: launchedContext,
      createdAt: Date.now(),
      timeoutMs,
      ...(profileBinding ? { profile: profileBinding } : {}),
      close: async () => {
        releaseRegistration(id, session);
        await runHooks('close', closeHooks, session, BROWSER_CLOSE_HOOK_TIMEOUT_MS);
        // Save before tearing the context down; storageState needs it alive.
        try {
          await profileBinding?.close();
        } catch (err) {
          console.warn(`[browser] Profile save on close failed for ${id}: ${String(err)}`);
        }
        try {
          await launchedPage.close?.();
        } catch {
          /* already dead */
        }
        try {
          await launchedContext.close();
        } catch (err) {
          console.warn(`[browser] Failed to close context ${id}: ${String(err)}`);
        }
        try {
          await launchedBrowser.close();
        } catch (err) {
          console.warn(`[browser] Failed to close session ${id}: ${String(err)}`);
        }
        egressProxy?.close();
      },
    };
    installBrowserDialogs(session);
    sessions.set(id, session);
    scheduleBrowserIdleClose(id);
    emitBrowserSessionLifecycle({ type: 'registered', id, session });
    return session;
  } finally {
    pendingBrowserConstruction--;
  }
}

/** What {@link launchCustomBrowserSession} needs from a caller-built Chromium. */
export interface CustomBrowserLaunch {
  /** Live page/context getters, read on every use (the page may change). */
  session: Pick<BrowserSession, 'page' | 'context' | 'timeoutMs'>;
  /** Tear the Chromium down. Called once, after the registry dropped it. */
  dispose: () => Promise<void>;
}

/**
 * Register a Chromium the caller launches itself (a launch shape the agent
 * browser does not use) under `id`, with the same capacity gate, idle close,
 * lifecycle events and shutdown as {@link launchBrowserSession}. Launch hooks
 * do not run. Concurrent calls for the same id share one launch, and a live
 * session under `id` is returned as is.
 */
export async function launchCustomBrowserSession(
  id: string,
  build: () => Promise<CustomBrowserLaunch>,
): Promise<BrowserSession> {
  const hit = sessions.get(id);
  if (hit) return hit;
  let inflight = launchInFlight.get(id);
  if (!inflight) {
    inflight = performCustomLaunch(id, build).finally(() => {
      launchInFlight.delete(id);
    });
    launchInFlight.set(id, inflight);
  }
  return inflight;
}

async function performCustomLaunch(
  id: string,
  build: () => Promise<CustomBrowserLaunch>,
): Promise<BrowserSession> {
  pendingBrowserConstruction++;
  try {
    await makeRoomForReservedLaunch();
    const built = await build();
    const live = built.session;
    let disposed = false;
    const session: BrowserSession = {
      id,
      get page() {
        return live.page;
      },
      get context() {
        return live.context;
      },
      createdAt: Date.now(),
      timeoutMs: live.timeoutMs,
      close: async () => {
        releaseRegistration(id, session);
        if (disposed) return;
        disposed = true;
        try {
          await built.dispose();
        } catch (err) {
          console.warn(`[browser] Failed to close session ${id}: ${String(err)}`);
        }
      },
    };
    installBrowserDialogs(session);
    sessions.set(id, session);
    scheduleBrowserIdleClose(id);
    emitBrowserSessionLifecycle({ type: 'registered', id, session });
    return session;
  } finally {
    pendingBrowserConstruction--;
  }
}

/** Lookup a previously-launched session by id. */
export function getBrowserSession(id: string): BrowserSession | undefined {
  return sessions.get(id);
}

/** Snapshot of currently live sessions (useful for diagnostics). */
export function listBrowserSessions(): BrowserSession[] {
  return Array.from(sessions.values());
}

/**
 * Close a specific session.
 * @returns `true` if a matching session was closed, `false` if no session
 *          with that id was registered.
 */
export async function closeBrowserSession(id: string): Promise<boolean> {
  const session = sessions.get(id);
  if (!session) return false;
  clearBrowserIdleTimer(id);
  lastActivityAtBySessionId.delete(id);
  disposeBrowserDialogs(session);
  await session.close();
  return true;
}

/**
 * Close every live session. Safe to call during graceful shutdown — any
 * individual close failure is logged and ignored so one wedged session
 * cannot block the others from being torn down.
 */
export async function closeAllBrowserSessions(): Promise<void> {
  const pending = Array.from(launchInFlight.values());
  launchInFlight.clear();
  await Promise.allSettled(pending);
  for (const t of idleCloseTimerBySessionId.values()) clearTimeout(t);
  idleCloseTimerBySessionId.clear();
  const snapshot = Array.from(sessions.values());
  sessions.clear();
  for (const s of snapshot) emitBrowserSessionLifecycle({ type: 'closed', id: s.id });
  pendingBrowserConstruction = 0;
  activeBrowserToolOpsBySessionId.clear();
  idleHoldsBySessionId.clear();
  await Promise.allSettled(
    snapshot.map(async (s) => {
      disposeBrowserDialogs(s);
      try {
        await s.close();
      } catch (err) {
        console.warn(`[browser] Failed to close session ${s.id}: ${String(err)}`);
      }
    }),
  );
}

// Test-only reset hook

/**
 * Clear the internal session registry without closing sessions. Exposed
 * only for unit tests that register fake sessions — production code should
 * use {@link closeAllBrowserSessions}.
 */
export function __resetBrowserRegistryForTests(): void {
  for (const session of sessions.values()) disposeBrowserDialogs(session);
  sessions.clear();
  launchInFlight.clear();
  pendingBrowserConstruction = 0;
  activeBrowserToolOpsBySessionId.clear();
  idleHoldsBySessionId.clear();
  lastActivityAtBySessionId.clear();
  for (const t of idleCloseTimerBySessionId.values()) clearTimeout(t);
  idleCloseTimerBySessionId.clear();
}

/**
 * Drop a registry entry without closing Chromium (for fake sessions from
 * {@link __registerBrowserSessionForTests}).
 */
export function __unregisterBrowserSessionForTests(id: string): void {
  const session = sessions.get(id);
  if (session) disposeBrowserDialogs(session);
  clearBrowserIdleTimer(id);
  activeBrowserToolOpsBySessionId.delete(id);
  if (sessions.delete(id)) emitBrowserSessionLifecycle({ type: 'closed', id });
}

/**
 * Register a pre-built session object into the registry. Test-only hook
 * that lets us exercise getBrowserSession / listBrowserSessions /
 * closeBrowserSession without spinning up real Chromium.
 */
export function __registerBrowserSessionForTests(session: BrowserSession): void {
  installBrowserDialogs(session);
  sessions.set(session.id, session);
  emitBrowserSessionLifecycle({ type: 'registered', id: session.id, session });
}
