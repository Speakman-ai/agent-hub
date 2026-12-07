/**
 * One Chrome tab, seen through `chrome.debugger`, in the shape the shared
 * recorder takes (shared/utils/devtoolsRecorder.ts `CaptureWebContents`, an
 * Electron WebContents with its `debugger`). The Hub's Playwright adapter
 * (server/browser-devtools.ts) does the same for its own Chromium.
 *
 * - `attach()` is synchronous for the recorder; the real attach runs in the
 *   background and commands wait for it. A failed attach reports a detach,
 *   which the recorder handles with its usual backoff.
 * - Navigation events come from `Page.frameNavigated` and
 *   `Page.navigatedWithinDocument` of the main frame, so the Page domain
 *   stays on and the inspector's own Page enable and disable are answered
 *   here instead of switching it off.
 * - Child targets (out-of-process iframes, workers) are not recorded:
 *   commands for child sessions are refused and `Target.setAutoAttach` is not
 *   sent, as on the Hub's browser.
 * - DOMStorage and IndexedDB, which `chrome.debugger` does not expose, are
 *   answered through Runtime in an isolated world (storage-shim.ts).
 * - The person pressing Cancel on Chrome's "is debugging this browser" bar
 *   detaches with `canceled_by_user`; the owner is told so it can take the
 *   tab out of the session instead of reattaching against their wish.
 */
import type { CaptureWebContents } from '../../shared/utils/devtoolsRecorder.js';
import { isShimmedStorageCommand, runShimmedStorageCommand } from './storage-shim.js';

export interface DebuggeeLike {
  tabId?: number;
  sessionId?: string;
}

export interface ChromeEventLike<T extends (...args: any[]) => void> {
  addListener(fn: T): void;
  removeListener(fn: T): void;
}

/** The subset of `chrome.debugger` used here. */
export interface ChromeDebuggerApi {
  attach(target: DebuggeeLike, requiredVersion: string): Promise<void>;
  detach(target: DebuggeeLike): Promise<void>;
  sendCommand(target: DebuggeeLike, method: string, params?: object): Promise<unknown>;
  onEvent: ChromeEventLike<(source: DebuggeeLike, method: string, params?: object) => void>;
  onDetach: ChromeEventLike<(source: DebuggeeLike, reason: string) => void>;
}

export interface DebuggerTarget extends CaptureWebContents {
  /** The tab closed: the recorder drops it. */
  destroy(): void;
  /** The tab's URL as the tabs API last reported it. */
  setUrl(url: string): void;
}

type Listener = (...args: any[]) => void;

export const PROTOCOL_VERSION = '1.3';

export function createDebuggerTarget(
  tabId: number,
  api: ChromeDebuggerApi,
  opts: {
    url?: string;
    /** The person cancelled debugging of this tab from Chrome's bar. */
    onCanceledByUser?: () => void;
    log?: (m: string) => void;
  } = {},
): DebuggerTarget {
  const log = opts.log ?? (() => {});
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  const addListener = (event: string, fn: Listener) => {
    const set = listeners.get(event) ?? new Set();
    set.add(fn);
    listeners.set(event, set);
  };
  let url = opts.url ?? '';
  let attached = false;
  let gone = false;
  let ready: Promise<void> = Promise.resolve();
  let mainFrameId: string | null = null;

  const onEvent = (source: DebuggeeLike, method: string, params?: object) => {
    if (source.tabId !== tabId || source.sessionId || !attached) return;
    const p = (params ?? {}) as {
      frame?: { id?: string; parentId?: string; url?: string };
      frameId?: string;
      url?: string;
    };
    const mainNav = method === 'Page.frameNavigated' && p.frame && !p.frame.parentId;
    if (mainNav) {
      mainFrameId = p.frame?.id ?? mainFrameId;
      url = p.frame?.url ?? url;
    }
    emit('message', null, method, params, undefined);
    if (mainNav) {
      emit('did-navigate', null, url, null);
    } else if (
      method === 'Page.navigatedWithinDocument' &&
      (mainFrameId === null || p.frameId === mainFrameId)
    ) {
      url = p.url ?? url;
      emit('did-navigate-in-page', null, url, true);
    }
  };
  const onDetach = (source: DebuggeeLike, reason: string) => {
    if (source.tabId !== tabId || !attached) return;
    attached = false;
    emit('detach', null, reason === 'target_closed' ? 'target closed' : reason);
    if (reason === 'canceled_by_user') opts.onCanceledByUser?.();
  };
  api.onEvent.addListener(onEvent);
  api.onDetach.addListener(onDetach);

  const unhook = () => {
    api.onEvent.removeListener(onEvent);
    api.onDetach.removeListener(onDetach);
  };

  const dbg = {
    attach() {
      if (gone) throw new Error('The tab is closed.');
      if (attached) return;
      attached = true;
      ready = api
        .attach({ tabId }, PROTOCOL_VERSION)
        .catch((err: unknown) => {
          // A debugger this extension attached before its worker restarted is still ours.
          if (!/already attached/i.test(String((err as Error)?.message ?? err))) throw err;
        })
        .then(() => api.sendCommand({ tabId }, 'Page.enable', {}))
        .then(() => undefined)
        .catch((err: unknown) => {
          log(`[chrome] attach to tab ${tabId} failed: ${String((err as Error)?.message ?? err)}`);
          if (!attached) return;
          attached = false;
          emit('detach', null, String((err as Error)?.message ?? 'attach failed'));
        });
    },
    detach() {
      if (!attached) return;
      attached = false;
      void ready
        .then(() => api.detach({ tabId }))
        .catch(() => {})
        .then(() => emit('detach', null, 'target closed'));
    },
    isAttached: () => attached,
    sendCommand(method: string, params?: object, sessionId?: string): Promise<any> {
      if (!attached) return Promise.reject(new Error('Not attached to the tab.'));
      if (sessionId) return Promise.reject(new Error('Child targets are not recorded in Chrome.'));
      if (
        method === 'Target.setAutoAttach' ||
        method === 'Page.enable' ||
        method === 'Page.disable'
      ) {
        return Promise.resolve({});
      }
      const send = (m: string, p?: object) => api.sendCommand({ tabId }, m, p ?? {});
      return ready.then(() => {
        if (!attached) throw new Error('Not attached to the tab.');
        // Domains chrome.debugger does not expose are answered through Runtime.
        if (isShimmedStorageCommand(method)) return runShimmedStorageCommand(method, params, send);
        return send(method, params);
      });
    },
    on(event: string, fn: Listener) {
      addListener(event, fn);
      return dbg;
    },
    removeListener(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return dbg;
    },
  };

  const target: DebuggerTarget = {
    debugger: dbg as unknown as CaptureWebContents['debugger'],
    getURL: () => url,
    isDestroyed: () => gone,
    on(event: string, fn: Listener) {
      addListener(event, fn);
      return target;
    },
    removeListener(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return target;
    },
    destroy() {
      if (gone) return;
      const wasAttached = attached;
      gone = true;
      attached = false;
      unhook();
      if (wasAttached) void ready.then(() => api.detach({ tabId })).catch(() => {});
      emit('destroyed');
    },
    setUrl(next: string) {
      url = next;
    },
  };
  return target;
}
