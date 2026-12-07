/**
 * The drive ops of the `chrome` tool on a session's tabs: navigate, back,
 * forward, reload, click, type, select, scroll, wait, press, hover, dialog,
 * switch_tab and close_tab, over `chrome.debugger`. The Hub judged the site
 * policy and approvals before an op gets here; this module acts, only on
 * the tabs of the op's session (SessionTabs), and only while the tab still
 * shows the site the Hub checked (`expectOrigin`).
 *
 * The op bodies are the desktop debug browser's own
 * (shared/utils/devtoolsControlCdp.ts, page scripts in
 * shared/utils/devtoolsPageScripts.ts); this module supplies the page they
 * run on.
 *
 * Turn-taking: it is the person's browser. A script in an isolated world of
 * each session tab reports their clicks, keys, wheel and touches through a
 * binding only that world can call. An op waits until they have been idle
 * for `HUMAN_IDLE_MS` and is refused as busy when they keep going for
 * `HUMAN_WAIT_MS`. Input while an op runs (and shortly after) is the agent's
 * own, since Chrome reports protocol input as trusted too.
 *
 * Sign-ins: the agent never types into a password or one-time-code field in
 * the person's Chrome, and an op that leaves a tab on a sign-in form or a
 * CAPTCHA says so, so the agent asks the person to do it in that tab.
 */
import {
  CONTROL_POLL_MS,
  ControlError,
  HUMAN_IDLE_MS,
  HUMAN_WAIT_MS,
  createCdpInput,
  dialogAnswer,
  humanBusyMessage,
  inputTarget,
  isPageInputOp,
  unlandedInputError,
  runPageInputOp,
  type ControlPage,
} from '../../shared/utils/devtoolsControlCdp.js';
import {
  NAVIGATION_TIMEOUT_MS,
  type DevtoolsControlAction,
  type DevtoolsControlData,
  type DevtoolsDialogInfo,
  type DialogPolicy,
} from '../../shared/utils/devtoolsControl.js';
import {
  ACTIVE_ELEMENT,
  CHECKED_STATE,
  FIELD_INFO,
  FOCUSED_NODE,
  FOCUSED_SECRET,
  FOCUS_FRAME,
  FOREIGN_FRAME_FOCUS,
  POINT_FRAME,
  POINT_NODE,
  READ_FIELD,
  READY_STATE,
  RESOLVE_TARGET,
  SCROLL_POSITION,
  SECRET_FIELD,
  SIGN_IN_GATE,
} from '../../shared/utils/devtoolsPageScripts.js';
import {
  webOriginOf,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import { CHROME_DRIVE_OP_SET } from '../../shared/utils/chromeExtensionProtocol.js';
import type { DebuggerTarget } from './debugger-target.js';
import type { SessionTabs } from './session-tabs.js';

/** The drive ops the extension runs. Everything else the Hub refuses before it gets here. */
export const CHROME_DRIVE_OPS = CHROME_DRIVE_OP_SET;

/**
 * Protocol commands that only read. Every other command an op sends acts on
 * the page (input, a load, a dialog answer, a page script that focuses,
 * selects or scrolls) and is sent only while the person is not using the
 * tab; a command not named here counts as acting.
 */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'Page.getFrameTree',
  'Page.createIsolatedWorld',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Runtime.releaseObjectGroup',
  'DOM.describeNode',
]);

/** Page scripts that only read the page (shared/utils/devtoolsPageScripts.ts). */
const READ_ONLY_SCRIPTS: ReadonlySet<string> = new Set([
  ACTIVE_ELEMENT,
  CHECKED_STATE,
  FIELD_INFO,
  FOCUSED_NODE,
  FOCUSED_SECRET,
  FOCUS_FRAME,
  FOREIGN_FRAME_FOCUS,
  POINT_FRAME,
  POINT_NODE,
  READ_FIELD,
  READY_STATE,
  SCROLL_POSITION,
  SECRET_FIELD,
  SIGN_IN_GATE,
]);

/** Whether a command an op sends only reads the page. */
export function readsOnly(method: string, params: object): boolean {
  if (READ_ONLY_METHODS.has(method)) return true;
  if (method !== 'Runtime.callFunctionOn') return false;
  const p = params as { functionDeclaration?: unknown; arguments?: Array<{ value?: unknown }> };
  const fn = typeof p.functionDeclaration === 'string' ? p.functionDeclaration : '';
  if (READ_ONLY_SCRIPTS.has(fn)) return true;
  // Finding a target reads, unless it is asked to scroll the target into view.
  return fn === RESOLVE_TARGET && p.arguments?.[3]?.value !== true;
}

/** One op, from arriving to its answer, fits in this (the Hub waits 30 s). */
export const OP_BUDGET_MS = 27_000;
/** How long after its command the watch's report of the agent's own input event may arrive. */
export const ECHO_WINDOW_MS = 1000;
const WORLD = 'agenthub-control';
const TURN_WORLD = 'agenthub-turn';
const TURN_BINDING = '__agentHubHumanInput';
const BUSY_WHERE = 'in their Chrome';

/** Reports the person's input in the tab; runs in its own isolated world, where only it sees the binding. */
export const TURN_WATCH_SCRIPT = `(() => {
  if (globalThis.__agentHubTurn) return;
  globalThis.__agentHubTurn = true;
  const send = globalThis[${JSON.stringify(TURN_BINDING)}];
  if (typeof send !== 'function') return;
  // Every event, unthrottled: the control tells the agent's own input apart
  // by matching each one it sent (see expectEcho), not by time.
  const note = (e) => {
    if (!e.isTrusted) return;
    try { send(JSON.stringify({ type: e.type, key: typeof e.key === 'string' ? e.key : '' })); } catch (err) {}
  };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    addEventListener(type, note, { capture: true, passive: true });
  }
})()`;

export const SIGN_IN_HANDOFF_TEXT =
  'This tab is on a sign-in form. It is their own Chrome: ask the human to sign in in that tab themselves, then continue. Do not type a password or code they did not give you.';
export const CAPTCHA_HANDOFF_TEXT =
  'This tab shows a CAPTCHA or bot check. Ask the human to complete it in that tab themselves, then continue.';
export const PASSWORD_FIELD_REFUSAL =
  "That field takes a password or one-time code. In the human's own Chrome the agent does not type those: ask them to sign in in that tab themselves (their browser may fill it in), then continue. Nothing was typed.";

/** The op's action as the Hub sent it (already parsed and judged). */
type DriveAction = DevtoolsControlAction;

interface TabState {
  /** Main-frame navigations seen. */
  navigations: number;
  dialog: DevtoolsDialogInfo | null;
  dialogListeners: Set<(d: DevtoolsDialogInfo) => void>;
  /**
   * The input watch on the tab's current protocol client: `ready` once both
   * install commands succeeded. Until then nothing tells the agent the
   * person is typing, so no op may act on the tab.
   */
  watch: 'none' | 'installing' | 'ready' | 'failed';
}

export interface ChromeControlDeps {
  tabs: SessionTabs;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  humanIdleMs?: number;
  humanWaitMs?: number;
  opBudgetMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  log?: (m: string) => void;
}

/** A frame-focus check that cannot answer in this long reads as "not busy"; the op's own commands are bounded too. */
const FRAME_FOCUS_TIMEOUT_MS = 2000;

export function createChromeControl(deps: ChromeControlDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const humanIdleMs = deps.humanIdleMs ?? HUMAN_IDLE_MS;
  const humanWaitMs = deps.humanWaitMs ?? HUMAN_WAIT_MS;
  const opBudgetMs = deps.opBudgetMs ?? OP_BUDGET_MS;
  const log = deps.log ?? (() => {});
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  /** `p`, or `err` once `ms` have passed: no command or wait holds an op past its time. */
  function bounded<T>(p: Promise<T>, ms: number, err: () => Error): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimer(() => reject(err()), Math.max(0, ms));
      p.then(
        (v) => {
          clearTimer(timer);
          resolve(v);
        },
        (e) => {
          clearTimer(timer);
          reject(e);
        },
      );
    });
  }
  const states = new Map<number, TabState>();
  const lastHuman = new Map<number, number>();
  /** Input commands of the agent in flight per tab. */
  /** The watch reports the agent's own input is expected to produce, per tab. */
  const echoes = new Map<number, Array<{ type: string; key: string; until: number }>>();
  const queues = new Map<number, Promise<unknown>>();

  function stateOf(tabId: number): TabState {
    let s = states.get(tabId);
    if (!s) {
      s = { navigations: 0, dialog: null, dialogListeners: new Set(), watch: 'none' };
      states.set(tabId, s);
    }
    return s;
  }

  /**
   * The watch heard a trusted event in a tab. Chrome reports the agent's own
   * protocol input as trusted too, so each input event the agent sends
   * registers the one event it will produce (`expectEcho`); a report that
   * matches one consumes it, and every other report is the person's, however
   * close in time to the agent's own input. Matching is one for one: when the
   * person's event happens to consume an echo, the agent's real echo then
   * counts as theirs, so a mistake errs toward "busy".
   */
  function noteHumanInput(tabId: number, payload?: unknown): void {
    let type = '';
    let key = '';
    try {
      const p = typeof payload === 'string' && payload.startsWith('{') ? JSON.parse(payload) : null;
      type = String(p?.type ?? payload ?? '');
      key = String(p?.key ?? '');
    } catch {
      type = String(payload ?? '');
    }
    const list = (echoes.get(tabId) ?? []).filter((e) => e.until > now());
    const i = list.findIndex((e) => e.type === type && (e.key === '' || e.key === key));
    if (i >= 0) {
      list.splice(i, 1);
      echoes.set(tabId, list);
      return;
    }
    echoes.set(tabId, list);
    lastHuman.set(tabId, now());
  }

  /** The event the watch will report for an input command, or null when it reports none. */
  function echoOf(method: string, params: object): { type: string; key: string } | null {
    const p = params as { type?: unknown; key?: unknown };
    if (method === 'Input.dispatchMouseEvent') {
      if (p.type === 'mousePressed') return { type: 'pointerdown', key: '' };
      if (p.type === 'mouseWheel') return { type: 'wheel', key: '' };
      return null;
    }
    if (method === 'Input.dispatchKeyEvent' && (p.type === 'keyDown' || p.type === 'rawKeyDown')) {
      return { type: 'keydown', key: typeof p.key === 'string' ? p.key : '' };
    }
    return null;
  }

  /** Install the input watch on the tab's protocol client, unless it is there or on its way. */
  function installWatch(tabId: number, target: DebuggerTarget, s: TabState): void {
    if (s.watch === 'ready' || s.watch === 'installing') return;
    s.watch = 'installing';
    void (async () => {
      try {
        const send = (m: string, p: object) => target.debugger.sendCommand(m, p);
        await send('Runtime.addBinding', { name: TURN_BINDING, executionContextName: TURN_WORLD });
        await send('Page.addScriptToEvaluateOnNewDocument', {
          source: TURN_WATCH_SCRIPT,
          worldName: TURN_WORLD,
          runImmediately: true,
        });
        // A detach while installing started a new client: this one's install is void.
        if (s.watch === 'installing') s.watch = 'ready';
      } catch (err) {
        if (s.watch === 'installing') s.watch = 'failed';
        log(`[chrome] input watch on tab ${tabId}: ${String((err as Error)?.message ?? err)}`);
      }
    })();
  }

  /** Follow a session tab: its navigations, dialogs and the person's input. */
  function watch(tabId: number, target: DebuggerTarget): void {
    const s = stateOf(tabId);
    target.on('did-navigate', () => {
      s.navigations++;
    });
    target.on('detach', () => {
      // A new protocol client starts without the binding and script.
      s.watch = 'none';
      s.dialog = null;
    });
    target.on('destroyed', () => {
      states.delete(tabId);
      lastHuman.delete(tabId);
      echoes.delete(tabId);
    });
    target.debugger.on('message', (_e: unknown, method: string, params: any) => {
      if (s.watch === 'none' || s.watch === 'failed') installWatch(tabId, target, s);
      switch (method) {
        case 'Runtime.bindingCalled':
          if (params?.name === TURN_BINDING) noteHumanInput(tabId, params?.payload);
          return;
        case 'Page.javascriptDialogOpening': {
          const d: DevtoolsDialogInfo = {
            type: params?.type ?? 'alert',
            message: String(params?.message ?? '').slice(0, 10_000),
            url: String(params?.url ?? ''),
            ...(typeof params?.defaultPrompt === 'string'
              ? { defaultPrompt: params.defaultPrompt }
              : {}),
          };
          s.dialog = d;
          for (const fn of [...s.dialogListeners]) fn(d);
          return;
        }
        case 'Page.javascriptDialogClosed':
          s.dialog = null;
          return;
        default:
          return;
      }
    });
    installWatch(tabId, target, s);
  }

  /** Whether the tab's focus is inside a frame of another site, read without touching the page. */
  /**
   * The one answer to "is the person using this tab now?", for admission
   * and before every command that acts: they clicked, typed or scrolled
   * within `humanIdleMs` (the watch heard it), or the tab's keyboard focus
   * is in a frame the watch cannot hear (another site's frame, a frame in a
   * closed web component), where they may be typing.
   */
  async function personBusy(
    tabId: number,
    target: DebuggerTarget | undefined,
  ): Promise<ControlError | null> {
    // Without a working watch the person's typing goes unheard: never act then.
    const s = states.get(tabId);
    if (s?.watch !== 'ready') {
      if (target && s && (s.watch === 'none' || s.watch === 'failed')) {
        installWatch(tabId, target, s);
      }
      return new ControlError(
        'busy',
        'The agent cannot yet tell whether the human is using this tab (its input watch is not running there), so it did not act. Try again in a moment; if it keeps failing, ask the human to reload the tab.',
      );
    }
    if (now() - (lastHuman.get(tabId) ?? 0) < humanIdleMs) {
      return new ControlError('busy', humanBusyMessage(BUSY_WHERE));
    }
    // Chromium runs no page script while a JavaScript dialog is open on the
    // tab, so the frame probe could never answer, and the frozen page cannot
    // take the person's input either: with a dialog open only the checks
    // above apply (the watch, recent input), wherever the check is made.
    if (s.dialog) return null;
    if (!target) return new ControlError('no_tab', 'The tab is gone.');
    const focus = await foreignFrameFocus(target);
    if (!focus.busy) return null;
    return new ControlError(
      'busy',
      `The human's keyboard focus is in an embedded frame of another site in this tab (${focus.frame ?? 'unknown'}), where the agent cannot tell whether they are typing, so it did not act. Ask them to click outside it, or wait.`,
    );
  }

  /**
   * The one gate before anything that changes the person's tab: every
   * command that is not a known read, and closing the tab. In order: the
   * person is not using it (`personBusy`, which fails closed on anything it
   * cannot tell), then `landing` (for input, where it lands, as the last page
   * read), then synchronous checks with nothing awaited before the caller
   * acts: no new input, no navigation since the gate began, the watch still
   * running, and the caller's own `final` checks.
   */
  async function gate(
    tabId: number,
    target: DebuggerTarget | undefined,
    opts: { landing?: () => Promise<void>; final: () => void },
  ): Promise<void> {
    const s = stateOf(tabId);
    const generation = s.navigations;
    const busy = await personBusy(tabId, target);
    if (busy) throw busy;
    await opts.landing?.();
    if (now() - (lastHuman.get(tabId) ?? 0) < humanIdleMs) {
      throw new ControlError('busy', humanBusyMessage(BUSY_WHERE));
    }
    if (s.navigations !== generation) {
      throw new ControlError(
        'tab_changed',
        'The page changed while the op checked whether the human was using it, so nothing was done. Run the op again.',
      );
    }
    if (s.watch !== 'ready') {
      throw new ControlError(
        'busy',
        'The input watch stopped while the op checked the tab, so nothing was done.',
      );
    }
    opts.final();
  }

  async function foreignFrameFocus(
    target: DebuggerTarget,
  ): Promise<{ busy: boolean; frame?: string | null }> {
    const send = (m: string, p: object) =>
      bounded(
        target.debugger.sendCommand(m, p),
        FRAME_FOCUS_TIMEOUT_MS,
        () => new Error('timeout'),
      );
    try {
      const tree = await send('Page.getFrameTree', {});
      const world = await send('Page.createIsolatedWorld', {
        frameId: tree?.frameTree?.frame?.id,
        worldName: TURN_WORLD,
      });
      const res = await send('Runtime.callFunctionOn', {
        functionDeclaration: FOREIGN_FRAME_FOCUS,
        executionContextId: world?.executionContextId,
        returnByValue: true,
        awaitPromise: true,
      });
      const v = res?.result?.value as
        | { busy?: unknown; frame?: unknown; focused?: unknown }
        | undefined;
      if (v?.busy === true) {
        return { busy: true, frame: typeof v.frame === 'string' ? v.frame : null };
      }
      if (v?.focused === false) return { busy: false };
      if (v?.focused !== true) {
        return { busy: true, frame: 'unknown: the check got no answer from the tab' };
      }
      // The page has focus: a closed web component may hold the frame it is in.
      const t = await inputTarget({
        call: async (fn, args, opts = {}) => {
          const r = await send('Runtime.callFunctionOn', {
            functionDeclaration: fn,
            arguments: args.map((value) => ({ value })),
            executionContextId: world?.executionContextId,
            returnByValue: opts.byValue !== false,
            awaitPromise: true,
          });
          return opts.byValue === false ? r?.result : r?.result?.value;
        },
        send: (method, params) => send(method, params),
      });
      return t.frame !== null ? { busy: true, frame: t.frame } : { busy: false };
    } catch {
      // A check that could not read the tab proves nothing: count it as busy.
      return { busy: true, frame: 'unknown: the check could not read the tab' };
    }
  }

  function queued<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(tabId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    queues.set(tabId, tail);
    void tail.then(() => {
      if (queues.get(tabId) === tail) queues.delete(tabId);
    });
    return run;
  }

  function tabInfo(sessionId: string, tabId: number): DevtoolsTabInfo | null {
    const t = deps.tabs.tabOf(sessionId, tabId);
    if (!t) return null;
    const url = t.target.getURL();
    return {
      id: tabId,
      url,
      title: t.title,
      active: deps.tabs.activeTabOf(sessionId) === tabId,
      loading: t.loading,
      capture: null,
      documentOrigin: webOriginOf(url),
    };
  }

  function fail(
    op: string,
    code: ControlError['code'],
    error: string,
    tab: DevtoolsTabInfo | null,
  ): DevtoolsResult {
    return { ok: false, op, code, error, ...(tab ? { tab } : {}) };
  }

  async function run(request: {
    sessionId: string;
    action: unknown;
    expectOrigin?: string | null;
  }): Promise<DevtoolsResult> {
    const a = request.action as DriveAction;
    const op = String((a as { op?: unknown })?.op ?? '');
    const sessionId = request.sessionId;
    if (!CHROME_DRIVE_OPS.has(op)) {
      return fail(op, 'unknown_request', `The extension does not run ${op}.`, null);
    }
    if (a.op === 'switch_tab') {
      if (!deps.tabs.markActive(sessionId, a.tab)) {
        return fail(
          op,
          'no_tab',
          `No tab ${a.tab} in this session. List them with {"op":"tabs"}.`,
          null,
        );
      }
      return {
        ok: true,
        tab: tabInfo(sessionId, a.tab),
        data: { op: 'switch_tab', summary: `The agent works in tab ${a.tab} now.` },
      };
    }
    const tabId = a.tab ?? deps.tabs.activeTabOf(sessionId);
    if (tabId === null || !deps.tabs.tabOf(sessionId, tabId)) {
      return fail(
        op,
        'no_tab',
        tabId === null
          ? 'This session has no tabs in the human\'s Chrome. Open one with {"op":"new_tab","url":"…"}.'
          : `No tab ${tabId} in this session. List them with {"op":"tabs"}.`,
        null,
      );
    }
    const arrivedAt = now();
    const deadline = arrivedAt + opBudgetMs;
    /**
     * Inside the tab's queue: the op's turn has come once the person is idle.
     * Their input in an embedded frame of another site never reaches the
     * watch, so while the focused tab has focus inside such a frame they may
     * be typing there: the op waits, then refuses as busy.
     */
    const admit = async () => {
      if (now() >= deadline) {
        throw new ControlError(
          'timeout',
          'The op waited behind earlier ops on this tab until its time ran out; nothing was done.',
        );
      }
      const waitUntil = Math.min(now() + humanWaitMs, deadline);
      for (;;) {
        const busy = await personBusy(tabId, deps.tabs.tabOf(sessionId, tabId)?.target);
        if (!busy) return;
        if (now() >= waitUntil) throw busy;
        await sleep(CONTROL_POLL_MS * 2);
      }
    };
    if (a.op === 'close_tab') {
      let closed: boolean;
      try {
        // Closing takes the tab away from the person too: never while they use it.
        closed = await queued(tabId, async () => {
          await admit();
          const target = deps.tabs.tabOf(sessionId, tabId)?.target;
          // Judged again where the tab is removed, after anything queued before it.
          return deps.tabs.closeTab(sessionId, tabId, () =>
            gate(tabId, target, {
              final: () => {
                if (now() >= deadline) throw new ControlError('timeout', 'The op ran out of time.');
                const origin = target ? webOriginOf(target.getURL()) : null;
                if (request.expectOrigin !== undefined && origin !== request.expectOrigin) {
                  throw new ControlError(
                    'tab_changed',
                    `The tab moved to another site (${origin ?? 'a page with no site'}) since it was checked, so it was not closed. Run the op again.`,
                  );
                }
              },
            }),
          );
        });
      } catch (err) {
        const tab = tabInfo(sessionId, tabId);
        if (err instanceof ControlError) return fail(op, err.code, err.message, tab);
        return fail(op, 'failed', (err as Error)?.message || String(err), tab);
      }
      if (!closed) return fail(op, 'no_tab', `No tab ${tabId} in this session.`, null);
      const next = deps.tabs.activeTabOf(sessionId);
      return {
        ok: true,
        tab: next !== null ? tabInfo(sessionId, next) : null,
        data: {
          op: 'close_tab',
          summary: `Closed tab ${tabId}.${next !== null ? ` The agent works in tab ${next} now.` : ' This session has no tabs left.'}`,
        },
      };
    }
    try {
      const data = await queued(tabId, async () => {
        await admit();
        return runOnTab(sessionId, tabId, a, request.expectOrigin, deadline);
      });
      deps.tabs.markActive(sessionId, tabId);
      return { ok: true, tab: tabInfo(sessionId, tabId), data };
    } catch (err) {
      const tab = tabInfo(sessionId, tabId);
      if (err instanceof ControlError) return fail(op, err.code, err.message, tab);
      return fail(op, 'failed', (err as Error)?.message || String(err), tab);
    }
  }

  async function runOnTab(
    sessionId: string,
    tabId: number,
    a: DriveAction,
    expectOrigin: string | null | undefined,
    deadline: number,
  ): Promise<DevtoolsControlData> {
    const entry = deps.tabs.tabOf(sessionId, tabId)!;
    const target = entry.target;
    const s = stateOf(tabId);
    const mark = s.navigations;
    const startUrl = target.getURL();
    const remaining = () => Math.max(0, deadline - now());
    const budget = (ms: number) => Math.min(ms, remaining());
    const opSleep = (ms: number) => sleep(Math.min(ms, remaining()));
    /**
     * The op answered (it may have stopped at a dialog while a command was
     * still in flight): whatever of its body is left sends nothing more, so
     * it never acts alongside the next op.
     */
    let retired = false;
    const outOfTime = () =>
      new ControlError(
        'timeout',
        `The op ran out of time (about ${Math.round(opBudgetMs / 1000)} s) and stopped; nothing more was sent.`,
      );
    const raw = async (method: string, params: object = {}): Promise<any> => {
      if (retired) throw new ControlError('busy', 'The op already answered.');
      if (now() >= deadline) throw outOfTime();
      if (!readsOnly(method, params)) {
        // The person may have started using the tab while the op waited
        // (for a target, a load, a `wait`): their turn wins, right before acting.
        await gate(tabId, target, {
          // Where input lands, and for keys whether the focused field is
          // secret: the last page read before the send.
          landing:
            method === 'Input.dispatchMouseEvent'
              ? () => {
                  const p = params as { x?: unknown; y?: unknown };
                  return assertInputLands({ x: Number(p.x), y: Number(p.y) });
                }
              : method === 'Input.dispatchKeyEvent' || method === 'Input.insertText'
                ? assertKeyboard
                : undefined,
          final: () => {
            if (retired) throw new ControlError('busy', 'The op already answered.');
            if (now() >= deadline) throw outOfTime();
            assertSite();
          },
        });
      }
      const echo = echoOf(method, params);
      const expected = echo ? { ...echo, until: Infinity } : null;
      if (expected) echoes.set(tabId, [...(echoes.get(tabId) ?? []), expected]);
      try {
        // Bounded by the op's time: a renderer that never answers cannot hold
        // the tab's queue, and the late answer finds the op retired.
        return await bounded(target.debugger.sendCommand(method, params), remaining(), outOfTime);
      } finally {
        // The report comes a moment after the command; one not seen by then never comes.
        if (expected) expected.until = now() + ECHO_WINDOW_MS;
      }
    };
    const handled: Array<DevtoolsDialogInfo & { accepted: boolean }> = [];
    /**
     * The one origin this op may answer dialogs from: the site the Hub
     * checked for it (the pinned origin), or for a page load the destination
     * it authorized. A dialog from anywhere else (a redirect to another site,
     * a frame of another site) is left open for a separately judged op.
     */
    const dialogOrigin: string | null =
      a.op === 'navigate'
        ? webOriginOf(a.url)
        : a.op === 'back' || a.op === 'forward'
          ? a.expectUrl !== undefined
            ? webOriginOf(a.expectUrl)
            : null
          : (expectOrigin ?? null);
    const mayAnswer = (d: DevtoolsDialogInfo) =>
      dialogOrigin !== null && webOriginOf(d.url) === dialogOrigin;
    const policy: DialogPolicy | undefined =
      'dialog' in a && typeof a.dialog === 'string' ? a.dialog : undefined;

    let isolated: { context: number; mark: number } | null = null;
    /** The tab must still show the checked site; `seen` is an origin just read from Chrome. */
    const assertSite = (seen?: string | null) => {
      if (expectOrigin === undefined) return;
      const origin = seen !== undefined ? seen : webOriginOf(target.getURL());
      if (origin !== expectOrigin) {
        throw new ControlError(
          'tab_changed',
          `The tab moved to another site (${origin ?? 'a page with no site'}) before the op ran. Run the op again.`,
        );
      }
    };
    const isolatedContext = async (): Promise<number> => {
      if (isolated && isolated.mark === s.navigations) return isolated.context;
      const tree = await raw('Page.getFrameTree');
      const frame = tree?.frameTree?.frame;
      if (typeof frame?.id !== 'string')
        throw new ControlError('failed', 'The page has no main frame.');
      assertSite(
        typeof frame.securityOrigin === 'string' ? webOriginOf(frame.securityOrigin) : null,
      );
      const world = await raw('Page.createIsolatedWorld', { frameId: frame.id, worldName: WORLD });
      const context = Number(world?.executionContextId);
      if (!Number.isFinite(context))
        throw new ControlError('failed', 'The page has no script context.');
      isolated = { context, mark: s.navigations };
      return context;
    };
    const call = async (
      fn: string,
      args: unknown[],
      opts: { byValue?: boolean; objectId?: string } = {},
    ): Promise<any> => {
      const params: Record<string, unknown> = {
        functionDeclaration: fn,
        arguments: args.map((value) => ({ value })),
        returnByValue: opts.byValue !== false,
        awaitPromise: true,
        objectGroup: WORLD,
      };
      if (opts.objectId) params.objectId = opts.objectId;
      else params.executionContextId = await isolatedContext();
      let res: any;
      try {
        res = await raw('Runtime.callFunctionOn', params);
      } catch (err) {
        // A navigation took the context away; one retry on a fresh one, on the same site only.
        if (err instanceof ControlError) throw err;
        if (opts.objectId || !/context|not found/i.test(String((err as Error)?.message))) throw err;
        isolated = null;
        params.executionContextId = await isolatedContext();
        res = await raw('Runtime.callFunctionOn', params);
      }
      if (res?.exceptionDetails) {
        throw new ControlError(
          'failed',
          `The page script failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'error'}`,
        );
      }
      return opts.byValue === false ? res?.result : res?.result?.value;
    };
    /** Where input would land, judged by the shared check; keyboard input also by the focused field. */
    const probe = { call, send: (method: string, params: object) => raw(method, params) };
    const assertInputLands = async (point?: { x: number; y: number }) => {
      assertSite();
      const t = await inputTarget(probe, point);
      if (t.frame !== null) throw unlandedInputError(!!point, t.frame);
    };
    const assertKeyboard = async () => {
      assertSite();
      const t = await inputTarget(probe, undefined, { secrets: true });
      if (t.frame !== null) throw unlandedInputError(false, t.frame);
      if (t.secret === true) throw new ControlError('refused', PASSWORD_FIELD_REFUSAL);
      if (t.secret !== false) {
        throw new ControlError(
          'refused',
          'The agent could not tell which field has keyboard focus, so no keys were sent. Ask the human to do this step in that tab.',
        );
      }
    };
    const loading = () => deps.tabs.tabOf(sessionId, tabId)?.loading ?? false;
    const waitLoaded = async (timeoutMs: number): Promise<boolean> => {
      const until = now() + budget(timeoutMs);
      await opSleep(CONTROL_POLL_MS);
      for (;;) {
        if (!deps.tabs.tabOf(sessionId, tabId)) return false;
        if (!loading()) return true;
        if (now() >= until) return false;
        await opSleep(CONTROL_POLL_MS);
      }
    };
    const page: ControlPage = {
      call,
      async element(target, index) {
        const obj = await call(RESOLVE_TARGET, [target, index ?? 0, 'element', false], {
          byValue: false,
        });
        if (!obj?.objectId) {
          throw new ControlError('no_match', `No element matches ${JSON.stringify(target)}.`);
        }
        return obj.objectId as string;
      },
      async release() {
        await raw('Runtime.releaseObjectGroup', { objectGroup: WORLD }).catch(() => {});
      },
      // Where each event lands is judged inside `raw`, after the busy check.
      input: createCdpInput({ send: (method, params) => raw(method, params) }),
      assertInputLands: () => assertKeyboard(),
      async settle() {
        await opSleep(Math.min(150, budget(150)));
        if (!loading() && s.navigations === mark) return;
        await waitLoaded(NAVIGATION_TIMEOUT_MS);
      },
      sleep: opSleep,
      now,
      budget,
      remaining,
      async viewportCenter() {
        const m = await raw('Page.getLayoutMetrics');
        const vp = m?.cssLayoutViewport ?? m?.layoutViewport ?? {};
        return {
          x: Math.round(Number(vp.clientWidth ?? 800) / 2),
          y: Math.round(Number(vp.clientHeight ?? 600) / 2),
        };
      },
      url: () => target.getURL(),
      isLoading: loading,
      networkActivity() {
        const q = deps.tabs.recorderOf(sessionId)?.query(tabId, 'network', {}, 'human');
        let open = 0;
        for (const r of (q?.records ?? []) as Array<{
          kind: string;
          state?: string;
          resourceType?: string;
        }>) {
          if (r.kind !== 'network' || r.state !== 'pending') continue;
          const type = String(r.resourceType ?? '');
          if (type === 'EventSource' || type === 'WebSocket') continue;
          open++;
        }
        return { open, lastId: q?.lastId ?? 0 };
      },
    };

    const answerDialog = async (accept: boolean, promptText?: string) => {
      assertSite();
      await raw('Page.handleJavaScriptDialog', {
        accept,
        ...(promptText !== undefined ? { promptText } : {}),
      });
      s.dialog = null;
    };
    const pageAfter = () => {
      const url = target.getURL();
      return {
        url,
        title: deps.tabs.tabOf(sessionId, tabId)?.title ?? '',
        navigated: s.navigations !== mark || url !== startUrl,
        loading: loading(),
      };
    };
    const data = (
      summary: string,
      extra: Partial<DevtoolsControlData> = {},
    ): DevtoolsControlData => ({
      op: a.op,
      summary,
      page: pageAfter(),
      ...(handled.length ? { dialogsHandled: handled } : {}),
      dialog: s.dialog,
      ...extra,
    });

    assertSite();
    if (a.op === 'dialog') {
      if (!s.dialog) throw new ControlError('no_match', 'No dialog is open on this tab.');
      const open = s.dialog;
      if (!mayAnswer(open)) {
        throw new ControlError(
          'refused',
          `The open ${open.type} dialog comes from ${webOriginOf(open.url) ?? 'a page with no site'}, not the site this op was checked for, so the agent did not answer it. Ask the human to answer it in their tab.`,
        );
      }
      await answerDialog(a.accept, a.accept && open.type === 'prompt' ? a.promptText : undefined);
      handled.push({ ...open, accepted: a.accept });
      await page.settle();
      return withHandoff(data(`${a.accept ? 'Accepted' : 'Dismissed'} the ${open.type} dialog.`));
    }
    // An open dialog blocks the page: answer it first when the op says how.
    if (s.dialog) {
      const answer = mayAnswer(s.dialog) ? dialogAnswer(s.dialog, policy) : null;
      if (answer === null) {
        throw new ControlError(
          'busy',
          `A ${s.dialog.type} dialog is open on this tab, and the page waits for it. Answer it with {"op":"dialog","accept":true} or false (and "promptText" for a prompt), or pass "dialog":"accept" or "dismiss" with this op.`,
        );
      }
      const open = s.dialog;
      handled.push({ ...open, accepted: answer });
      await answerDialog(answer, answer ? dialogTextOf(a) : undefined);
    }

    // A dialog the op opens either gets its answer now or stops the op, so input never hangs on it.
    let stop: ((d: DevtoolsDialogInfo) => void) | null = null;
    const stopped = new Promise<DevtoolsControlData>((resolve) => {
      stop = (d) =>
        resolve(
          data(
            `The page opened a ${d.type} dialog and waits for an answer, so the op stopped there.`,
            {
              details: [
                `Answer it with {"op":"dialog","accept":true} or {"op":"dialog","accept":false}${d.type === 'prompt' ? ' (add "promptText" for the answer)' : ''}.`,
              ],
              dialog: d,
            },
          ),
        );
    });
    const onDialog = (d: DevtoolsDialogInfo) => {
      const answer = mayAnswer(d) ? dialogAnswer(d, policy) : null;
      if (answer === null) {
        stop?.(d);
        return;
      }
      handled.push({ ...d, accepted: answer });
      void answerDialog(answer, answer ? dialogTextOf(a) : undefined).catch(() => {});
    };
    s.dialogListeners.add(onDialog);
    const running = body();
    running.catch(() => {});
    let expiry: unknown = null;
    const expired = new Promise<never>((_, reject) => {
      expiry = setTimer(() => reject(outOfTime()), remaining());
    });
    expired.catch(() => {});
    try {
      const out = await Promise.race([running, stopped, expired]);
      return await withHandoff(out);
    } finally {
      clearTimer(expiry);
      retired = true;
      s.dialogListeners.delete(onDialog);
    }

    async function body(): Promise<DevtoolsControlData> {
      if (isPageInputOp(a.op)) {
        return runPageInputOp(page, a as Extract<DriveAction, { op: typeof a.op }>, data);
      }
      switch (a.op) {
        case 'navigate': {
          if (!/^https?:\/\//i.test(a.url)) {
            throw new ControlError('refused', 'The chrome tool loads only http and https pages.');
          }
          const r = await raw('Page.navigate', { url: a.url });
          if (r?.errorText)
            throw new ControlError('failed', `Chrome could not load the page: ${r.errorText}.`);
          const loaded = await waitLoaded(a.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
          return data(`Loaded ${a.url}${loaded ? '' : ' (still loading)'}.`);
        }
        case 'back':
        case 'forward': {
          const h = await raw('Page.getNavigationHistory');
          const entries = Array.isArray(h?.entries) ? h.entries : [];
          const at = Number(h?.currentIndex ?? -1);
          const next = entries[a.op === 'back' ? at - 1 : at + 1];
          if (!next) {
            throw new ControlError('no_match', `There is no page to go ${a.op} to in this tab.`);
          }
          const dest = String(next.url ?? '');
          if (a.peek) {
            // Where it would go, for the Hub to authorize; nothing is loaded.
            return {
              op: a.op,
              summary: `Going ${a.op} would load ${dest}.`,
              page: {
                url: dest,
                title: String(next.title ?? ''),
                navigated: false,
                loading: false,
              },
            };
          }
          if (a.expectUrl !== undefined && dest !== a.expectUrl) {
            throw new ControlError(
              'tab_changed',
              `The tab's history changed since its ${a.op} destination was checked. Run the op again.`,
            );
          }
          if (!/^https?:\/\//i.test(dest)) {
            throw new ControlError('refused', 'The chrome tool loads only http and https pages.');
          }
          await raw('Page.navigateToHistoryEntry', { entryId: next.id });
          await waitLoaded(a.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
          return data(`Went ${a.op}.`);
        }
        case 'reload': {
          await raw('Page.reload', {});
          await waitLoaded(a.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
          return data('Reloaded the page.');
        }
        default:
          throw new ControlError('unknown_request', `The extension does not run ${a.op}.`);
      }
    }

    /** Tell the agent when the page now waits for the person to sign in or pass a check. */
    async function withHandoff(out: DevtoolsControlData): Promise<DevtoolsControlData> {
      if (out.dialog || ((a.op === 'back' || a.op === 'forward') && a.peek)) return out;
      // Read wherever the tab is now, even on another site than the one checked:
      // only the kind of page comes back, and the Hub judges the page itself.
      const gate = await (async () => {
        const tree = await raw('Page.getFrameTree');
        const world = await raw('Page.createIsolatedWorld', {
          frameId: tree?.frameTree?.frame?.id,
          worldName: WORLD,
        });
        const res = await raw('Runtime.callFunctionOn', {
          functionDeclaration: SIGN_IN_GATE,
          executionContextId: world?.executionContextId,
          returnByValue: true,
          awaitPromise: true,
        });
        return res?.result?.value as { kind?: unknown } | undefined;
      })().catch(() => null);
      const kind = gate?.kind === 'sign_in' || gate?.kind === 'captcha' ? gate.kind : null;
      if (!kind) return out;
      return {
        ...out,
        handoff: kind,
        details: [
          ...(out.details ?? []),
          kind === 'captcha' ? CAPTCHA_HANDOFF_TEXT : SIGN_IN_HANDOFF_TEXT,
        ],
      };
    }
  }

  return { run, watch, noteHumanInput };
}

function dialogTextOf(a: DriveAction): string | undefined {
  return 'dialogText' in a && typeof a.dialogText === 'string' ? a.dialogText : undefined;
}

export type ChromeControl = ReturnType<typeof createChromeControl>;
