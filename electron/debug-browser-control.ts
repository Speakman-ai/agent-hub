/**
 * Runs the agent's `devtools` control, evaluate, interception and emulation
 * ops on one Code mode window's debug browser (op definitions in
 * shared/utils/devtoolsControl.ts). The local server checks the site policy
 * and approvals before an op reaches here; this module acts, over the
 * recorder's own DevTools protocol client (`capture.command`), and the
 * browser manager for anything that loads a URL, so the app's own ports and
 * non-web schemes stay refused.
 *
 * Per tab it keeps what the agent changed (interception rules, emulation,
 * throttling) for the life of the tab, across the agent's turns. It is
 * cleared when the tab closes, the protocol connection drops or is paused
 * (Chromium forgets a client's overrides then), the window closes, or the
 * person presses Reset in the Browser view. The agent learns of a reset or
 * a loss in its next observation.
 *
 * Turn-taking with the person: an op waits for the person to stop using the
 * tab (no clicks, keys or wheel for `HUMAN_IDLE_MS`) and is refused as busy
 * when they keep going. While an op runs the tab shows that the agent is
 * acting.
 *
 * JavaScript dialogs never hang an op: the tab keeps the Page domain on to
 * hear about them. An op answers alerts and beforeunload by default and
 * returns as soon as a confirm or prompt opens, naming it; the `dialog` op
 * or an op's `dialog` argument answers it.
 */
import { nameDict } from '../shared/utils/nameDict.js';
import { AsyncLocalStorage } from 'async_hooks';
import { createHash } from 'crypto';
import {
  CONTROL_DEFAULT_TIMEOUT_MS,
  EVALUATE_MAX_TIMEOUT_MS,
  DEVICE_PRESETS,
  NAVIGATION_TIMEOUT_MS,
  TYPE_KEY_BY_KEY_CHARS,
  controlBadgeText,
  cookieDomainAllowed,
  holdDomain,
  isDomainHeld,
  describeInterceptRule,
  interceptUrlMatches,
  isDevtoolsControlOp,
  keyDefinition,
  modifierBits,
  resolveFrameRef,
  shiftedKey,
  type DevtoolsControlAction,
  type DevtoolsControlData,
  type DevtoolsControlStatus,
  type DevtoolsDialogInfo,
  type DevtoolsEvaluateError,
  type DevtoolsEvaluateValue,
  type DevtoolsFrameInfo,
  type DeviceViewport,
  type DialogPolicy,
  type EmulationState,
  type InterceptReach,
  type KeyChord,
  type ThrottleState,
} from '../shared/utils/devtoolsControl.js';
import {
  parseDevtoolsAction,
  webOriginOf,
  type DevtoolsErrorCode,
  type DevtoolsOkData,
  type DevtoolsRequest,
  type DevtoolsRunConditions,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../shared/utils/devtoolsTool.js';
import type { CaptureAttachState, CaptureRecord } from '../shared/utils/devtoolsCapture.js';
import type { FrameMapper } from './debug-browser-frames.js';
import type { BrowserState, BrowserTabState } from './debug-browser.js';
import { createTabInterceptor, type TabInterceptor } from './debug-browser-intercept.js';
import {
  FILE_INPUT_FOR,
  FILE_INPUT_INFO,
  ACTIVE_ELEMENT,
  FIELD_INFO,
  FOCUS_ELEMENT,
  FOCUS_FRAME,
  POINT_FRAME,
  READ_FIELD,
  MASK_SECRET_FIELD,
  CHECKED_STATE,
  READY_STATE,
  RESOLVE_TARGET,
  SCROLL_POSITION,
  SCROLL_TO_EDGE,
  SELECT_OPTIONS,
  SERIALIZE_VALUE,
  STORAGE_WRITE,
} from './debug-browser-page-scripts.js';
import { resolveWorktreePath, type WorktreePathResult } from './code-mode-worktree-path.js';
import {
  isDevtoolsDebuggerOp,
  type DevtoolsDebuggerAction,
} from '../shared/utils/devtoolsDebugger.js';
import type { BrowserDebugger } from './debug-browser-debugger.js';
import {
  FLOW_MAX_PLACEHOLDERS,
  isDevtoolsFlowInternalOp,
  parseFlowSecretToken,
  type FlowSiteBinding,
  type DevtoolsFlowInternalAction,
  type DevtoolsFlowInternalData,
} from '../shared/utils/devtoolsFlows.js';
import type { FlowRunSecrets } from './debug-browser-flows.js';

/** The person's input this recent means they are using the tab. */
export const HUMAN_IDLE_MS = 1500;
/** How long an op waits for the person to stop before it is refused. */
export const HUMAN_WAIT_MS = 3000;
/** The "agent acting" mark stays this long after an op, so a person sees it. */
export const ACTING_LINGER_MS = 800;
const POLL_MS = 100;
const NETWORK_IDLE_MS = 500;
const ISOLATED_WORLD = 'agenthub-control';
/** The isolated world evaluate reads a frame's real origin in. */
const FRAME_CHECK_WORLD = 'agenthub-frame-check';
/** The most frames the `frames` op and frame lookups take in. */
const MAX_FRAMES = 200;
/** The longest any one protocol command may take (evaluate's own limit is lower). */
export const COMMAND_TIMEOUT_MS = EVALUATE_MAX_TIMEOUT_MS + 1000;
/**
 * One op, from arriving to its answer (queue, waiting for the person, setup,
 * every wait and command), fits in this. The local server waits 30 s for the
 * desktop app's answer; no command is sent after this, so an op the server
 * gave up on cannot still act.
 */
export const OP_BUDGET_MS = 27_000;
/** A page helper script (finding a target, focusing, reading a field) gets this long. */
export const PAGE_SCRIPT_TIMEOUT_MS = 5000;
/** Every override the control ops can set, as the command that clears it. */
export const CLEAR_COMMANDS: ReadonlyArray<readonly [string, object]> = [
  ['Emulation.clearDeviceMetricsOverride', {}],
  ['Emulation.setUserAgentOverride', { userAgent: '' }],
  ['Emulation.setTouchEmulationEnabled', { enabled: false }],
  ['Emulation.setLocaleOverride', {}],
  ['Emulation.setTimezoneOverride', { timezoneId: '' }],
  ['Emulation.clearGeolocationOverride', {}],
  [
    'Network.emulateNetworkConditions',
    { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  ],
  ['Emulation.setCPUThrottlingRate', { rate: 1 }],
  ['Network.setBypassServiceWorker', { bypass: false }],
];

/**
 * Protocol commands that make page code run and wait on the page's main
 * thread: script itself, and anything that fires the page's handlers (input
 * events, a file chosen for an input, a dialog answered so the page resumes).
 */
const SCRIPT_METHODS: ReadonlySet<string> = new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'DOM.setFileInputFiles',
  'Page.handleJavaScriptDialog',
]);

/** Ops that run in the page or send it input; an open dialog holds them up. */
const PAGE_OPS: ReadonlySet<string> = new Set([
  'click',
  'hover',
  'type',
  'select',
  'press',
  'scroll',
  'upload',
  'wait',
  'evaluate',
  'set_storage',
  'remove_storage',
  'clear_storage',
]);

// Domains held for dialogs, read by the shared inspector.
export { holdDomain, isDomainHeld };

// ----------------------------------------------------------- deps

export interface ControlWebContents {
  readonly id: number;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
}

export interface ControlBrowser {
  listTabs(): BrowserTabState[];
  state(): BrowserState;
  webContentsOf(id: number): ControlWebContents | null;
  /** Load a URL in a tab, through the browser's refusal rules. */
  navigateTab(id: number, url: string): { ok: true } | { ok: false; message: string };
  historyTab(id: number, step: 'back' | 'forward' | 'reload'): boolean;
  /** A new active tab, loading `url` when given. */
  openTab(url?: string): { ok: true; tabId: number } | { ok: false; message: string };
  activate(id: number): boolean;
  closeTab(id: number): boolean;
}

export interface ControlCapture {
  command(tabId: number, method: string, params?: object, sessionId?: string): Promise<any>;
  watchProtocol(
    tabId: number,
    watcher: (method: string, params: any, sessionId: string | undefined) => void,
  ): () => void;
  attachState(tabId: number): CaptureAttachState | null;
  /** Child target sessions of a tab (out-of-process iframes, workers) attached now. */
  childTargets?(tabId: number): Array<{ sessionId: string | null; type: string; url: string }>;
  query(
    tabId: number,
    buffer: 'navigations' | 'network',
    q?: object,
    as?: 'agent' | 'human',
  ): {
    lastId: number;
    records?: Array<{ kind: string; state?: string; resourceType?: string }>;
  } | null;
}

export interface BrowserControlDeps {
  browser: ControlBrowser;
  capture: ControlCapture;
  /** The session's worktree on this machine when the request does not name it; uploads come only from inside it. */
  worktree?(): string | null;
  /** Badge, acting mark or person-visible state changed. */
  onChange?(): void;
  /** Geolocation emulation is on (true) or off for a tab's webContents; the profile grants the permission then. */
  setGeolocationAllowed?(webContentsId: number, allowed: boolean): void;
  resolvePath?: (worktree: string, requested: string) => Promise<WorktreePathResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
  humanIdleMs?: number;
  humanWaitMs?: number;
  /** Overrides of COMMAND_TIMEOUT_MS and PAGE_SCRIPT_TIMEOUT_MS. */
  commandTimeoutMs?: number;
  pageScriptTimeoutMs?: number;
  /** Override of OP_BUDGET_MS. */
  opBudgetMs?: number;
  actingLingerMs?: number;
}

class ControlError extends Error {
  constructor(
    readonly code: DevtoolsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** A dialog opened during the op and the op left it for the agent. */
class DialogStop extends Error {
  constructor(readonly dialog: DevtoolsDialogInfo) {
    super('dialog');
  }
}

/**
 * A flow run's answer to a prompt, held in main: given the origin of the
 * document that opened the prompt, the value, or why it is not sent there.
 */
export type PromptAnswer = (
  openerOrigin: string | null,
) => { value: string } | { value?: undefined; refused?: string };

export interface ControlRunOptions {
  worktree?: string | null;
  /** Answers a prompt the op opens instead of the action's own dialog text. */
  promptAnswer?: PromptAnswer;
}

interface TabControl {
  tabId: number;
  attachedSince: number;
  unwatch: () => void;
  interceptor: TabInterceptor | null;
  emulation: EmulationState;
  throttle: ThrottleState;
  dialog: DevtoolsDialogInfo | null;
  dialogListeners: Set<(d: DevtoolsDialogInfo) => void>;
  docOrigin: string | null;
  isolated: { context: number; mark: number } | null;
  /** Security origin of every frame of the page session, by frame id (null: not known yet). */
  frames: Map<string, FrameOriginEntry>;
  /**
   * Counts every change to frame state (events, tree reads). Each frame entry
   * and the document origin carry the count of the change that set them, so a
   * result that started before a later change (an older tree read, a slow
   * origin lookup) is dropped instead of overwriting it.
   */
  seq: number;
  /** The `seq` of the change that last set `docOrigin`. */
  docSeq: number;
  /** Frames that detached, with the `seq` of their detach, so an older tree read cannot bring them back. */
  detached: Map<string, number>;
  /** The tab's webContents id, for permissions granted while an override is on. */
  webContentsId: number | null;
  /** Page requests skip the service worker. */
  swBypass: boolean;
}

/** A frame's origin and the frame-state change that set it. */
interface FrameOriginEntry {
  origin: string | null;
  seq: number;
}

/** Notes for the agent about a tab, shown with its next result. */
interface TabNote {
  humanReset?: number;
  lost?: string;
}

/*
 * Dialog text is page content that can come from a frame of another site,
 * so it never goes into a summary or an error string here: only into the
 * structured `dialog` fields, which the server judges by the dialog's own URL.
 */

/**
 * The op a piece of code runs for, across its awaits: the site the server
 * checked, and whether the op is over. Code an op left running (a command
 * held up by a dialog) still sees its own op, retired, and stops.
 */
interface OpScope {
  tabId: number;
  /** The site the server checked; undefined when the op is not pinned to one. */
  expect: string | null | undefined;
  retired: boolean;
  /** The tab's reset count when the op started; a Reset since retires the op. */
  epoch: number;
  /** When the op arrived; the person's input or a Take over after it retires the op. */
  startedAt: number;
  /** The op's end-to-end deadline (OP_BUDGET_MS after it arrived). */
  deadline: number;
  /** Set by Take over or Reset: the op stops now, whatever it is doing. */
  cancelled: ControlError | null;
  /** The op got its turn (left the queue); Reset cancels only admitted ops. */
  admitted: boolean;
  /** Waits in progress, woken when the op is cancelled. */
  wakers: Set<() => void>;
  /** Commands of this op running page script right now (evaluate, callFunctionOn). */
  scriptsRunning: number;
  /** The child target session the op's script runs in (an out-of-process frame). */
  scriptSession?: string;
}

const opScope = new AsyncLocalStorage<OpScope>();

export function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function withTimeout<T>(p: Promise<T>, ms: number, error: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(error()), ms);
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

function cutText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * A frame's origin as the frame tree reports it: its web origin, null when
 * opaque ("null"), or undefined when the tree does not say. Chromium reports
 * "://" for a srcdoc frame, whose real origin is its parent's; only the
 * document itself can tell then (`self.origin` in an isolated world).
 */
export function treeFrameOrigin(securityOrigin: unknown): string | null | undefined {
  if (securityOrigin === 'null') return null;
  if (typeof securityOrigin !== 'string') return undefined;
  return webOriginOf(securityOrigin) ?? undefined;
}

/** Where interception rules reach, for the Browser view. */
export function reachText(r: InterceptReach): string {
  return `Rules apply to the page, ${r.frames} out-of-process frame(s), ${r.workers} worker(s) and ${r.serviceWorkers} service worker(s)`;
}

/** The default answer to a dialog: alerts and leave-page prompts go through; questions wait for the agent. */
/** The prompt text an op carries for a prompt it opens and accepts. */
function dialogTextOf(a: DevtoolsControlAction): string | undefined {
  return 'dialogText' in a && typeof a.dialogText === 'string' ? a.dialogText : undefined;
}

export function dialogAnswer(
  dialog: DevtoolsDialogInfo,
  policy: DialogPolicy | undefined,
): boolean | null {
  if (policy === 'accept') return true;
  if (policy === 'dismiss') return false;
  if (policy === 'leave') return null;
  return dialog.type === 'alert' || dialog.type === 'beforeunload' ? true : null;
}

/** Whether a URL matches a `wait` url: a glob with `*`, else a substring. */
export function waitUrlMatches(want: string, url: string): boolean {
  return want.includes('*') ? interceptUrlMatches(want, url) : url.includes(want);
}

/** The key events of one chord, in order. */
export function chordEvents(chord: KeyChord): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let bits = 0;
  for (const m of chord.modifiers) {
    const def = keyDefinition(m)!;
    bits |= modifierBits([m]);
    events.push({
      type: 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers: bits,
      location: def.location ?? 0,
    });
  }
  const k = chord.key;
  // With Shift held the key is its shifted form on the keyboard (1 gives !).
  const shifted = chord.modifiers.includes('Shift') ? shiftedKey(k) : k;
  // Shortcuts (Control, Alt or Meta held) type no text.
  const typesText = !!shifted.text && !chord.modifiers.some((m) => m !== 'Shift');
  const text = typesText ? shifted.text : undefined;
  const base = {
    key: shifted.key,
    code: k.code,
    windowsVirtualKeyCode: k.keyCode,
    modifiers: bits,
    ...(k.location ? { location: k.location } : {}),
  };
  events.push({
    type: text ? 'keyDown' : 'rawKeyDown',
    ...base,
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  events.push({ type: 'keyUp', ...base });
  for (const m of [...chord.modifiers].reverse()) {
    const def = keyDefinition(m)!;
    bits &= ~modifierBits([m]);
    events.push({
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers: bits,
      location: def.location ?? 0,
    });
  }
  return events;
}

/**
 * How text is typed: key by key for short text, so pages that listen to
 * keydown see each key; characters without a key (accents, emoji) and long
 * text go in as inserted text.
 */
export function typingSteps(
  text: string,
): Array<{ keys: Array<Record<string, unknown>> } | { insert: string }> {
  if (text.length > TYPE_KEY_BY_KEY_CHARS) return [{ insert: text }];
  const steps: Array<{ keys: Array<Record<string, unknown>> } | { insert: string }> = [];
  for (const ch of Array.from(text)) {
    const def = ch === '\n' ? keyDefinition('Enter') : keyDefinition(ch);
    if (def && def.code) {
      const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode };
      const typed = def.text ?? ch;
      steps.push({
        keys: [
          { type: 'keyDown', ...base, text: typed, unmodifiedText: typed },
          { type: 'keyUp', ...base },
        ],
      });
    } else {
      const last = steps[steps.length - 1];
      if (last && 'insert' in last) last.insert += ch;
      else steps.push({ insert: ch });
    }
  }
  return steps;
}

export function createBrowserControl(deps: BrowserControlDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const log = deps.log ?? (() => {});
  const humanIdleMs = deps.humanIdleMs ?? HUMAN_IDLE_MS;
  const humanWaitMs = deps.humanWaitMs ?? HUMAN_WAIT_MS;
  const lingerMs = deps.actingLingerMs ?? ACTING_LINGER_MS;
  const resolvePath = deps.resolvePath ?? resolveWorktreePath;
  const { browser, capture } = deps;
  const tabs = new Map<number, TabControl>();
  /** The frame Chromium says opened each dialog. */
  const dialogFrames = new WeakMap<DevtoolsDialogInfo, string>();
  const notes = new Map<number, TabNote>();
  const lastHuman = new Map<number, number>();
  const queues = new Map<number, Promise<unknown>>();
  const acting = new Map<number, { count: number; linger: unknown | null }>();
  let disposed = false;

  const changed = () => {
    if (!disposed) deps.onChange?.();
  };

  /** Resets per tab: an op started before the latest one may send nothing more. */
  const epochs = new Map<number, number>();
  const epochOf = (tabId: number) => epochs.get(tabId) ?? 0;
  /** When the person pressed Take over on a tab: ops that arrived before then stop. */
  const takeovers = new Map<number, number>();
  const opBudgetMs = deps.opBudgetMs ?? OP_BUDGET_MS;
  const commandTimeoutMs = deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  const pageScriptTimeoutMs = deps.pageScriptTimeoutMs ?? PAGE_SCRIPT_TIMEOUT_MS;

  /**
   * Every protocol command goes through here. Inside an op it is refused once
   * the op ended (code an op left running behind a dialog) or the person
   * pressed Reset since it started, so nothing an op does lands after either.
   */
  const cmd = (
    tabId: number,
    method: string,
    params?: object,
    sessionId?: string,
  ): Promise<any> => {
    const send = () =>
      sessionId
        ? capture.command(tabId, method, params, sessionId)
        : capture.command(tabId, method, params);
    const scope = opScope.getStore();
    if (scope && scope.tabId === tabId) {
      try {
        authority(scope);
      } catch (err) {
        return Promise.reject(err);
      }
      // A cancelled op stops waiting for its command too. A command running
      // page script is counted, so cancelling stops that script (cancelOps).
      const script = SCRIPT_METHODS.has(method);
      if (script) scope.scriptsRunning++;
      const sent = bounded(tabId, send(), budget(commandTimeoutMs), method, sessionId);
      if (script) {
        const done = () => {
          scope.scriptsRunning = Math.max(0, scope.scriptsRunning - 1);
        };
        sent.then(done, done);
      }
      return untilCancelled(scope, sent);
    }
    return bounded(tabId, send(), budget(commandTimeoutMs), method, sessionId);
  };

  /** Ops alive per tab (queued or running), for Take over and Reset to cancel. */
  const liveScopes = new Map<number, Set<OpScope>>();

  /**
   * The one check of an op's authority, before anything it does: a protocol
   * command, a browser-manager navigation or tab change, every wait and
   * every step after tab setup. Throws why the op may not go on.
   */
  function authority(scope: OpScope | undefined = opScope.getStore()): void {
    if (!scope) return;
    if (scope.retired)
      throw new ControlError('timeout', 'The op already ended; nothing more was done.');
    if (scope.cancelled) throw scope.cancelled;
    const taken = heldByPerson(scope.tabId, scope.startedAt);
    if (taken) throw taken;
    if (now() >= scope.deadline) {
      throw new ControlError(
        'timeout',
        'The op ran out of its time limit, so it stopped before doing more. Check the page with {"op":"screenshot"} before trying again.',
      );
    }
    if (scope.admitted && epochOf(scope.tabId) !== scope.epoch) {
      throw new ControlError(
        'tab_changed',
        'The human pressed Reset in the Browser view while this op ran, so it stopped there. Do not set the cleared state again unless the human asks.',
      );
    }
  }

  /** `p`, or the op's cancellation if that comes first. */
  function untilCancelled<T>(scope: OpScope, p: Promise<T>): Promise<T> {
    if (scope.cancelled) return Promise.reject(scope.cancelled);
    return new Promise<T>((resolve, reject) => {
      const wake = () => reject(scope.cancelled ?? new ControlError('timeout', 'The op stopped.'));
      scope.wakers.add(wake);
      p.then(
        (v) => {
          scope.wakers.delete(wake);
          resolve(v);
        },
        (err) => {
          scope.wakers.delete(wake);
          reject(err);
        },
      );
    });
  }

  /** A pause inside an op: checked before and after, and cut short when the op is cancelled. */
  async function opSleep(ms: number): Promise<void> {
    const scope = opScope.getStore();
    if (!scope) return sleep(ms);
    authority(scope);
    await untilCancelled(scope, sleep(ms));
    authority(scope);
  }

  /**
   * Stop the ops alive on a tab now (`admittedOnly`: not the ones still
   * queued). An op running page script when it is cancelled (an endless
   * loop in an evaluate) has that script stopped here, while the op is still
   * the one running: after it is retired, stopping script could hit a later
   * op's. Not while a dialog holds the page (that script waits on the person).
   */
  function cancelOps(tabId: number, why: ControlError, admittedOnly: boolean) {
    for (const scope of liveScopes.get(tabId) ?? []) {
      if (admittedOnly && !scope.admitted) continue;
      if (!scope.cancelled) scope.cancelled = why;
      if (scope.scriptsRunning > 0 && !scope.retired) stopPageScript(scope, tabId);
      for (const wake of [...scope.wakers]) wake();
    }
  }

  /** Time left in the running op's end-to-end deadline; unlimited outside an op. */
  function remaining(): number {
    const scope = opScope.getStore();
    return scope ? scope.deadline - now() : Infinity;
  }

  /** A wait of up to `ms`, cut to what the op has left (at least 1 ms). */
  function budget(ms: number): number {
    return Math.max(1, Math.min(ms, remaining()));
  }

  /**
   * The person took the tab back from an op that arrived at `since`: they
   * pressed Take over on the cover. (Their input cannot reach the page while
   * an op holds it, and input from before the op arrived is what admission
   * waits out, so input alone never stops an op.)
   */
  function heldByPerson(tabId: number, since: number): ControlError | null {
    if ((takeovers.get(tabId) ?? -Infinity) >= since) {
      return new ControlError(
        'busy',
        'The human pressed Take over in the Browser view, so the agent stopped and did not finish the op. Wait for them, or ask in chat, before trying again.',
      );
    }
    return null;
  }

  /**
   * No command may wait forever: page script can keep the renderer busy (an
   * endless loop in a click handler, a getter that never returns), and a
   * command that never answers would hold the tab's op queue for good. On
   * timeout the page's running script is terminated so the renderer, and
   * the next op, can go on.
   */
  function bounded<T>(
    tabId: number,
    p: Promise<T>,
    ms: number,
    what: string,
    sessionId?: string,
  ): Promise<T> {
    const scope = opScope.getStore();
    return withTimeout(p, ms, () => {
      stopPageScript(scope, tabId, sessionId);
      return new ControlError(
        'timeout',
        `${what} did not answer within ${ms} ms; the page's running script was stopped so the tab stays usable.`,
      );
    });
  }

  /**
   * Stop the page's running script for a deadline the op `scope` set: the one
   * place that does. Only while that op is still the one running: once it
   * ended (it stopped at a dialog, or failed) whatever runs now belongs to a
   * later op or the person. Never while a dialog holds the page: that script
   * waits on the person, it is not stuck.
   */
  function stopPageScript(scope: OpScope | undefined, tabId: number, sessionId?: string) {
    if (!scope || scope.retired || scope.tabId !== tabId) return;
    if (tabs.get(tabId)?.dialog) return;
    const session = sessionId ?? scope.scriptSession;
    (session
      ? capture.command(tabId, 'Runtime.terminateExecution', {}, session)
      : capture.command(tabId, 'Runtime.terminateExecution', {})
    ).catch(() => {});
  }

  /**
   * Requests of the tab still open, from the recorder (EventSource and
   * WebSocket stay open by design and do not count), and the newest record
   * id, which moves when any request starts or changes.
   */
  function networkActivity(tabId: number): { open: number; lastId: number } {
    const q = capture.query(tabId, 'network', {}, 'human');
    let open = 0;
    for (const r of q?.records ?? []) {
      if (r.kind !== 'network' || r.state !== 'pending') continue;
      const type = String(r.resourceType ?? '');
      if (type === 'EventSource' || type === 'WebSocket') continue;
      open++;
    }
    return { open, lastId: q?.lastId ?? 0 };
  }

  function navigationMark(tabId: number): number {
    return capture.query(tabId, 'navigations', {}, 'human')?.lastId ?? 0;
  }

  // ------------------------------------------------------- tab state

  function recording(tabId: number): boolean {
    return capture.attachState(tabId)?.state === 'recording';
  }

  /**
   * The tab's control state, set up on first use: Page on (and held) for
   * dialogs and frame origins, one protocol watcher for dialogs,
   * interception and network activity.
   */
  async function ensure(tabId: number): Promise<TabControl> {
    const existing = tabs.get(tabId);
    const attach = capture.attachState(tabId);
    if (existing && attach?.state === 'recording' && attach.since === existing.attachedSince) {
      return existing;
    }
    if (existing) await lose(tabId, 'the DevTools connection to the tab was reset');
    if (!attach || attach.state !== 'recording') {
      throw new ControlError(
        'not_attached',
        attach?.state === 'paused'
          ? 'Recording is paused for this tab (the Rec / Paused toggle in the Browser view), so the agent cannot drive it. Ask the human to turn recording back on.'
          : "The tab's DevTools connection is not attached right now; it reattaches on its own. Try again in a moment.",
      );
    }
    const tc: TabControl = {
      tabId,
      attachedSince: attach.since,
      unwatch: () => {},
      interceptor: null,
      emulation: {},
      throttle: {},
      dialog: null,
      dialogListeners: new Set(),
      docOrigin: null,
      isolated: null,
      frames: new Map(),
      seq: 0,
      docSeq: 0,
      detached: new Map(),
      webContentsId: browser.webContentsOf(tabId)?.id ?? null,
      swBypass: false,
    };
    tabs.set(tabId, tc);
    tc.unwatch = capture.watchProtocol(tabId, (method, params, sessionId) => {
      if (method === 'Target.attachedToTarget') return tc.interceptor?.onAttached(params);
      if (method === 'Target.detachedFromTarget') return tc.interceptor?.onDetached(params);
      if (sessionId) {
        if (method === 'Fetch.requestPaused') onPausedIn(tc, params, sessionId);
        return;
      }
      onEvent(tc, method, params);
    });
    holdDomain(capture, tabId, 'Page', true);
    try {
      await cmd(tabId, 'Page.enable', {});
      const since = tc.seq;
      const tree = await cmd(tabId, 'Page.getFrameTree', {});
      // Events that arrived during the read are newer than the tree.
      if (tc.docSeq <= since) {
        const origin = tree?.frameTree?.frame?.securityOrigin;
        tc.docOrigin = typeof origin === 'string' ? webOriginOf(origin) : null;
        tc.docSeq = ++tc.seq;
      }
      learnFrames(tc, tree?.frameTree, since);
    } catch (err) {
      // An op stopped (Take over, Reset, its deadline) stops here too.
      if (err instanceof ControlError) throw err;
      log(`[control] tab ${tabId} setup: ${(err as Error)?.message ?? err}`);
    }
    authority();
    return tc;
  }

  /**
   * Record the origin of a frame tree's frames (the page session's in-process
   * frames), read when frame state was at `since`: frames an event changed
   * since then keep what the event said.
   */
  function learnFrames(tc: TabControl, node: any, since: number) {
    const queue = node ? [node] : [];
    while (queue.length) {
      const n = queue.shift();
      const f = n?.frame;
      const newer =
        typeof f?.id === 'string' &&
        Math.max(tc.frames.get(f.id)?.seq ?? 0, tc.detached.get(f.id) ?? 0) > since;
      if (typeof f?.id === 'string' && !newer) {
        noteFrameOrigin(tc, f.id, f.securityOrigin);
      }
      for (const c of Array.isArray(n?.childFrames) ? n.childFrames : []) queue.push(c);
    }
  }

  /**
   * A page-session frame's origin for interception. When the tree does not
   * say (srcdoc), the frame's document is asked; until it answers the frame
   * counts as unknown, so rules leave its requests alone.
   */
  function noteFrameOrigin(tc: TabControl, frameId: string, securityOrigin: unknown) {
    const known = treeFrameOrigin(securityOrigin);
    const seq = ++tc.seq;
    tc.frames.set(frameId, { origin: known ?? null, seq });
    if (known !== undefined) return;
    void documentOrigin(tc, frameId, undefined).then((origin) => {
      // Only the document this lookup started for: any later attach,
      // navigation or detach of the frame changed its entry's seq.
      if (tabs.get(tc.tabId) === tc && tc.frames.get(frameId)?.seq === seq) {
        tc.frames.set(frameId, { origin, seq });
      }
    });
  }

  /** An isolated world in a frame's current document; null when it has none. */
  async function frameWorld(
    tc: TabControl,
    frameId: string,
    session: string | undefined,
  ): Promise<number | null> {
    const world = await cmd(
      tc.tabId,
      'Page.createIsolatedWorld',
      { frameId, worldName: FRAME_CHECK_WORLD },
      session,
    );
    const contextId = Number(world?.executionContextId);
    return Number.isFinite(contextId) ? contextId : null;
  }

  /** The security origin of a world's document, read where page script cannot change it. */
  async function worldOrigin(
    tc: TabControl,
    contextId: number,
    session: string | undefined,
  ): Promise<string | null> {
    const read = await cmd(
      tc.tabId,
      'Runtime.evaluate',
      { expression: 'self.origin', contextId, returnByValue: true },
      session,
    );
    const value = read?.exceptionDetails ? null : read?.result?.value;
    return typeof value === 'string' ? webOriginOf(value) : null;
  }

  /** A frame's current document origin; null when opaque or unreadable. */
  async function documentOrigin(
    tc: TabControl,
    frameId: string,
    session: string | undefined,
  ): Promise<string | null> {
    try {
      const contextId = await frameWorld(tc, frameId, session);
      return contextId === null ? null : await worldOrigin(tc, contextId, session);
    } catch {
      return null;
    }
  }

  function onEvent(tc: TabControl, method: string, params: any) {
    switch (method) {
      case 'Page.javascriptDialogOpening': {
        const type = ['alert', 'confirm', 'prompt', 'beforeunload'].includes(params?.type)
          ? (params.type as DevtoolsDialogInfo['type'])
          : 'alert';
        const dialog: DevtoolsDialogInfo = {
          type,
          message: cutText(String(params?.message ?? ''), 2000),
          url: String(params?.url ?? ''),
          ...(type === 'prompt' ? { defaultPrompt: String(params?.defaultPrompt ?? '') } : {}),
        };
        if (typeof params?.frameId === 'string') dialogFrames.set(dialog, params.frameId);
        tc.dialog = dialog;
        for (const l of [...tc.dialogListeners]) l(dialog);
        changed();
        return;
      }
      case 'Page.javascriptDialogClosed':
        tc.dialog = null;
        changed();
        return;
      case 'Page.frameAttached':
        // Not known until it commits a document.
        if (typeof params?.frameId === 'string') {
          tc.detached.delete(params.frameId);
          tc.frames.set(params.frameId, { origin: null, seq: ++tc.seq });
        }
        return;
      case 'Page.frameDetached':
        if (typeof params?.frameId === 'string') {
          tc.frames.delete(params.frameId);
          tc.detached.set(params.frameId, ++tc.seq);
          if (tc.detached.size > MAX_FRAMES) {
            tc.detached.delete(tc.detached.keys().next().value as string);
          }
        }
        return;
      case 'Page.frameNavigated':
        if (typeof params?.frame?.id === 'string') {
          noteFrameOrigin(tc, params.frame.id, params.frame.securityOrigin);
        }
        if (!params?.frame?.parentId) {
          const o = params?.frame?.securityOrigin;
          tc.docOrigin = typeof o === 'string' ? webOriginOf(o) : null;
          tc.docSeq = ++tc.seq;
          tc.isolated = null;
        }
        return;
      case 'Fetch.requestPaused':
        onPausedIn(tc, params, undefined);
        return;
    }
  }

  function onPausedIn(tc: TabControl, params: any, sessionId: string | undefined) {
    if (tc.interceptor) return tc.interceptor.onPaused(params, sessionId);
    // Not ours to hold: let it through, on the session it paused on.
    cmd(tc.tabId, 'Fetch.continueRequest', { requestId: params?.requestId }, sessionId).catch(
      () => {},
    );
  }

  /** Drop a tab's state: its rules torn down, overrides forgotten. */
  async function lose(tabId: number, why: string | null, connected = true) {
    const tc = tabs.get(tabId);
    if (!tc) return;
    tabs.delete(tabId);
    tc.unwatch();
    holdDomain(capture, tabId, 'Page', false);
    const hadState = !!(tc.interceptor?.list().length || controlBadgeText(statusOf(tc)) !== null);
    if (tc.emulation.geolocation && tc.webContentsId !== null) {
      deps.setGeolocationAllowed?.(tc.webContentsId, false);
    }
    await tc.interceptor?.dispose(connected && recording(tabId)).catch(() => {});
    if (why && hadState) notes.set(tabId, { ...notes.get(tabId), lost: why });
    changed();
  }

  function statusOf(tc: TabControl) {
    return {
      rules: tc.interceptor?.list() ?? [],
      emulation: tc.emulation,
      throttle: tc.throttle,
      serviceWorkerBypass: tc.swBypass,
    };
  }

  function interceptorOf(tc: TabControl): TabInterceptor {
    if (!tc.interceptor) {
      tc.interceptor = createTabInterceptor(
        {
          command: (m, p, s) => cmd(tc.tabId, m, p, s),
          childTargets: () => capture.childTargets?.(tc.tabId) ?? [],
          pageOrigin: () => tc.docOrigin,
          frameOrigin: (id) => tc.frames.get(id)?.origin ?? null,
        },
        { log, onChange: changed, setTimer, clearTimer, now },
      );
    }
    return tc.interceptor;
  }

  /**
   * Clear everything the agent may have changed on a tab. Every override is
   * cleared whether or not it is tracked as set, so an op that stopped
   * between sending a command and recording it cannot leave one behind.
   */
  async function clearAll(tc: TabControl): Promise<string[]> {
    const cleared: string[] = [];
    const rules = tc.interceptor?.list().length ?? 0;
    if (tc.interceptor) {
      await tc.interceptor.dispose(true);
      tc.interceptor = null;
    }
    if (rules) cleared.push(`${rules} interception rule(s)`);
    if (Object.keys(tc.emulation).length) cleared.push('emulation');
    if (tc.throttle.network) cleared.push('network throttling');
    if (tc.throttle.cpuRate) cleared.push('CPU throttling');
    if (tc.swBypass) cleared.push('service worker bypass');
    tc.emulation = {};
    tc.throttle = {};
    tc.swBypass = false;
    if (tc.webContentsId !== null) deps.setGeolocationAllowed?.(tc.webContentsId, false);
    await Promise.all(
      CLEAR_COMMANDS.map(([method, params]) => cmd(tc.tabId, method, params).catch(() => {})),
    );
    changed();
    return cleared;
  }

  // ------------------------------------------------------- turn-taking

  async function waitForHuman(tabId: number): Promise<void> {
    const deadline = now() + budget(humanWaitMs);
    for (;;) {
      const last = lastHuman.get(tabId) ?? 0;
      const quietFor = now() - last;
      if (quietFor >= humanIdleMs) return;
      if (now() >= deadline) {
        throw new ControlError(
          'busy',
          'The human is using this tab right now (clicking or typing in the Browser view), so the agent did not act. Wait for them to finish, or ask in chat.',
        );
      }
      await opSleep(Math.min(POLL_MS * 2, humanIdleMs - quietFor + 10));
    }
  }

  /** An op holds the tab now (queued or running): the overlay covers it. */
  function holding(tabId: number): boolean {
    return (acting.get(tabId)?.count ?? 0) > 0;
  }

  function startActing(tabId: number) {
    const a = acting.get(tabId) ?? { count: 0, linger: null };
    if (a.linger !== null) clearTimer(a.linger);
    a.linger = null;
    a.count++;
    acting.set(tabId, a);
    if (a.count === 1) changed();
  }

  function stopActing(tabId: number) {
    const a = acting.get(tabId);
    if (!a) return;
    a.count = Math.max(0, a.count - 1);
    if (a.count > 0) return;
    // The hold ends now (the cover goes at once); only the "acting" mark lingers.
    changed();
    a.linger = setTimer(() => {
      const cur = acting.get(tabId);
      if (cur && cur.count === 0) {
        acting.delete(tabId);
        changed();
      }
    }, lingerMs);
  }

  // ------------------------------------------------------- page helpers

  async function isolatedContext(tc: TabControl): Promise<number> {
    const mark = navigationMark(tc.tabId);
    if (tc.isolated && tc.isolated.mark === mark) return tc.isolated.context;
    const tree = await cmd(tc.tabId, 'Page.getFrameTree', {});
    const frameId = tree?.frameTree?.frame?.id;
    if (typeof frameId !== 'string')
      throw new ControlError('failed', 'The page has no main frame.');
    // Never a script context on another site than the one the op was checked for.
    const frameOrigin = tree?.frameTree?.frame?.securityOrigin;
    assertPage(tc, typeof frameOrigin === 'string' ? webOriginOf(frameOrigin) : null);
    const world = await cmd(tc.tabId, 'Page.createIsolatedWorld', {
      frameId,
      worldName: ISOLATED_WORLD,
    });
    const context = Number(world?.executionContextId);
    if (!Number.isFinite(context))
      throw new ControlError('failed', 'The page has no script context.');
    tc.isolated = { context, mark };
    return context;
  }

  /** Call a page-script function in the isolated world with plain arguments. */
  async function callInPage(
    tc: TabControl,
    fn: string,
    args: unknown[],
    opts: { byValue?: boolean; objectId?: string } = {},
  ): Promise<any> {
    const params: Record<string, unknown> = {
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: opts.byValue !== false,
      awaitPromise: true,
      objectGroup: ISOLATED_WORLD,
    };
    assertPage(tc);
    if (opts.objectId) params.objectId = opts.objectId;
    else params.executionContextId = await isolatedContext(tc);
    let res: any;
    try {
      assertPage(tc);
      res = await bounded(
        tc.tabId,
        cmd(tc.tabId, 'Runtime.callFunctionOn', params),
        pageScriptTimeoutMs,
        'A page helper script',
      );
    } catch (err) {
      // A navigation took the context away; one retry on a fresh one, on the same site only.
      if (err instanceof ControlError) throw err;
      if (opts.objectId || !/context|not found/i.test(String((err as Error)?.message))) throw err;
      tc.isolated = null;
      assertPage(tc);
      params.executionContextId = await isolatedContext(tc);
      assertPage(tc);
      res = await bounded(
        tc.tabId,
        cmd(tc.tabId, 'Runtime.callFunctionOn', params),
        pageScriptTimeoutMs,
        'A page helper script',
      );
    }
    if (res?.exceptionDetails) {
      throw new ControlError(
        'failed',
        `The page script failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'error'}`,
      );
    }
    return opts.byValue === false ? res?.result : res?.result?.value;
  }

  async function release(tc: TabControl) {
    await cmd(tc.tabId, 'Runtime.releaseObjectGroup', { objectGroup: ISOLATED_WORLD }).catch(
      () => {},
    );
  }

  interface TargetInfo {
    found: boolean;
    count: number;
    desc?: string;
    visible?: boolean;
    enabled?: boolean;
    editable?: boolean;
    readonly?: boolean;
    stable?: boolean;
    covered?: string | null;
    center?: { x: number; y: number };
    tag?: string;
    inputType?: string | null;
    invalid?: string | null;
    outOfRange?: boolean;
    nearest?: string[];
  }

  /**
   * Wait until the target is there, visible, stable and (for input) enabled
   * and not covered, scrolled into view. Throws an actionable error when the
   * time runs out.
   */
  async function waitTarget(
    tc: TabControl,
    target: string,
    index: number | undefined,
    timeoutMs: number,
    need: {
      enabled?: boolean;
      uncovered?: boolean;
      editable?: boolean;
      /**
       * The op acts on the element through the DOM, not the pointer (a file
       * input, a native select): being in the document is enough, hidden or not.
       */
      attachedOnly?: boolean;
    },
  ): Promise<TargetInfo> {
    const deadline = now() + budget(Math.max(timeoutMs, 0));
    let info: TargetInfo = { found: false, count: 0 };
    for (;;) {
      info = (await callInPage(tc, RESOLVE_TARGET, [target, index ?? 0, 'info', true])) ?? info;
      const ready =
        info.found &&
        (need.attachedOnly || (info.visible && info.stable)) &&
        (!need.enabled || info.enabled) &&
        (!need.uncovered || !info.covered) &&
        (!need.editable || (info.editable && !info.readonly));
      if (ready) return info;
      if (now() >= deadline) break;
      await opSleep(POLL_MS);
    }
    const shown = JSON.stringify(target);
    if (!info.found) {
      const near = info.nearest?.length ? ` Nearest: ${info.nearest.join('; ')}.` : '';
      const why = info.invalid
        ? ` (not valid as CSS or XPath: ${cutText(info.invalid, 120)}; matched as text)`
        : '';
      throw new ControlError(
        'no_match',
        info.outOfRange
          ? `${shown} matches fewer elements than index ${index}.${near}`
          : `No element matches ${shown}${why}.${near} Use CSS, XPath (//…) or the element's visible text, or read the page with {"op":"accessibility"}.`,
      );
    }
    const desc = info.desc ?? shown;
    const reason =
      !need.attachedOnly && !info.visible
        ? 'it is not visible (hidden, display:none or zero size)'
        : !need.attachedOnly && !info.stable
          ? 'it kept moving (an animation)'
          : need.enabled && !info.enabled
            ? 'it is disabled'
            : need.uncovered && info.covered
              ? `another element covers it: ${info.covered}`
              : need.editable && info.readonly
                ? 'it is read-only'
                : need.editable && !info.editable
                  ? 'it is not a text field'
                  : 'it did not become ready';
    throw new ControlError(
      'not_interactable',
      `${desc} matched, but the agent cannot act on it: ${reason}. Waited ${timeoutMs} ms.`,
    );
  }

  async function elementObject(tc: TabControl, target: string, index?: number) {
    const obj = await callInPage(tc, RESOLVE_TARGET, [target, index ?? 0, 'element', false], {
      byValue: false,
    });
    if (!obj?.objectId)
      throw new ControlError('no_match', `No element matches ${JSON.stringify(target)}.`);
    return obj.objectId as string;
  }

  /**
   * Throw when the running op may not act any more: it is over, or the tab
   * now shows another site than the one the server checked (a navigation
   * while the op waited for its target). Every command that acts on the page
   * goes through here, so nothing is clicked, typed, run or written on a
   * site that was not authorized. `seen` is an origin just read from the page.
   */
  function assertPage(tc: TabControl, seen?: string | null) {
    const scope = opScope.getStore();
    if (!scope || scope.tabId !== tc.tabId) return;
    if (scope.retired) {
      throw new ControlError('timeout', 'The op already ended; nothing more was done.');
    }
    if (scope.expect === undefined) return;
    const urlOrigin = webOriginOf(browser.webContentsOf(tc.tabId)?.getURL() ?? '');
    const current = tc.docOrigin ?? urlOrigin;
    const moved =
      current !== scope.expect
        ? current
        : urlOrigin !== null && urlOrigin !== scope.expect
          ? urlOrigin
          : seen !== undefined && seen !== scope.expect
            ? seen
            : undefined;
    if (moved !== undefined) {
      throw new ControlError(
        'tab_changed',
        `The tab moved to another site (${moved ?? 'a page with no site'}) while the op was running, so it stopped before acting there. Run the op again.`,
      );
    }
  }

  /** A command that acts on the page: only while the op may still act on this site. */
  function pageCmd(tabId: number, method: string, params?: object): Promise<any> {
    const tc = tabs.get(tabId);
    if (tc) assertPage(tc);
    return cmd(tabId, method, params);
  }

  /**
   * Input goes to the frame under the pointer or the focused frame, not
   * necessarily the document the server checked. Before every input event,
   * confirm it lands in that document (or a frame of it the page can reach,
   * which is the same site); a frame of another site was never checked under
   * the site policy, so nothing is sent to it.
   */
  async function assertInputLands(tabId: number, point?: { x: number; y: number }) {
    const tc = tabs.get(tabId);
    if (!tc) return;
    const r = point
      ? await callInPage(tc, POINT_FRAME, [point.x, point.y])
      : await callInPage(tc, FOCUS_FRAME, []);
    if (!r?.ok) {
      throw new ControlError(
        'refused',
        `The ${point ? 'pointer' : 'keyboard'} input would land in a frame from another site (${r?.frame ?? 'unknown'}), which the site policy was not checked for, so nothing was sent there. Open that site in its own tab to act on it, or ask the human.`,
      );
    }
  }

  /** Whether a dialog came from the tab's own site (its document or a same-site frame). */
  function dialogFromTabSite(tc: TabControl, d: DevtoolsDialogInfo): boolean {
    const own = tc.docOrigin ?? webOriginOf(browser.webContentsOf(tc.tabId)?.getURL() ?? '');
    return !!own && webOriginOf(d.url) === own;
  }

  /**
   * The origin of the document that opened a dialog: its frame's URL, as
   * Chromium reports it. When Chromium also named the frame, that frame's
   * committed origin must be known and the same; an opaque, unread or
   * different one (an about:blank, srcdoc or sandboxed frame) gives null.
   */
  function dialogOpenerOrigin(tc: TabControl, d: DevtoolsDialogInfo): string | null {
    const fromUrl = webOriginOf(d.url);
    const frameId = dialogFrames.get(d);
    if (!frameId) return fromUrl;
    const known = tc.frames.get(frameId)?.origin ?? null;
    return known !== null && known === fromUrl ? fromUrl : null;
  }

  /**
   * The text to type into a prompt the op accepts. A flow run's held answer is
   * released only now, judged by the document that opened this prompt; the
   * page's message is never consulted. Other dialogs get nothing.
   */
  function promptTextFor(
    tc: TabControl,
    d: DevtoolsDialogInfo,
    a: DevtoolsControlAction,
    promptAnswer: PromptAnswer | undefined,
  ): string | undefined {
    if (d.type !== 'prompt') return undefined;
    if (!promptAnswer) return dialogTextOf(a);
    const held = promptAnswer(dialogOpenerOrigin(tc, d));
    if (held.value === undefined) {
      throw new ControlError(
        'refused',
        `${held.refused ?? 'No value is held for this prompt.'} The prompt is still open in the Browser view for the person.`,
      );
    }
    return held.value;
  }

  /**
   * The answer an op gives a dialog. Choosing in a confirm or prompt is input
   * to the document that asked; one from a frame of another site was never
   * checked under the site policy, so it is left for the human.
   */
  function answerFor(
    tc: TabControl,
    d: DevtoolsDialogInfo,
    policy: DialogPolicy | undefined,
  ): boolean | null {
    const answer = dialogAnswer(d, policy);
    if (answer === null) return null;
    if ((d.type === 'confirm' || d.type === 'prompt') && !dialogFromTabSite(tc, d)) return null;
    return answer;
  }

  /** Every mouse event: only where it lands in the checked document. */
  async function mouse(tabId: number, params: Record<string, unknown>) {
    await assertInputLands(tabId, { x: Number(params.x), y: Number(params.y) });
    await pageCmd(tabId, 'Input.dispatchMouseEvent', params);
  }

  /** Every key event: only while focus is in the checked document (a Tab can move it). */
  async function keyEvents(tabId: number, events: Array<Record<string, unknown>>) {
    for (const e of events) {
      await assertInputLands(tabId);
      await pageCmd(tabId, 'Input.dispatchKeyEvent', e);
    }
  }

  // ------------------------------------------------------- results

  function tabInfo(id: number): DevtoolsTabInfo | null {
    const state = browser.state();
    const t = browser.listTabs().find((x) => x.id === id);
    if (!t) return null;
    const tc = tabs.get(id);
    return {
      id: t.id,
      url: t.url,
      title: t.title,
      active: t.id === state.activeId,
      loading: t.loading,
      capture: capture.attachState(t.id),
      documentOrigin: tc?.docOrigin ?? webOriginOf(t.url),
    };
  }

  function pageAfter(tabId: number, mark: number, url: string) {
    const wc = browser.webContentsOf(tabId);
    const nowUrl = wc?.getURL() ?? '';
    return {
      url: nowUrl,
      title: wc?.getTitle() ?? '',
      navigated: navigationMark(tabId) !== mark || nowUrl !== url,
      loading: wc?.isLoading() ?? false,
    };
  }

  /** After input: give a navigation the input started a moment to begin, then to load. */
  async function settle(tabId: number, mark: number, timeoutMs = NAVIGATION_TIMEOUT_MS) {
    await opSleep(Math.min(150, budget(150)));
    const wc = browser.webContentsOf(tabId);
    if (!wc) return;
    if (!wc.isLoading() && navigationMark(tabId) === mark) return;
    await waitLoaded(tabId, timeoutMs);
  }

  async function waitLoaded(tabId: number, timeoutMs: number): Promise<boolean> {
    const deadline = now() + budget(timeoutMs);
    await opSleep(POLL_MS);
    for (;;) {
      const wc = browser.webContentsOf(tabId);
      if (!wc) return false;
      if (!wc.isLoading()) return true;
      if (now() >= deadline) return false;
      await opSleep(POLL_MS);
    }
  }

  // ------------------------------------------------------- dialogs

  /** Answering is input to the page: it goes through the same gate as a click. */
  async function answerDialog(tc: TabControl, accept: boolean, promptText?: string) {
    await pageCmd(tc.tabId, 'Page.handleJavaScriptDialog', {
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    });
    tc.dialog = null;
    changed();
  }

  /**
   * Run an op body while dialogs are answered by policy. A dialog the policy
   * leaves open stops the op right away (its pending protocol command would
   * wait for the dialog), with the dialog named.
   */
  async function withDialogs<T>(
    tc: TabControl,
    policy: DialogPolicy | undefined,
    handled: Array<DevtoolsDialogInfo & { accepted: boolean }>,
    body: () => Promise<T>,
    decide: (d: DevtoolsDialogInfo) => boolean | null = (d) => answerFor(tc, d, policy),
    /** Typed into a prompt this op opens, when it accepts it; throws to leave it open and stop. */
    promptText?: (d: DevtoolsDialogInfo) => string | undefined,
  ): Promise<T> {
    // Dialog events arrive outside the op's async context; answer within it,
    // so the answer meets the op's checks (site, Reset, takeover, still running).
    const scope = opScope.getStore();
    let stop: ((err: Error) => void) | null = null;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    stopped.catch(() => {});
    const listener = (d: DevtoolsDialogInfo) => {
      const answer = decide(d);
      if (answer === null) {
        stop?.(new DialogStop(d));
        return;
      }
      let text: string | undefined;
      try {
        text = answer && d.type === 'prompt' ? promptText?.(d) : undefined;
      } catch (err) {
        stop?.(err as Error);
        return;
      }
      handled.push({ ...d, accepted: answer });
      const send = () => answerDialog(tc, answer, text);
      (scope ? opScope.run(scope, send) : send()).catch((err: unknown) => {
        log(`[control] answering a dialog failed: ${(err as Error)?.message ?? err}`);
      });
    };
    tc.dialogListeners.add(listener);
    try {
      return await Promise.race([body(), stopped]);
    } finally {
      tc.dialogListeners.delete(listener);
    }
  }

  // ------------------------------------------------------- ops

  async function clickAt(
    tabId: number,
    x: number,
    y: number,
    a: Extract<DevtoolsControlAction, { op: 'click' }>,
  ) {
    const modifiers = modifierBits(a.modifiers);
    const buttons = a.button === 'left' ? 1 : a.button === 'right' ? 2 : 4;
    await mouse(tabId, { type: 'mouseMoved', x, y, modifiers });
    for (let i = 1; i <= a.clickCount; i++) {
      await mouse(tabId, {
        type: 'mousePressed',
        x,
        y,
        button: a.button,
        buttons,
        clickCount: i,
        modifiers,
      });
      await mouse(tabId, {
        type: 'mouseReleased',
        x,
        y,
        button: a.button,
        buttons: 0,
        clickCount: i,
        modifiers,
      });
    }
  }

  async function typeText(tabId: number, text: string) {
    for (const step of typingSteps(text)) {
      if ('insert' in step) {
        await assertInputLands(tabId);
        await pageCmd(tabId, 'Input.insertText', { text: step.insert });
      } else await keyEvents(tabId, step.keys);
    }
  }

  async function wheel(tabId: number, x: number, y: number, dx: number, dy: number) {
    await mouse(tabId, { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
  }

  async function viewportCenter(tabId: number): Promise<{ x: number; y: number }> {
    const m = await cmd(tabId, 'Page.getLayoutMetrics', {});
    const vp = m?.cssLayoutViewport ?? m?.layoutViewport ?? {};
    return {
      x: Math.round(Number(vp.clientWidth ?? 800) / 2),
      y: Math.round(Number(vp.clientHeight ?? 600) / 2),
    };
  }

  function pinned(tc: TabControl, expectOrigin: string | null | undefined) {
    if (expectOrigin === undefined) return;
    const origin = tc.docOrigin ?? webOriginOf(browser.webContentsOf(tc.tabId)?.getURL() ?? '');
    if (origin !== expectOrigin) {
      throw new ControlError(
        'tab_changed',
        `The tab moved to another site (${origin ?? 'a page with no site'}) before the op ran. Run the op again.`,
      );
    }
  }

  /** A frame of the tab with the protocol session it lives in (undefined: the page's). */
  interface FrameEntry {
    info: DevtoolsFrameInfo;
    session: string | undefined;
  }

  /**
   * Every frame of the tab, page first: the page session's frame tree, then
   * each out-of-process iframe's own tree on its child session (the
   * recorder's; nothing new is attached). A frame both trees name is taken
   * from the child session, where its document lives.
   */
  async function frameEntries(tc: TabControl): Promise<FrameEntry[]> {
    const out = new Map<string, FrameEntry>();
    const unknownOrigin = new Set<string>();
    const walk = (node: any, session: string | undefined) => {
      const queue: any[] = node ? [node] : [];
      // The cap bounds new frames only: a child session may still take over
      // a frame the page tree already listed, which is where its document is.
      let visited = 0;
      while (queue.length && visited++ < MAX_FRAMES * 4) {
        const n = queue.shift();
        const f = n?.frame;
        if (typeof f?.id === 'string' && (out.has(f.id) || out.size < MAX_FRAMES)) {
          if (treeFrameOrigin(f.securityOrigin) === undefined) unknownOrigin.add(f.id);
          else unknownOrigin.delete(f.id);
          out.set(f.id, {
            info: {
              id: f.id,
              parentId: typeof f.parentId === 'string' ? f.parentId : null,
              url: cutText(String(f.url ?? '') + String(f.urlFragment ?? ''), 2000),
              origin: treeFrameOrigin(f.securityOrigin) ?? null,
              ...(typeof f.name === 'string' && f.name ? { name: cutText(f.name, 200) } : {}),
              outOfProcess: session !== undefined,
            },
            session,
          });
        }
        for (const c of Array.isArray(n?.childFrames) ? n.childFrames : []) queue.push(c);
      }
    };
    const tree = await cmd(tc.tabId, 'Page.getFrameTree', {});
    walk(tree?.frameTree, undefined);
    for (const child of capture.childTargets?.(tc.tabId) ?? []) {
      if (child.type !== 'iframe' || !child.sessionId) continue;
      const sub = await cmd(tc.tabId, 'Page.getFrameTree', {}, child.sessionId).catch(() => null);
      walk(sub?.frameTree, child.sessionId);
    }
    // Where the tree gave no origin (srcdoc), the document's own, so the
    // listing, the server's judgment and the final check all see the same one.
    for (const [id, e] of out) {
      if (unknownOrigin.has(id)) e.info.origin = await documentOrigin(tc, id, e.session);
    }
    return [...out.values()];
  }

  async function listFrames(tc: TabControl): Promise<DevtoolsFrameInfo[]> {
    return (await frameEntries(tc)).map((e) => e.info);
  }

  /** The frame an evaluate `frame` argument names, by id, `url:` or iframe selector. */
  async function resolveFrame(tc: TabControl, ref: string, group: string): Promise<FrameEntry> {
    const entries = await frameEntries(tc);
    const hit = resolveFrameRef(
      entries.map((e) => e.info),
      ref,
    );
    let frameId: string | null = hit && hit !== 'selector' ? hit.id : null;
    if (hit === 'selector') {
      const el = await pageCmd(tc.tabId, 'Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(ref)})`,
        objectGroup: group,
      });
      const objectId = el?.result?.objectId;
      if (el?.exceptionDetails || !objectId) {
        throw new ControlError(
          'no_match',
          `No element in the page matches ${JSON.stringify(ref)}. List the frames with {"op":"frames"} and pass a frame id, or "url:" and part of the frame's URL.`,
        );
      }
      const node = await cmd(tc.tabId, 'DOM.describeNode', { objectId });
      frameId = typeof node?.node?.frameId === 'string' ? node.node.frameId : null;
      if (!frameId) {
        throw new ControlError(
          'bad_request',
          `${JSON.stringify(ref)} is not an iframe (or the frame has no document yet).`,
        );
      }
    }
    const entry = frameId ? entries.find((e) => e.info.id === frameId) : undefined;
    if (!entry) {
      throw new ControlError(
        'no_match',
        `No frame matches ${JSON.stringify(ref)}. List them with {"op":"frames"}.`,
      );
    }
    return entry;
  }

  /**
   * The frame's current document, bound for running script: its security
   * origin as Chromium holds it, and its main-world document object.
   *
   * An isolated world is created in the frame (on the frame's own session).
   * It belongs to the frame's document at that moment, and page script cannot
   * reach it, so `self.origin` there is the document's real origin: an
   * inherited one for about:blank and srcdoc, "null" when opaque. The same
   * document node is then resolved in the main world. The script later runs
   * on that object, so in that document's context or not at all: a frame that
   * navigated since has a new document and the call fails.
   */
  async function boundDocument(
    tc: TabControl,
    e: FrameEntry,
    group: string,
  ): Promise<{ objectId: string; origin: string | null }> {
    const contextId = await frameWorld(tc, e.info.id, e.session);
    if (contextId === null) {
      throw new ControlError('failed', 'The frame has no document to run script in yet.');
    }
    const origin = await worldOrigin(tc, contextId, e.session);
    const docRef = await cmd(
      tc.tabId,
      'Runtime.evaluate',
      { expression: 'document', contextId, objectGroup: group },
      e.session,
    );
    const isolatedDoc = docRef?.result?.objectId;
    if (typeof isolatedDoc !== 'string') {
      throw new ControlError('failed', "The frame's document could not be reached.");
    }
    const node = await cmd(tc.tabId, 'DOM.describeNode', { objectId: isolatedDoc }, e.session);
    const backendNodeId = node?.node?.backendNodeId;
    const main =
      typeof backendNodeId === 'number'
        ? await cmd(tc.tabId, 'DOM.resolveNode', { backendNodeId, objectGroup: group }, e.session)
        : null;
    const objectId = main?.object?.objectId;
    if (typeof objectId !== 'string') {
      throw new ControlError('failed', "The frame's document could not be reached.");
    }
    return { objectId, origin };
  }

  async function evaluate(
    tc: TabControl,
    a: Extract<DevtoolsControlAction, { op: 'evaluate' }>,
  ): Promise<{
    value?: DevtoolsEvaluateValue;
    exception?: DevtoolsEvaluateError;
    frame?: DevtoolsFrameInfo;
  }> {
    const group = 'agenthub-evaluate';
    const tabId = tc.tabId;
    const scope = opScope.getStore();
    let session: string | undefined;
    let frame: FrameEntry | undefined;
    const run = async () => {
      if (!a.frame) {
        return pageCmd(tabId, 'Runtime.evaluate', {
          expression: a.expression,
          awaitPromise: a.awaitPromise,
          replMode: true,
          userGesture: true,
          objectGroup: group,
          timeout: a.timeoutMs,
        });
      }
      frame = await resolveFrame(tc, a.frame, group);
      assertFrameSite(tc, frame.info, a.frameOrigin);
      session = frame.session;
      if (scope) scope.scriptSession = session;
      assertPage(tc);
      const doc = await boundDocument(tc, frame, group);
      assertFrameSite(tc, { ...frame.info, origin: doc.origin }, a.frameOrigin);
      assertPage(tc);
      return cmd(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId: doc.objectId,
          functionDeclaration: 'function (src) { return globalThis.eval(src); }',
          arguments: [{ value: a.expression }],
          awaitPromise: a.awaitPromise,
          userGesture: true,
          objectGroup: group,
        },
        session,
      );
    };
    try {
      // One deadline for running the script and turning its value into text:
      // reading the value runs page code too (a Proxy, a getter).
      const out = await withTimeout(
        (async () => {
          const res = await run();
          return shapeEvaluation(tc, res, a.maxBytes, group, session);
        })(),
        budget(a.timeoutMs + 250),
        () => {
          stopPageScript(scope, tabId, session);
          return new ControlError(
            'timeout',
            `The script or reading its result did not finish within ${a.timeoutMs} ms${a.awaitPromise ? ' (a promise that never settles?)' : ''}, so the page's running script was stopped. Raise "timeoutMs" (up to 25000), pass "awaitPromise": false, or return plain data.`,
          );
        },
      );
      const f = frame as FrameEntry | undefined;
      return f ? { ...out, frame: f.info } : out;
    } finally {
      if (scope) scope.scriptSession = undefined;
      await cmd(tabId, 'Runtime.releaseObjectGroup', { objectGroup: group }, session).catch(
        () => {},
      );
      if (session) {
        await cmd(tabId, 'Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
      }
    }
  }

  /**
   * The frame must show the site the server judged it by (`pinned`, set by
   * the server). Without a pin only a frame of the page's own site runs.
   */
  function assertFrameSite(
    tc: TabControl,
    f: DevtoolsFrameInfo,
    pinned: string | null | undefined,
  ) {
    const expected = pinned === undefined ? tc.docOrigin : pinned;
    if (f.origin === null || f.origin !== expected) {
      throw new ControlError(
        'tab_changed',
        pinned === undefined
          ? `The frame shows ${f.origin ?? 'a page with no site'}, another site than the page, and was not checked under the site policy, so nothing ran.`
          : `The frame moved to another site (${f.origin ?? 'a page with no site'}) before the script ran, so nothing ran. Run the op again.`,
      );
    }
  }

  async function shapeEvaluation(
    tc: TabControl,
    res: any,
    maxBytes: number,
    group: string,
    session?: string,
  ): Promise<{ value?: DevtoolsEvaluateValue; exception?: DevtoolsEvaluateError }> {
    if (res?.exceptionDetails) {
      const d = res.exceptionDetails;
      const description = String(
        d.exception?.description ?? d.exception?.value ?? d.text ?? 'Error',
      );
      const [first, ...rest] = description.split('\n');
      return {
        exception: {
          message: cutText(first || String(d.text ?? 'Error'), 1000),
          stack: rest.length ? cutText(rest.join('\n'), 4000) : null,
          line: typeof d.lineNumber === 'number' ? d.lineNumber + 1 : null,
          column: typeof d.columnNumber === 'number' ? d.columnNumber + 1 : null,
        },
      };
    }
    return { value: await shapeValue(tc, res?.result, maxBytes, group, session) };
  }

  async function shapeValue(
    tc: TabControl,
    r: any,
    maxBytes: number,
    group: string,
    session?: string,
  ): Promise<DevtoolsEvaluateValue> {
    const cap = (type: string, text: string, chars = text.length): DevtoolsEvaluateValue => ({
      type,
      text: text.length > maxBytes ? text.slice(0, maxBytes) : text,
      chars,
      truncated: chars > maxBytes || text.length > maxBytes,
    });
    if (!r || r.type === 'undefined') return cap('undefined', 'undefined');
    if (r.unserializableValue !== undefined) return cap(r.type, String(r.unserializableValue));
    if (r.type === 'string') return cap('string', JSON.stringify(r.value));
    if (r.type === 'number' || r.type === 'boolean') return cap(r.type, String(r.value));
    if (r.type === 'symbol' || r.type === 'function')
      return cap(r.type, String(r.description ?? r.type));
    if (r.subtype === 'null') return cap('null', 'null');
    if (r.subtype === 'node') return cap('node', String(r.description ?? 'node'));
    if (r.subtype === 'error') return cap('error', String(r.description ?? 'Error'));
    if (r.subtype === 'promise') return cap('promise', 'Promise (not awaited)');
    if (!r.objectId) return cap(r.subtype ?? r.type, JSON.stringify(r.value ?? null));
    try {
      const out = await cmd(
        tc.tabId,
        'Runtime.callFunctionOn',
        {
          objectId: r.objectId,
          functionDeclaration: SERIALIZE_VALUE,
          arguments: [{ value: maxBytes + 1 }],
          returnByValue: true,
          objectGroup: group,
        },
        session,
      );
      const v = out?.result?.value;
      if (v && typeof v.text === 'string')
        return cap(r.subtype ?? r.type, v.text, Number(v.chars) || v.text.length);
    } catch {
      // fall back to the description
    }
    return cap(r.subtype ?? r.type, String(r.description ?? r.type));
  }

  /**
   * A cookie domain the op names must be the tab's own host or a parent of
   * it: Chromium uses an explicit domain as given, so anything else would
   * write or delete another site's cookies on the strength of this site's check.
   */
  function checkCookieDomain(tc: TabControl, domain: string | undefined) {
    if (domain === undefined || !tc.docOrigin) return;
    const host = new URL(tc.docOrigin).hostname;
    if (!cookieDomainAllowed(domain, host)) {
      throw new ControlError(
        'refused',
        `Cookie domain ${domain} is not ${host} or a parent of it; the agent may only change cookies of the site the tab shows.`,
      );
    }
  }

  /**
   * Every cookie of the tab's site, at any path: the browser's cookies whose
   * domain is the tab's host or a parent of it. Asking by URL would miss a
   * cookie whose Path does not cover that URL.
   */
  async function siteCookies(
    tc: TabControl,
  ): Promise<Array<{ name: string; domain: string; path: string }>> {
    if (!tc.docOrigin) return [];
    const host = new URL(tc.docOrigin).hostname;
    let res: any;
    try {
      res = await cmd(tc.tabId, 'Storage.getCookies', {});
    } catch {
      res = await cmd(tc.tabId, 'Network.getAllCookies', {});
    }
    const all = Array.isArray(res?.cookies) ? res.cookies : [];
    return all.filter(
      (c: { domain?: unknown }) =>
        typeof c.domain === 'string' && cookieDomainAllowed(c.domain, host),
    );
  }

  async function cookieUrl(tc: TabControl): Promise<string> {
    if (!tc.docOrigin) {
      throw new ControlError(
        'bad_request',
        'The tab is not on a web page, so it has no cookies or storage.',
      );
    }
    return `${tc.docOrigin}/`;
  }

  /**
   * Emulation as the overrides Chromium holds: each setter records the
   * override before its command goes out (so Reset knows of it even if the
   * op stops midway) and sends the clear when given null. A device preset
   * owns the viewport, user agent and touch: applying one sets all three
   * (a desktop preset clears a phone's user agent and touch), and clearing
   * it clears all three, whatever preset set them.
   */
  async function emulate(
    tc: TabControl,
    a: Extract<DevtoolsControlAction, { op: 'emulate' }>,
    lines: string[],
  ) {
    const tabId = tc.tabId;
    const e = tc.emulation;
    const setViewport = async (v: DeviceViewport | null) => {
      if (v) e.viewport = { ...v };
      else delete e.viewport;
      await cmd(
        tabId,
        v ? 'Emulation.setDeviceMetricsOverride' : 'Emulation.clearDeviceMetricsOverride',
        v ? { ...v } : {},
      );
    };
    const setUserAgent = async (ua: string | null) => {
      if (ua) e.userAgent = ua;
      else delete e.userAgent;
      await cmd(tabId, 'Emulation.setUserAgentOverride', { userAgent: ua ?? '' });
    };
    const setTouch = async (on: boolean | null) => {
      if (on !== null) e.touch = on;
      else delete e.touch;
      await cmd(
        tabId,
        'Emulation.setTouchEmulationEnabled',
        on ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
      );
    };
    if (a.reset) {
      const had = Object.keys(e).length > 0;
      for (const k of Object.keys(e)) delete e[k as keyof EmulationState];
      if (tc.webContentsId !== null) deps.setGeolocationAllowed?.(tc.webContentsId, false);
      for (const [method, params] of CLEAR_COMMANDS) {
        if (method.startsWith('Emulation.') && method !== 'Emulation.setCPUThrottlingRate') {
          await cmd(tabId, method, params);
        }
      }
      if (had) lines.push('Cleared earlier emulation.');
    }
    if (a.device !== undefined) {
      if (a.device === null) {
        delete e.device;
        await setViewport(null);
        await setUserAgent(null);
        await setTouch(null);
        lines.push('Device emulation off (viewport, user agent and touch).');
      } else {
        const d = DEVICE_PRESETS[a.device];
        e.device = a.device;
        await setViewport(d.viewport);
        await setUserAgent(d.userAgent || null);
        await setTouch(d.touch ? true : null);
        lines.push(
          `Device: ${d.label} (${d.viewport.width}x${d.viewport.height} @${d.viewport.deviceScaleFactor}x${d.touch ? ', touch' : ''}${d.userAgent ? ', its user agent' : ", the browser's own user agent"}).`,
        );
      }
    }
    if (a.viewport !== undefined) {
      delete e.device;
      await setViewport(a.viewport);
      lines.push(
        a.viewport
          ? `Viewport: ${a.viewport.width}x${a.viewport.height} @${a.viewport.deviceScaleFactor}x${a.viewport.mobile ? ', mobile' : ''}.`
          : 'Viewport override off.',
      );
    }
    if (a.userAgent !== undefined) {
      delete e.device;
      await setUserAgent(a.userAgent);
      lines.push(
        a.userAgent === null
          ? 'User agent override off.'
          : `User agent: ${cutText(a.userAgent, 120)}.`,
      );
    }
    if (a.touch !== undefined) {
      delete e.device;
      await setTouch(a.touch);
      lines.push(`Touch emulation ${a.touch ? 'on' : 'off'}.`);
    }
    if (a.locale !== undefined) {
      if (a.locale) e.locale = a.locale;
      else delete e.locale;
      await cmd(tabId, 'Emulation.setLocaleOverride', a.locale ? { locale: a.locale } : {});
      lines.push(a.locale ? `Locale: ${a.locale}.` : 'Locale override off.');
    }
    if (a.timezone !== undefined) {
      if (a.timezone) e.timezone = a.timezone;
      else delete e.timezone;
      await cmd(tabId, 'Emulation.setTimezoneOverride', { timezoneId: a.timezone ?? '' });
      lines.push(a.timezone ? `Time zone: ${a.timezone}.` : 'Time zone override off.');
    }
    if (a.geolocation !== undefined) {
      const wcId = tc.webContentsId;
      if (a.geolocation) {
        // A permission grant is an effect too: only while the op may still act.
        authority();
        e.geolocation = { ...a.geolocation };
        if (wcId !== null) deps.setGeolocationAllowed?.(wcId, true);
        await cmd(tabId, 'Emulation.setGeolocationOverride', { ...a.geolocation });
        lines.push(
          `Geolocation: ${a.geolocation.latitude}, ${a.geolocation.longitude} (±${a.geolocation.accuracy} m); the page may read it while this is on.`,
        );
      } else {
        delete e.geolocation;
        if (wcId !== null) deps.setGeolocationAllowed?.(wcId, false);
        await cmd(tabId, 'Emulation.clearGeolocationOverride', {});
        lines.push('Geolocation override off.');
      }
    }
    changed();
  }

  async function throttle(
    tc: TabControl,
    a: Extract<DevtoolsControlAction, { op: 'throttle' }>,
    lines: string[],
  ) {
    if (a.network !== undefined) {
      const c = a.network ?? {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      };
      if (a.network) tc.throttle.network = a.network;
      else delete tc.throttle.network;
      await cmd(tc.tabId, 'Network.emulateNetworkConditions', {
        offline: c.offline,
        latency: c.latency,
        downloadThroughput: c.downloadThroughput,
        uploadThroughput: c.uploadThroughput,
      });
      lines.push(
        a.network
          ? `Network: ${a.network.offline ? 'offline' : `${a.network.preset ?? 'custom'} (latency ${a.network.latency} ms, down ${kbps(a.network.downloadThroughput)}, up ${kbps(a.network.uploadThroughput)})`}.`
          : 'Network throttling off.',
      );
    }
    if (a.cpuRate !== undefined) {
      if (a.cpuRate) tc.throttle.cpuRate = a.cpuRate;
      else delete tc.throttle.cpuRate;
      await cmd(tc.tabId, 'Emulation.setCPUThrottlingRate', { rate: a.cpuRate ?? 1 });
      lines.push(a.cpuRate ? `CPU: ${a.cpuRate}x slower.` : 'CPU throttling off.');
    }
    changed();
  }

  function kbps(bytesPerSecond: number): string {
    return bytesPerSecond < 0 ? 'unlimited' : `${Math.round((bytesPerSecond * 8) / 1000)} kbit/s`;
  }

  async function waitFor(
    tc: TabControl,
    a: Extract<DevtoolsControlAction, { op: 'wait' }>,
  ): Promise<string> {
    const tabId = tc.tabId;
    const deadline = now() + budget(a.timeoutMs);
    const timeout = (what: string) =>
      new ControlError(
        'timeout',
        `Waited ${a.timeoutMs} ms for ${what}; it did not happen. Raise "timeoutMs" (up to 25000) or check the page with {"op":"screenshot"}.`,
      );
    const w = a.for;
    switch (w.kind) {
      case 'time': {
        // Never report a wait it did not do: one longer than the op may still
        // take is refused up front, before anything waits.
        const allowed = Math.min(a.timeoutMs, remaining());
        if (w.ms > allowed) {
          throw new ControlError(
            'timeout',
            `A ${w.ms} ms wait does not fit: the op has ${Math.max(0, Math.floor(allowed))} ms left (its timeoutMs, or the op's time limit of about 27 s). Nothing was waited; use a shorter wait, or several.`,
          );
        }
        await opSleep(w.ms);
        return `Waited ${w.ms} ms.`;
      }
      case 'load':
      case 'domcontentloaded': {
        for (;;) {
          const wc = browser.webContentsOf(tabId);
          const state = await callInPage(tc, READY_STATE, []).catch(() => 'loading');
          const done =
            w.kind === 'load' ? state === 'complete' && !wc?.isLoading() : state !== 'loading';
          if (done) return `The page reached ${w.kind === 'load' ? 'load' : 'DOMContentLoaded'}.`;
          if (now() >= deadline) throw timeout(w.kind);
          await opSleep(POLL_MS);
        }
      }
      case 'networkidle': {
        // The recorder's network buffer is the record of every request since
        // the tab was attached, so a request started before this op (or
        // before the agent first used the tab) counts too.
        let quietSince = now();
        let seen = networkActivity(tabId);
        for (;;) {
          const activity = networkActivity(tabId);
          if (activity.open > 0 || activity.lastId !== seen.lastId) quietSince = now();
          seen = activity;
          if (activity.open === 0 && now() - quietSince >= NETWORK_IDLE_MS) {
            return `The network was idle for ${NETWORK_IDLE_MS} ms.`;
          }
          if (now() >= deadline) {
            throw timeout(`the network to go idle (${activity.open} request(s) still open)`);
          }
          await opSleep(POLL_MS);
        }
      }
      case 'url':
        for (;;) {
          const url = browser.webContentsOf(tabId)?.getURL() ?? '';
          if (waitUrlMatches(w.url, url)) return `The URL matches ${JSON.stringify(w.url)}.`;
          if (now() >= deadline) throw timeout(`the URL to match ${JSON.stringify(w.url)}`);
          await opSleep(POLL_MS);
        }
      case 'selector':
        for (;;) {
          const info = await callInPage(tc, RESOLVE_TARGET, [w.selector, 0, 'info', false]);
          const ok =
            w.state === 'hidden'
              ? !info?.found || !info.visible
              : w.state === 'attached'
                ? !!info?.found
                : !!(info?.found && info.visible);
          if (ok)
            return `${info?.desc ?? JSON.stringify(w.selector)} is ${w.state === 'hidden' ? 'hidden or gone' : w.state}.`;
          if (now() >= deadline) throw timeout(`${JSON.stringify(w.selector)} to be ${w.state}`);
          await opSleep(POLL_MS);
        }
    }
  }

  /** The body of one op on a tab, inside its queue and turn. */
  async function runOnTab(
    tc: TabControl,
    a: DevtoolsControlAction,
    expectOrigin: string | null | undefined,
    worktree: string | null,
    promptAnswer?: PromptAnswer,
  ): Promise<DevtoolsControlData> {
    const tabId = tc.tabId;
    const mark = navigationMark(tabId);
    const url = browser.webContentsOf(tabId)?.getURL() ?? '';
    const handled: Array<DevtoolsDialogInfo & { accepted: boolean }> = [];
    const policy = 'dialog' in a ? a.dialog : undefined;
    const data = (
      summary: string,
      extra: Partial<DevtoolsControlData> = {},
    ): DevtoolsControlData => ({
      op: a.op,
      summary,
      page: pageAfter(tabId, mark, url),
      ...(handled.length ? { dialogsHandled: handled } : {}),
      dialog: tc.dialog,
      ...extra,
    });
    // Runs inside the op's scope, which `run` set up when the op arrived:
    // everything below, including answering an open dialog, meets its checks
    // (see `cmd` and `assertPage`).
    return body();
    async function body() {
      // The tab must still show the site the server checked before anything,
      // so nothing on the page (not even an open dialog) is touched or read out otherwise.
      pinned(tc, expectOrigin);
      // An open dialog blocks the page's scripts: answer it first when the op says how.
      if (tc.dialog && PAGE_OPS.has(a.op)) {
        const answer = answerFor(tc, tc.dialog, policy);
        if (answer === null) {
          throw new ControlError(
            'busy',
            `A ${tc.dialog.type} dialog is open on this tab, and the page waits for it. Read it with {"op":"status"}, then answer it with {"op":"dialog","accept":true} or false (and "promptText" for a prompt), or pass "dialog":"accept" or "dismiss" with this op.`,
          );
        }
        const open = tc.dialog;
        const text = answer ? promptTextFor(tc, open, a, promptAnswer) : undefined;
        handled.push({ ...open, accepted: answer });
        await answerDialog(tc, answer, text);
      }
      return withDialogs(
        tc,
        policy,
        handled,
        async () => {
          switch (a.op) {
            case 'click': {
              const info = await waitTarget(
                tc,
                a.target,
                a.index,
                a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                { enabled: true, uncovered: true },
              );
              const checkedNow = async (): Promise<boolean | null> => {
                const objectId = await elementObject(tc, a.target, a.index);
                const r = await callInPage(tc, CHECKED_STATE, [], { objectId });
                return typeof r?.checked === 'boolean' ? r.checked : null;
              };
              if (a.ensure) {
                const want = a.ensure === 'checked';
                const before = await checkedNow();
                if (before === null) {
                  throw new ControlError(
                    'not_interactable',
                    `${info.desc} is not a checkbox, radio or switch, so it cannot be made ${a.ensure}.`,
                  );
                }
                if (before === want) {
                  await release(tc);
                  return data(`${info.desc} is already ${a.ensure}; not clicked.`);
                }
              }
              await clickAt(tabId, info.center!.x, info.center!.y, a);
              await settle(tabId, mark);
              if (a.ensure) {
                const after = await checkedNow().catch(() => null);
                await release(tc);
                if (after !== (a.ensure === 'checked')) {
                  throw new ControlError(
                    'failed',
                    `${info.desc} is not ${a.ensure} after the click.`,
                  );
                }
                return data(`Clicked ${info.desc}; it is ${a.ensure} now.`);
              }
              const verb =
                a.clickCount === 2
                  ? 'Double-clicked'
                  : a.button === 'right'
                    ? 'Right-clicked'
                    : 'Clicked';
              return data(
                `${verb} ${info.desc}${info.count > 1 ? ` (match ${(a.index ?? 0) + 1} of ${info.count})` : ''}.`,
              );
            }
            case 'hover': {
              const info = await waitTarget(
                tc,
                a.target,
                a.index,
                a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                { uncovered: true },
              );
              await mouse(tabId, { type: 'mouseMoved', x: info.center!.x, y: info.center!.y });
              await opSleep(100);
              return data(`Hovered over ${info.desc}.`);
            }
            case 'type': {
              // One path with or without a target: find the field, focus it,
              // clear it unless appending, type, read it back.
              let desc: string;
              let objectId: string;
              if (a.target) {
                const info = await waitTarget(
                  tc,
                  a.target,
                  a.index,
                  a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                  { enabled: true, editable: true },
                );
                desc = info.desc ?? a.target;
                objectId = await elementObject(tc, a.target, a.index);
              } else {
                await assertInputLands(tabId);
                const active = await callInPage(tc, ACTIVE_ELEMENT, [], { byValue: false });
                if (!active?.objectId) {
                  throw new ControlError(
                    'not_interactable',
                    'No text field has keyboard focus, so nothing was typed. Pass "target" (the field), or click it first.',
                  );
                }
                objectId = active.objectId as string;
                const field = await callInPage(tc, FIELD_INFO, [], { objectId });
                desc = `the focused ${field?.desc ?? 'element'}`;
                if (!field?.editable || field.disabled || field.readonly) {
                  throw new ControlError(
                    'not_interactable',
                    `${desc} does not take typed text (${field?.disabled ? 'disabled' : field?.readonly ? 'read-only' : 'not a text field'}), so nothing was typed. Use {"op":"press"} for keys.`,
                  );
                }
              }
              if (a.secret) {
                // A held secret is masked before it is typed, so no screenshot of
                // the page shows it afterwards, even if the page reveals the field.
                const masked = await callInPage(tc, MASK_SECRET_FIELD, [], { objectId }).catch(
                  () => null,
                );
                if (!masked?.ok) {
                  throw new ControlError(
                    'failed',
                    `${desc} could not be masked, so the held value was not typed into it.`,
                  );
                }
              }
              // Replace selects what the field holds; append puts the caret at its end.
              const focus = await callInPage(tc, FOCUS_ELEMENT, [a.clear ? 'clear' : 'end'], {
                objectId,
              });
              if (!focus?.focused) {
                throw new ControlError(
                  'not_interactable',
                  `${desc} did not take keyboard focus, so nothing was typed.`,
                );
              }
              if (a.clear && focus.had) {
                await keyEvents(
                  tabId,
                  chordEvents({ modifiers: [], key: keyDefinition('Backspace')! }),
                );
              }
              // A field that cannot place its caret from script (email, number
              // inputs) gets there with the End key.
              if (!a.clear && focus.atEnd === false) {
                await keyEvents(tabId, chordEvents({ modifiers: [], key: keyDefinition('End')! }));
              }
              await typeText(tabId, a.text);
              let after = '';
              const v = await callInPage(tc, READ_FIELD, [], { objectId }).catch(() => null);
              if (v?.password || a.secret)
                after = ` The field holds ${v?.chars ?? 0} character(s).`;
              else if (v && typeof v.value === 'string') {
                after = ` The field now holds ${JSON.stringify(cutText(v.value, 120))}${v.chars > 120 ? ` (${v.chars} chars)` : ''}.`;
              }
              if (a.submit)
                await keyEvents(
                  tabId,
                  chordEvents({ modifiers: [], key: keyDefinition('Enter')! }),
                );
              await release(tc);
              await settle(tabId, mark);
              return data(
                `Typed ${a.text.length} character(s) into ${desc}${a.submit ? ' and pressed Enter' : ''}.${after}`,
              );
            }
            case 'select': {
              const info = await waitTarget(
                tc,
                a.target,
                a.index,
                a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                { enabled: true, attachedOnly: true },
              );
              if (info.tag !== 'select') {
                throw new ControlError(
                  'not_interactable',
                  `${info.desc} is not a <select>. For a custom dropdown, click it, then click the option.`,
                );
              }
              const objectId = await elementObject(tc, a.target, a.index);
              const r = await callInPage(tc, SELECT_OPTIONS, [a.values, !!a.exact], { objectId });
              await release(tc);
              if (!r?.ok) {
                throw new ControlError(
                  'no_match',
                  `${info.desc}: ${r?.error ?? 'could not choose'}.${r?.options ? ` Options: ${r.options.join('; ')}` : ''}`,
                );
              }
              await settle(tabId, mark);
              return data(
                r.chosen.length
                  ? `Selected ${r.chosen.map((c: string) => JSON.stringify(c)).join(', ')} in ${info.desc}.`
                  : `Cleared the selection in ${info.desc}.`,
              );
            }
            case 'press': {
              let desc = '';
              if (a.target) {
                const info = await waitTarget(
                  tc,
                  a.target,
                  a.index,
                  a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                  { enabled: true },
                );
                const objectId = await elementObject(tc, a.target, a.index);
                const focus = await callInPage(tc, FOCUS_ELEMENT, ['keep'], { objectId });
                await release(tc);
                // Keys go to whatever has focus: if the target did not take it,
                // they would land on another element (Enter submitting another form).
                if (!focus?.focused) {
                  throw new ControlError(
                    'not_interactable',
                    `${info.desc} does not take keyboard focus, so no keys were sent. Target a focusable element (a field, button or link), or click it first.`,
                  );
                }
                desc = ` in ${info.desc}`;
              }
              for (const chord of a.keys) await keyEvents(tabId, chordEvents(chord));
              await settle(tabId, mark);
              return data(`Pressed ${a.keyNames.join(', ')}${desc}.`);
            }
            case 'scroll': {
              const step = a.amount ?? 600;
              let point: { x: number; y: number };
              let what = 'the page';
              let objectId: string | undefined;
              if (a.target) {
                const info = await waitTarget(
                  tc,
                  a.target,
                  a.index,
                  CONTROL_DEFAULT_TIMEOUT_MS,
                  {},
                );
                point = info.center!;
                what = info.desc ?? a.target;
                objectId = await elementObject(tc, a.target, a.index);
              } else point = await viewportCenter(tabId);
              if (a.direction === 'top' || a.direction === 'bottom') {
                const pos = await callInPage(
                  tc,
                  SCROLL_TO_EDGE,
                  [a.direction],
                  objectId ? { objectId } : {},
                );
                await release(tc);
                return data(
                  `Scrolled ${what} to the ${a.direction} (y ${pos?.y ?? '?'} of ${pos?.max ?? '?'}).`,
                );
              }
              const dx = a.direction === 'left' ? -step : a.direction === 'right' ? step : 0;
              const dy = a.direction === 'up' ? -step : a.direction === 'down' ? step : 0;
              await wheel(tabId, point.x, point.y, dx, dy);
              await opSleep(150);
              const pos = await callInPage(
                tc,
                SCROLL_POSITION,
                [],
                objectId ? { objectId } : {},
              ).catch(() => null);
              await release(tc);
              return data(
                `Scrolled ${what} ${a.direction} by ${step}px${pos ? ` (y ${pos.y} of ${pos.maxY})` : ''}.`,
              );
            }
            case 'upload': {
              const root = worktree;
              if (!root)
                throw new ControlError(
                  'failed',
                  "This session's worktree is not on this computer, so there is nothing to upload from.",
                );
              const paths: string[] = [];
              for (const f of a.files) {
                const r = await resolvePath(root, f);
                if (!r.ok)
                  throw new ControlError(
                    'refused',
                    `${r.error} Uploads come only from files inside the session worktree.`,
                  );
                paths.push(r.path);
              }
              const info = await waitTarget(
                tc,
                a.target,
                a.index,
                a.timeoutMs ?? CONTROL_DEFAULT_TIMEOUT_MS,
                { attachedOnly: true },
              );
              const el = await elementObject(tc, a.target, a.index);
              const input = await callInPage(tc, FILE_INPUT_FOR, [], {
                objectId: el,
                byValue: false,
              });
              if (!input?.objectId) {
                throw new ControlError(
                  'not_interactable',
                  `${info.desc} is not a file input and holds none. Target the <input type="file"> or its label.`,
                );
              }
              const meta = await callInPage(tc, FILE_INPUT_INFO, [], { objectId: input.objectId });
              if (paths.length > 1 && !meta?.multiple) {
                throw new ControlError(
                  'bad_request',
                  `${info.desc} takes one file; ${paths.length} were given.`,
                );
              }
              await pageCmd(tabId, 'DOM.setFileInputFiles', {
                files: paths,
                objectId: input.objectId,
              });
              await release(tc);
              await settle(tabId, mark);
              return data(
                `Attached ${a.files.map((f) => JSON.stringify(f)).join(', ')} to ${info.desc}.`,
              );
            }
            case 'wait':
              return data(await waitFor(tc, a));
            case 'evaluate': {
              const r = await evaluate(tc, a);
              return data(
                r.exception
                  ? 'The script threw.'
                  : `Evaluated ${a.expression.length} character(s) of script${r.frame ? ` in frame ${r.frame.id} (${r.frame.origin ?? 'no site'}${r.frame.outOfProcess ? ', out of process' : ''})` : ''}.`,
                r,
              );
            }
            case 'set_cookie': {
              const url2 = await cookieUrl(tc);
              checkCookieDomain(tc, a.domain);
              const res = await pageCmd(tabId, 'Network.setCookie', {
                name: a.name,
                value: a.value,
                url: url2,
                ...(a.domain ? { domain: a.domain } : {}),
                ...(a.path ? { path: a.path } : {}),
                ...(a.expires !== undefined ? { expires: a.expires } : {}),
                ...(a.httpOnly !== undefined ? { httpOnly: a.httpOnly } : {}),
                ...(a.secure !== undefined ? { secure: a.secure } : {}),
                ...(a.sameSite ? { sameSite: a.sameSite } : {}),
              });
              if (res && res.success === false) {
                throw new ControlError(
                  'bad_request',
                  `The browser refused cookie ${a.name} for ${tc.docOrigin} (its domain, path, Secure or SameSite settings do not fit the site).`,
                );
              }
              return data(
                `Set cookie ${a.name} (${a.value.length} chars) for ${tc.docOrigin}${a.domain ? ` on domain ${a.domain}` : ''}.`,
              );
            }
            case 'delete_cookie': {
              const url2 = await cookieUrl(tc);
              checkCookieDomain(tc, a.domain);
              await pageCmd(tabId, 'Network.deleteCookies', {
                name: a.name,
                url: url2,
                ...(a.domain ? { domain: a.domain } : {}),
                ...(a.path ? { path: a.path } : {}),
              });
              return data(`Deleted cookie ${a.name} of ${tc.docOrigin}.`);
            }
            case 'set_storage':
            case 'remove_storage': {
              await cookieUrl(tc);
              const r = await callInPage(tc, STORAGE_WRITE, [
                a.kind,
                a.op === 'set_storage' ? 'set' : 'remove',
                a.key,
                a.op === 'set_storage' ? a.value : '',
              ]);
              const where = a.kind === 'local' ? 'localStorage' : 'sessionStorage';
              return data(
                a.op === 'set_storage'
                  ? `Set ${where} ${JSON.stringify(cutText(a.key, 80))} (${a.value.length} chars) for ${tc.docOrigin}; it holds ${r?.length ?? '?'} item(s).`
                  : `Removed ${where} ${JSON.stringify(cutText(a.key, 80))} of ${tc.docOrigin}.`,
              );
            }
            case 'clear_storage': {
              await cookieUrl(tc);
              const origin = tc.docOrigin!;
              const done: string[] = [];
              const kinds = a.kinds.includes('all') ? (['all'] as const) : a.kinds;
              for (const k of kinds) {
                if (k === 'all') {
                  await pageCmd(tabId, 'Storage.clearDataForOrigin', {
                    origin,
                    storageTypes: 'all',
                  });
                  await callInPage(tc, STORAGE_WRITE, ['session', 'clear', '', '']).catch(() => {});
                  done.push('all site data (cookies, storage, IndexedDB, caches, service workers)');
                } else if (k === 'cookies') {
                  const list = await siteCookies(tc);
                  for (const c of list) {
                    await pageCmd(tabId, 'Network.deleteCookies', {
                      name: c.name,
                      domain: c.domain,
                      path: c.path,
                    });
                  }
                  done.push(`${list.length} cookie(s)`);
                } else {
                  await callInPage(tc, STORAGE_WRITE, [k, 'clear', '', '']);
                  done.push(k === 'local' ? 'localStorage' : 'sessionStorage');
                }
              }
              return data(`Cleared ${done.join(', ')} of ${origin}.`);
            }
            case 'intercept': {
              assertPage(tc);
              const rule = await interceptorOf(tc).add(a.rule, tc.docOrigin);
              return data(`Added interception rule ${describeInterceptRule(rule)}.`, {
                details: [
                  `It applies while this tab shows ${rule.origin ?? 'this page'}, to requests of the page, of its out-of-process iframes and of its workers and service workers (whatever their own site); others pass untouched. In the page's own frames, page loads (Document requests) are touched only for ${rule.origin ?? 'this page'} itself.`,
                  ...serviceWorkerNote(tc, false),
                ],
                status: statusFor(tc),
              });
            }
            case 'intercept_list':
              return data(`${tc.interceptor?.list().length ?? 0} interception rule(s).`, {
                details: serviceWorkerNote(tc, true),
                status: statusFor(tc),
              });
            case 'bypass_service_worker': {
              assertPage(tc);
              await pageCmd(tabId, 'Network.setBypassServiceWorker', { bypass: a.on });
              tc.swBypass = a.on;
              changed();
              return data(
                a.on
                  ? 'Page requests of this tab now skip its service worker and go to the network, where interception rules see them. The page may behave differently (no offline cache). Turn it off with {"op":"bypass_service_worker","on":false} or {"op":"reset"}.'
                  : 'Page requests of this tab go through its service worker again.',
                { status: statusFor(tc) },
              );
            }
            case 'frames': {
              if (a.frame) {
                const f = (await resolveFrame(tc, a.frame, 'agenthub-frames')).info;
                await cmd(tabId, 'Runtime.releaseObjectGroup', {
                  objectGroup: 'agenthub-frames',
                }).catch(() => {});
                return data(`Frame ${f.id}.`, { frames: [f] });
              }
              const frames = await listFrames(tc);
              return data(`${frames.length} frame(s), page first.`, { frames });
            }
            case 'intercept_remove': {
              const n = tc.interceptor ? await tc.interceptor.remove(a.id) : 0;
              if (!n && a.id !== 'all') {
                throw new ControlError(
                  'bad_request',
                  `No rule ${a.id} on this tab. List them with {"op":"intercept_list"}.`,
                );
              }
              return data(`Removed ${n} interception rule(s).`, { status: statusFor(tc) });
            }
            case 'throttle': {
              const lines: string[] = [];
              await throttle(tc, a, lines);
              return data(lines.join(' '), { status: statusFor(tc) });
            }
            case 'emulate': {
              const lines: string[] = [];
              await emulate(tc, a, lines);
              return data(lines.join(' ') || 'Emulation unchanged.', {
                details: tc.emulation.viewport
                  ? [
                      'The Browser view shows the page at the emulated size; it may be cut or scaled to fit.',
                    ]
                  : undefined,
                status: statusFor(tc),
              });
            }
            case 'clear_cache':
              await cmd(tabId, 'Network.clearBrowserCache', {});
              return data("Cleared the debug browser's HTTP cache (every site).");
            case 'dialog': {
              if (!tc.dialog)
                throw new ControlError('bad_request', 'No dialog is open on this tab.');
              const d = tc.dialog;
              if ((d.type === 'confirm' || d.type === 'prompt') && !dialogFromTabSite(tc, d)) {
                throw new ControlError(
                  'refused',
                  `The ${d.type} dialog comes from a frame of another site (${webOriginOf(d.url) ?? 'unknown'}), which the site policy was not checked for. Ask the human to answer it.`,
                );
              }
              await answerDialog(tc, a.accept, a.promptText);
              handled.push({ ...d, accepted: a.accept });
              await settle(tabId, mark);
              return data(`${a.accept ? 'Accepted' : 'Dismissed'} the ${d.type} dialog.`);
            }
            case 'status':
              return data('Interception, emulation and throttling on this tab.', {
                details: serviceWorkerNote(tc, true),
                status: statusFor(tc),
              });
            case 'reset': {
              const cleared = await clearAll(tc);
              return data(cleared.length ? `Reset ${cleared.join(', ')}.` : 'Nothing was active.', {
                status: statusFor(tc),
              });
            }
            default:
              throw new ControlError('bad_request', `Op ${a.op} does not run on a tab.`);
          }
        },
        undefined,
        (d) => promptTextFor(tc, d, a, promptAnswer),
      );
    }
  }

  function statusFor(tc: TabControl): DevtoolsControlStatus {
    const note = notes.get(tc.tabId);
    return {
      rules: tc.interceptor?.list() ?? [],
      ...(tc.interceptor ? { reach: tc.interceptor.reach() } : {}),
      serviceWorkerBypass: tc.swBypass,
      emulation: { ...tc.emulation },
      throttle: { ...tc.throttle },
      dialog: tc.dialog,
      humanReset: note?.humanReset ? { at: note.humanReset } : null,
    };
  }

  /**
   * What rules cannot see on a page a service worker controls: requests the
   * worker answers itself. `quiet` only when a rule has matched nothing yet.
   */
  function serviceWorkerNote(tc: TabControl, quiet: boolean): string[] {
    const rules = tc.interceptor?.list() ?? [];
    if (!rules.length || tc.swBypass) return [];
    if (!tc.interceptor || tc.interceptor.reach().serviceWorkers === 0) return [];
    if (quiet && !rules.some((r) => r.hits === 0)) return [];
    return [
      `A service worker runs for this page. Requests the worker makes are intercepted, but page requests it answers from its own cache never reach the network, so no rule sees them${quiet ? ' (a rule with 0 hits may be why)' : ''}. To send every page request to the network, where the rules apply, use {"op":"bypass_service_worker"}.`,
    ];
  }

  /** Notes the agent has not seen yet for a tab, as lines; read once. */
  function takeNotes(tabId: number): string[] {
    const note = notes.get(tabId);
    if (!note) return [];
    notes.delete(tabId);
    const out: string[] = [];
    if (note.humanReset) {
      out.push(
        `The human pressed Reset in the Browser view at ${new Date(note.humanReset).toISOString().slice(11, 19)}Z: interception, emulation and throttling on this tab were cleared. Do not set them again unless the human asks.`,
      );
    }
    if (note.lost)
      out.push(`Interception, emulation and throttling on this tab were cleared: ${note.lost}.`);
    return out;
  }

  /** Ops that load a URL or change tabs: they go through the browser manager. */
  async function navigationOp(
    a: Extract<
      DevtoolsControlAction,
      { op: 'navigate' | 'back' | 'forward' | 'reload' | 'new_tab' | 'switch_tab' | 'close_tab' }
    >,
    tabId: number | null,
  ): Promise<{ tab: number | null; data: DevtoolsControlData }> {
    const pageOf = (id: number, mark: number, url: string) => pageAfter(id, mark, url);
    switch (a.op) {
      case 'new_tab': {
        authority();
        const opened = browser.openTab(a.url);
        if (!opened.ok) throw new ControlError('refused', opened.message);
        if (a.url) await waitLoaded(opened.tabId, a.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
        return {
          tab: opened.tabId,
          data: {
            op: a.op,
            summary: `Opened tab ${opened.tabId}${a.url ? ` on ${a.url}` : ''}; it is the active tab now.`,
            page: pageOf(opened.tabId, -1, ''),
          },
        };
      }
      case 'switch_tab':
        authority();
        if (!browser.activate(a.tab))
          throw new ControlError('no_tab', `No tab ${a.tab}. List tabs with {"op":"tabs"}.`);
        return { tab: a.tab, data: { op: a.op, summary: `Tab ${a.tab} is the active tab now.` } };
      case 'close_tab': {
        const id = a.tab ?? browser.state().activeId;
        authority();
        if (id === null || !browser.closeTab(id)) {
          throw new ControlError(
            'no_tab',
            a.tab !== undefined ? `No tab ${a.tab}.` : 'There is no tab to close.',
          );
        }
        const active = browser.state().activeId;
        return {
          tab: active,
          data: {
            op: a.op,
            summary: `Closed tab ${id}.${active !== null ? ` Tab ${active} is active now.` : ' No tabs are left.'}`,
          },
        };
      }
      default: {
        const id = tabId!;
        const tc = await ensure(id);
        const mark = navigationMark(id);
        const url = browser.webContentsOf(id)?.getURL() ?? '';
        const handled: Array<DevtoolsDialogInfo & { accepted: boolean }> = [];
        // beforeunload is answered by default, so leaving a page never hangs.
        // A navigation is judged by its destination, not the page it leaves, so
        // it answers only alerts and the leave-page prompt, never a page's question.
        const decide = (d: DevtoolsDialogInfo) =>
          d.type === 'confirm' || d.type === 'prompt' ? null : answerFor(tc, d, a.dialog);
        await withDialogs(
          tc,
          a.dialog,
          handled,
          async () => {
            if (tc.dialog) {
              const answer = decide(tc.dialog);
              if (answer === null) throw new DialogStop(tc.dialog);
              handled.push({ ...tc.dialog, accepted: answer });
              await answerDialog(tc, answer);
            }
            if (a.op === 'navigate') {
              authority();
              const r = browser.navigateTab(id, a.url);
              if (!r.ok) throw new ControlError('refused', r.message);
            } else if ((authority(), !browser.historyTab(id, a.op))) {
              throw new ControlError(
                'bad_request',
                a.op === 'reload'
                  ? 'The tab has no page to reload.'
                  : `There is no page to go ${a.op} to.`,
              );
            }
            const loaded = await waitLoaded(id, a.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
            if (!loaded) log(`[control] tab ${id} still loading after ${a.timeoutMs} ms`);
          },
          decide,
        );
        const page = pageOf(id, mark, url);
        const verb =
          a.op === 'navigate'
            ? `Navigated to ${a.url}`
            : a.op === 'reload'
              ? 'Reloaded'
              : `Went ${a.op}`;
        return {
          tab: id,
          data: {
            op: a.op,
            summary: `${verb}${page.loading ? ' (still loading)' : ''}.`,
            page,
            ...(handled.length ? { dialogsHandled: handled } : {}),
            dialog: tc.dialog,
          },
        };
      }
    }
  }

  function fail(
    op: string,
    code: DevtoolsErrorCode,
    error: string,
    tab: DevtoolsTabInfo | null,
  ): DevtoolsResult {
    return { ok: false, op, code, error, tab };
  }

  /**
   * Run one control op. `tabId` is the tab the server checked (null for
   * new_tab); `expectOrigin` the site it checked, for ops pinned to one.
   */
  async function run(
    a: DevtoolsControlAction,
    tabId: number | null,
    expectOrigin?: string | null,
    opts: ControlRunOptions = {},
  ): Promise<DevtoolsResult> {
    const worktree = opts.worktree !== undefined ? opts.worktree : (deps.worktree?.() ?? null);
    if (disposed) return fail(a.op, 'no_window', 'The Code mode window closed.', null);
    const quiet =
      a.op === 'status' ||
      a.op === 'intercept_list' ||
      a.op === 'intercept_remove' ||
      a.op === 'reset' ||
      a.op === 'switch_tab' ||
      a.op === 'close_tab';
    const actOn = tabId ?? browser.state().activeId;
    /**
     * Admission, inside the tab's queue: wait for the person to be idle, and
     * from that instant on their input stops the op (`cmd` refuses its next
     * command). Tab setup and everything after run inside that window, so
     * nothing the person does between admission and acting slips past.
     */
    const arrivedAt = now();
    /**
     * The op's scope, from the moment it arrived: its deadline covers the
     * queue, admission, setup and every action; the person's Take over (or
     * input while no op held the tab) after `arrivedAt` stops it.
     */
    const newScope = (id: number | null, expect: string | null | undefined): OpScope => {
      const scope: OpScope = {
        tabId: id ?? -1,
        expect,
        retired: false,
        epoch: id === null ? 0 : epochOf(id),
        startedAt: arrivedAt,
        deadline: arrivedAt + opBudgetMs,
        cancelled: null,
        admitted: false,
        wakers: new Set(),
        scriptsRunning: 0,
      };
      if (id !== null) {
        const set = liveScopes.get(id) ?? new Set<OpScope>();
        set.add(scope);
        liveScopes.set(id, set);
      }
      return scope;
    };
    /** Inside the queue: the op's turn has come. */
    const admit = async (scope: OpScope, id: number | null) => {
      if (now() >= scope.deadline) {
        throw new ControlError(
          'timeout',
          'The op waited behind earlier ops on this tab until its time ran out; nothing was done.',
        );
      }
      if (id !== null) {
        const taken = heldByPerson(id, arrivedAt);
        if (taken) throw taken;
        if (!quiet) await waitForHuman(id);
        // A Reset while the op waited its turn applies to the ops before it, not to it.
        scope.epoch = epochOf(id);
      }
      scope.admitted = true;
      authority(scope);
    };
    /**
     * The hold (and the cover) starts once the op is admitted, that is after
     * the person stopped using the tab, and lasts until the op is done.
     * Before that the tab stays theirs, so their continued use is seen and
     * the op waits for it (or is refused as busy).
     */
    const holdWhile = async <T>(id: number | null, fn: () => Promise<T>): Promise<T> => {
      if (quiet || id === null) return fn();
      startActing(id);
      try {
        return await fn();
      } finally {
        stopActing(id);
      }
    };
    const inScope = async <T>(scope: OpScope, fn: () => Promise<T>): Promise<T> => {
      try {
        return await opScope.run(scope, fn);
      } finally {
        scope.retired = true;
        const set = liveScopes.get(scope.tabId);
        set?.delete(scope);
        if (set && !set.size) liveScopes.delete(scope.tabId);
      }
    };
    try {
      if (
        a.op === 'new_tab' ||
        a.op === 'switch_tab' ||
        a.op === 'close_tab' ||
        a.op === 'navigate' ||
        a.op === 'back' ||
        a.op === 'forward' ||
        a.op === 'reload'
      ) {
        if (tabId === null && a.op !== 'new_tab' && a.op !== 'switch_tab' && a.op !== 'close_tab') {
          return fail(
            a.op,
            'no_tab',
            'The Browser view has no open tab. Open one with {"op":"new_tab","url":"…"}.',
            null,
          );
        }
        const scope = newScope(actOn, undefined);
        const r = await queued(tabId, () =>
          inScope(scope, async () => {
            await admit(scope, actOn);
            return holdWhile(actOn, () => navigationOp(a, tabId));
          }),
        );
        const info = r.tab !== null ? tabInfo(r.tab) : null;
        const lines = r.tab !== null ? takeNotes(r.tab) : [];
        if (lines.length) r.data.details = [...(r.data.details ?? []), ...lines];
        return { ok: true, tab: info, data: r.data };
      }
      if (tabId === null)
        return fail(
          a.op,
          'no_tab',
          'The Browser view has no open tab. Open one with {"op":"new_tab","url":"…"}.',
          null,
        );
      if (!browser.webContentsOf(tabId)) return fail(a.op, 'no_tab', `No tab ${tabId}.`, null);
      const scope = newScope(tabId, expectOrigin);
      const out = await queued(tabId, () =>
        inScope(scope, async () => {
          await admit(scope, tabId);
          return holdWhile(tabId, async () => {
            const tc = await ensure(tabId);
            return runOnTab(tc, a, expectOrigin, worktree, opts.promptAnswer);
          });
        }),
      );
      const lines = takeNotes(tabId);
      if (lines.length) out.details = [...lines, ...(out.details ?? [])];
      return { ok: true, tab: tabInfo(tabId), data: out };
    } catch (err) {
      const tab = actOn !== null ? tabInfo(actOn) : null;
      if (err instanceof DialogStop) {
        const d = err.dialog;
        return {
          ok: true,
          tab,
          data: {
            op: a.op,
            summary: `The page opened a ${d.type} dialog and waits for an answer, so the op stopped there.`,
            details: [
              `Answer it with {"op":"dialog","accept":true} or {"op":"dialog","accept":false}${d.type === 'prompt' ? ' (add "promptText" for the answer)' : ''}.`,
            ],
            dialog: d,
            ...(actOn !== null ? { page: pageAfter(actOn, -1, '') } : {}),
          },
        };
      }
      if (err instanceof ControlError) return fail(a.op, err.code, err.message, tab);
      const message = (err as Error)?.message || String(err);
      if (/DevTools connection is (paused|detached|closed)|not recorded/.test(message)) {
        return fail(
          a.op,
          'not_attached',
          "The tab's DevTools connection is not attached right now; it reattaches on its own. Try again in a moment.",
          tab,
        );
      }
      return fail(a.op, 'failed', message, tab);
    }
  }

  /** One op per tab at a time. */
  function queued<T>(tabId: number | null, fn: () => Promise<T>): Promise<T> {
    if (tabId === null) return fn();
    const tail = queues.get(tabId) ?? Promise.resolve();
    const next = tail.then(fn, fn);
    const settled = next.then(
      () => {},
      () => {},
    );
    queues.set(tabId, settled);
    void settled.then(() => {
      if (queues.get(tabId) === settled) queues.delete(tabId);
    });
    return next;
  }

  return {
    run,
    /** What the Browser view shows for a tab: the badge text and whether the agent is acting. */
    tabControl(tabId: number): {
      badge: string | null;
      detail: string[];
      acting: boolean;
      holding: boolean;
    } {
      const tc = tabs.get(tabId);
      const badge = tc ? controlBadgeText(statusOf(tc)) : null;
      const detail = tc
        ? [
            ...(tc.interceptor
              ?.list()
              .map(
                (r) =>
                  `Intercept ${describeInterceptRule(r)} (${r.hits} hit${r.hits === 1 ? '' : 's'})`,
              ) ?? []),
            ...(tc.interceptor?.list().length ? [reachText(tc.interceptor.reach())] : []),
            ...(tc.swBypass ? ['Page requests skip the service worker'] : []),
            ...(badge ? [`Emulation and throttling: ${badge}`] : []),
          ]
        : [];
      return {
        badge,
        detail,
        acting: holding(tabId) || acting.has(tabId),
        holding: holding(tabId),
      };
    },
    /** The person pressed Reset: clear everything on the tab; the agent hears of it next time. */
    async resetByHuman(tabId: number): Promise<void> {
      // Ops started before this may send nothing more (see `cmd`), and stop now.
      epochs.set(tabId, epochOf(tabId) + 1);
      cancelOps(
        tabId,
        new ControlError(
          'tab_changed',
          'The human pressed Reset in the Browser view while this op ran, so it stopped there. Do not set the cleared state again unless the human asks.',
        ),
        true,
      );
      const tc = tabs.get(tabId);
      if (!tc) return;
      const before = controlBadgeText(statusOf(tc));
      if (before) notes.set(tabId, { ...notes.get(tabId), humanReset: now() });
      if (!recording(tabId)) {
        await lose(tabId, null, false);
        return;
      }
      // Clear now, so the page shows it at once, and again once an op that
      // was running has stopped: a command it sent before the Reset may land
      // after the first clear.
      const busy = queues.has(tabId);
      await clearAll(tc);
      if (busy) {
        await queued(tabId, async () => {
          const current = tabs.get(tabId);
          if (current && recording(tabId)) await clearAll(current);
        });
      }
      changed();
    },
    /** The person clicked, typed or scrolled in a tab. Ignored while the agent acts on it. */
    noteHumanInput(tabId: number): void {
      // While an op holds the tab the overlay covers it, so the person's
      // input cannot reach the page and what the tab reports is the agent's
      // own. The person stops an op with Take over (`takeOver`).
      if (holding(tabId)) return;
      lastHuman.set(tabId, now());
    },
    /**
     * The person pressed Take over on the overlay: the running op stops at
     * its next command and ops already queued for the tab do not start.
     */
    takeOver(tabId: number): void {
      takeovers.set(tabId, now());
      // Stop the running op and the queued ones now: their waits wake, they
      // return busy, and the cover goes as soon as they have.
      cancelOps(
        tabId,
        new ControlError(
          'busy',
          'The human pressed Take over in the Browser view, so the agent stopped and did not finish the op. Wait for them, or ask in chat, before trying again.',
        ),
        false,
      );
      changed();
    },
    /** The recorder's connection changed: overrides are gone when it is not the one they were set on. */
    connectionChanged(tabId: number): void {
      const tc = tabs.get(tabId);
      if (!tc) return;
      const attach = capture.attachState(tabId);
      if (attach?.state === 'recording' && attach.since === tc.attachedSince) return;
      void lose(
        tabId,
        attach?.state === 'paused'
          ? 'the human paused recording for this tab, which disconnects the agent'
          : 'the DevTools connection to the tab dropped',
        false,
      );
    },
    /** The tab closed: nothing of it stays. */
    tabClosed(tabId: number): void {
      void lose(tabId, null, false);
      notes.delete(tabId);
      lastHuman.delete(tabId);
      const a = acting.get(tabId);
      if (a?.linger) clearTimer(a.linger);
      acting.delete(tabId);
    },
    /**
     * What the control ops have set on a tab now (throttling, emulation,
     * interception), for measurements taken on it; none when untouched.
     */
    conditionsFor(tabId: number): DevtoolsRunConditions {
      const tc = tabs.get(tabId);
      return {
        emulation: { ...(tc?.emulation ?? {}) },
        throttle: { ...(tc?.throttle ?? {}) },
        interceptRules: tc?.interceptor?.list().length ?? 0,
      };
    },
    /** What interception rules did to requests of a tab, by protocol request id. */
    interceptedFor(tabId: number): Record<string, string> {
      return tabs.get(tabId)?.interceptor?.hits() ?? {};
    },
    /** The window closed. */
    dispose(): void {
      if (disposed) return;
      for (const id of [...tabs.keys()]) void lose(id, null, false);
      for (const a of acting.values()) if (a.linger) clearTimer(a.linger);
      acting.clear();
      disposed = true;
    },
    /** Whether a tab has control state. */
    hasState: (tabId: number) => tabs.has(tabId),
  };
}

export type BrowserControl = ReturnType<typeof createBrowserControl>;

/** What a session's devtools request reaches: its window's browser, recorder and controller. */
export interface DevtoolsWindowTarget {
  browser: ControlBrowser;
  control: BrowserControl | null;
  /** The agent's JavaScript debugger on this browser. */
  debugger?: BrowserDebugger | null;
  /** The session's worktree on this machine. */
  folder: string | null;
  /** Placeholder values of the window's flow runs (debug-browser-flows.ts). */
  flowSecrets?: FlowRunSecrets | null;
  /** Maps recorded stack frames to worktree files. */
  frames?: Pick<FrameMapper, 'map'> | null;
}

/**
 * Control ops that run page script or send the page input: on a page the
 * agent's debugger holds paused they would wait until it resumes.
 */
const PAUSE_BLOCKED_OPS: ReadonlySet<string> = new Set([...PAGE_OPS, 'dialog']);

/**
 * The one entry for every devtools op from the local server: control ops go
 * to the window's controller, reads to the inspector. Network lists are
 * marked with what interception rules did to their requests.
 */
export function createDevtoolsRouter(deps: {
  inspector: { run(req: DevtoolsRequest): Promise<DevtoolsResult> };
  resolve(sessionId: string, hubUrl: string | null): DevtoolsWindowTarget | null;
}) {
  async function run(req: DevtoolsRequest): Promise<DevtoolsResult> {
    const rawOp = (req?.action as { op?: unknown } | undefined)?.op;
    if (isDevtoolsDebuggerOp(rawOp)) return runDebugger(req, rawOp);
    if (isDevtoolsFlowInternalOp(rawOp)) return runFlowInternal(req);
    if (!isDevtoolsControlOp(rawOp)) {
      const read = await deps.inspector.run(req);
      const r = await withMappedFrames(req, read);
      if (r.ok && r.data.op === 'network') {
        const target = deps.resolve(req.sessionId, req.hubUrl ?? null);
        const tabId = r.tab?.id;
        const hits =
          target?.control && tabId !== undefined ? target.control.interceptedFor(tabId) : {};
        const shown: Record<string, string> = {};
        for (const rec of r.data.records) {
          if (rec.kind === 'network' && hits[rec.requestId])
            shown[rec.requestId] = hits[rec.requestId];
        }
        if (Object.keys(shown).length) return { ...r, data: { ...r.data, intercepted: shown } };
      }
      return r;
    }
    const fail = (code: DevtoolsErrorCode, error: string): DevtoolsResult => ({
      ok: false,
      op: rawOp,
      code,
      error,
    });
    if (!SESSION_ID_RE.test(req?.sessionId ?? ''))
      return fail('bad_request', 'Invalid session id.');
    // Never trust the shape: parse again, as the server did.
    const parsed = parseDevtoolsAction((req.action ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return fail('bad_request', parsed.detail);
    if (!isDevtoolsControlOp(parsed.action.op)) return fail('bad_request', 'Not a control op.');
    const action = parsed.action as DevtoolsControlAction;
    const target = deps.resolve(req.sessionId, typeof req.hubUrl === 'string' ? req.hubUrl : null);
    if (!target) {
      return fail(
        'no_window',
        'This session has no Code mode window on this computer, so there is no debug browser to drive. Ask the human to open the session in Code mode.',
      );
    }
    if (!target.control) return fail('not_attached', 'Nothing drives this browser.');
    let pinned = action;
    if (action.op === 'type') {
      // A flow run types a placeholder: the value main holds for the run, never sent by the server.
      const token = parseFlowSecretToken(action.text);
      if (token) {
        // The site the server checked; the op refuses to run if the tab is elsewhere.
        const held = target.flowSecrets?.value(token.runId, token.name, req.expectOrigin);
        if (held?.value === undefined) {
          return fail(
            held?.refused ? 'refused' : 'bad_request',
            held?.refused ?? `No value is held for placeholder {${token.name}} in this run.`,
          );
        }
        pinned = { ...action, text: held.value, secret: true };
      }
    }
    let promptAnswer: PromptAnswer | undefined;
    if ('dialogText' in pinned && typeof pinned.dialogText === 'string') {
      // The same for a prompt's answer the run asks for, released only when
      // the prompt opens and judged by the document that opened it (which need
      // not be the page the step started on), never sent.
      const token = parseFlowSecretToken(pinned.dialogText);
      if (token) {
        const secrets = target.flowSecrets;
        if (!secrets?.holds(token.runId, token.name)) {
          return fail(
            'bad_request',
            `No value is held for placeholder {${token.name}} in this run.`,
          );
        }
        const { dialogText: _token, ...rest } = pinned as DevtoolsControlAction & {
          dialogText?: string;
        };
        pinned = rest as DevtoolsControlAction;
        promptAnswer = (origin) => secrets.value(token.runId, token.name, origin, 'prompt');
      }
    }
    const tabId = pinned.op === 'new_tab' ? null : (pinned.tab ?? target.browser.state().activeId);
    if (tabId !== null && PAUSE_BLOCKED_OPS.has(pinned.op) && target.debugger?.isPaused(tabId)) {
      return fail(
        'busy',
        `The page is paused in your debugger, so ${pinned.op} would wait until it runs again. Resume it first with {"op":"resume"}.`,
      );
    }
    return target.control.run(pinned, tabId, req.expectOrigin, {
      worktree: target.folder,
      ...(promptAnswer ? { promptAnswer } : {}),
    });
  }

  /** The local server's flow-run bookkeeping: hold values, ask the person, end the run. */
  async function runFlowInternal(req: DevtoolsRequest): Promise<DevtoolsResult> {
    const a = req.action as DevtoolsFlowInternalAction;
    const fail = (code: DevtoolsErrorCode, error: string): DevtoolsResult => ({
      ok: false,
      op: a.op,
      code,
      error,
    });
    if (!SESSION_ID_RE.test(req?.sessionId ?? ''))
      return fail('bad_request', 'Invalid session id.');
    if (typeof a.runId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(a.runId)) {
      return fail('bad_request', 'Invalid run id.');
    }
    const target = deps.resolve(req.sessionId, typeof req.hubUrl === 'string' ? req.hubUrl : null);
    const secrets = target?.flowSecrets;
    if (!target || !secrets) {
      return fail(
        'no_window',
        'This session has no Code mode window on this computer, so a flow cannot run. Ask the human to open the session in Code mode.',
      );
    }
    const ok = (data: DevtoolsFlowInternalData): DevtoolsResult => ({ ok: true, tab: null, data });
    switch (a.op) {
      case 'flow_secrets': {
        const values = nameDict<string>();
        for (const [k, v] of Object.entries(isRecord(a.values) ? a.values : {})) {
          if (typeof v === 'string' && v.length <= 10_000) values[k] = v;
        }
        const bindings = isRecord(a.bindings)
          ? (a.bindings as Record<string, FlowSiteBinding[]>)
          : undefined;
        const r = secrets.deposit(a.runId, values, bindings);
        return ok({
          op: 'flow_internal',
          held: r.held,
          ...(r.refused.length ? { refused: r.refused } : {}),
        });
      }
      case 'flow_prompt': {
        const fields = (Array.isArray(a.placeholders) ? a.placeholders : [])
          .filter(
            (p) =>
              isRecord(p) &&
              typeof p.name === 'string' &&
              /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(p.name),
          )
          .map((p) => ({
            name: p.name,
            label: typeof p.label === 'string' ? p.label.slice(0, 120) : p.name,
            secret: true,
          }));
        if (!fields.length) return fail('bad_request', 'No placeholders to ask for.');
        // All of them or none: asking for some would let the run start without the rest.
        if (fields.length > FLOW_MAX_PLACEHOLDERS) {
          return fail('bad_request', `A flow asks for at most ${FLOW_MAX_PLACEHOLDERS} values.`);
        }
        const flow = typeof a.flow === 'string' ? a.flow.slice(0, 120) : 'flow';
        return ok({ op: 'flow_internal', state: secrets.ask(a.runId, flow, fields) });
      }
      case 'flow_prompt_status':
        return ok({
          op: 'flow_internal',
          state: secrets.promptState(a.runId),
          held: secrets.held(a.runId),
        });
      case 'flow_end':
        secrets.end(a.runId);
        return ok({ op: 'flow_internal' });
    }
    return fail('bad_request', 'Unknown flow op.');
  }

  /**
   * Stack frames of console messages, errors and request initiators in
   * worktree terms. Done here, after the read and outside the recorder, with
   * a time budget: frames whose maps are still loading are left as they are
   * and counted.
   */
  async function withMappedFrames(
    req: DevtoolsRequest,
    r: DevtoolsResult,
  ): Promise<DevtoolsResult> {
    if (!r.ok || !r.tab) return r;
    const op = r.data.op;
    if (op !== 'console' && op !== 'errors' && op !== 'network' && op !== 'network_detail')
      return r;
    const frames = deps.resolve(req.sessionId, req.hubUrl ?? null)?.frames;
    if (!frames) return r;
    try {
      if (r.data.op === 'network_detail') {
        const m = await frames.map(r.tab.id, [r.data.record]);
        return {
          ...r,
          data: {
            ...r.data,
            record: m.records[0],
            ...(m.unmapped ? { framesUnmapped: m.unmapped } : {}),
          },
        };
      }
      const data = r.data as Extract<DevtoolsOkData, { op: 'console' | 'errors' | 'network' }>;
      const m = await frames.map(r.tab.id, data.records as CaptureRecord[]);
      return {
        ...r,
        data: {
          ...data,
          records: m.records,
          ...(m.unmapped ? { framesUnmapped: m.unmapped } : {}),
        } as DevtoolsOkData,
      };
    } catch {
      // Mapping is extra: the read stands without it.
      return r;
    }
  }

  async function runDebugger(req: DevtoolsRequest, op: string): Promise<DevtoolsResult> {
    const fail = (code: DevtoolsErrorCode, error: string): DevtoolsResult => ({
      ok: false,
      op,
      code,
      error,
    });
    if (!SESSION_ID_RE.test(req?.sessionId ?? ''))
      return fail('bad_request', 'Invalid session id.');
    const parsed = parseDevtoolsAction((req.action ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return fail('bad_request', parsed.detail);
    if (!isDevtoolsDebuggerOp(parsed.action.op)) return fail('bad_request', 'Not a debugger op.');
    const action = parsed.action as DevtoolsDebuggerAction;
    const target = deps.resolve(req.sessionId, typeof req.hubUrl === 'string' ? req.hubUrl : null);
    if (!target) {
      return fail(
        'no_window',
        'This session has no Code mode window on this computer, so there is no debug browser to debug. Ask the human to open the session in Code mode.',
      );
    }
    if (!target.debugger) return fail('not_attached', 'This browser has no debugger.');
    const tabId = action.tab ?? target.browser.state().activeId;
    return target.debugger.run(action, tabId, req.expectOrigin, { worktree: target.folder });
  }
  return { run };
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isRecord(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
