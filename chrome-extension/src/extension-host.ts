/**
 * What the service worker does with frames from the Hub and requests from
 * the popup, without touching `chrome.*` directly (background.ts wires it).
 *
 * - `op`: run the devtools read with the shared inspector, or a drive op
 *   with the control (control.ts), on the tabs of that session only
 *   (`SessionTabs.resolve`). A session with no tabs here answers `no_tab`;
 *   nothing outside a session's group is ever read or driven.
 * - `session-closed`: close the session's tab group.
 * - `sessions`: the answer to a popup's request for sessions to attach to.
 */
import {
  createDebugBrowserInspector,
  type DebugBrowserInspector,
} from '../../shared/utils/devtoolsInspector.js';
import type {
  ChromeExtensionSessionInfo,
  ChromeExtensionToHubFrame,
  ChromeOpFrame,
  HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';
import type { SessionTabs } from './session-tabs.js';
import { CHROME_DRIVE_OPS, type ChromeControl } from './control.js';
import type { ListSessionsReply } from './messages.js';

export const NO_SESSION_TABS_ERROR =
  'This session has no tabs in the human\'s Chrome. Open one with {"tool":"chrome","op":"new_tab","url":"…"}, or ask them to share a tab with this session from the Agent Hub extension\'s toolbar button.';

export const LIST_SESSIONS_TIMEOUT_MS = 10_000;

export interface ExtensionHostDeps {
  tabs: SessionTabs;
  send(frame: ChromeExtensionToHubFrame): boolean;
  inspector?: Pick<DebugBrowserInspector, 'run'>;
  /** Runs the drive ops; without it they answer that this extension cannot drive tabs. */
  control?: Pick<ChromeControl, 'run'>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  log?: (m: string) => void;
}

export function createExtensionHost(deps: ExtensionHostDeps) {
  const inspector =
    deps.inspector ??
    createDebugBrowserInspector({ resolve: (sessionId) => deps.tabs.resolve(sessionId) });
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const waiting = new Map<string, { resolve: (r: ListSessionsReply) => void; timer: unknown }>();
  let seq = 0;

  async function runOp(frame: ChromeOpFrame): Promise<DevtoolsResult> {
    const { sessionId, action } = frame.request;
    const op = String((action as { op?: unknown }).op ?? '');
    if (op === 'new_tab') return openTab(frame);
    if (!deps.tabs.resolve(sessionId)) {
      return { ok: false, op, code: 'no_tab', error: NO_SESSION_TABS_ERROR };
    }
    if (CHROME_DRIVE_OPS.has(op)) {
      if (!deps.control) {
        return {
          ok: false,
          op,
          code: 'unknown_request',
          error: 'This extension cannot drive tabs.',
        };
      }
      return deps.control.run(frame.request);
    }
    try {
      return await inspector.run({ ...frame.request, hubUrl: null });
    } catch (err) {
      return {
        ok: false,
        op,
        code: 'failed',
        error: (err as Error)?.message || 'The read failed.',
      };
    }
  }

  /** Open the page in a new background tab in the session's group. The Hub judged the site. */
  async function openTab(frame: ChromeOpFrame): Promise<DevtoolsResult> {
    const { sessionId, sessionName } = frame.request;
    const url = String((frame.request.action as { url?: unknown }).url ?? '');
    if (!/^https?:\/\//i.test(url)) {
      return {
        ok: false,
        op: 'new_tab',
        code: 'bad_request',
        error: 'new_tab needs an http(s) url.',
      };
    }
    try {
      const label =
        sessionName || deps.tabs.labelOf(sessionId) || `session ${sessionId.slice(0, 8)}`;
      const tabId = await deps.tabs.openTab(sessionId, url, label);
      const tab = {
        id: tabId,
        url,
        title: '',
        active: true,
        loading: true,
        capture: null,
      };
      return { ok: true, tab, data: { op: 'tabs', tabs: [tab] } };
    } catch (err) {
      return {
        ok: false,
        op: 'new_tab',
        code: 'failed',
        error: (err as Error)?.message || 'Chrome did not open the tab.',
      };
    }
  }

  function onFrame(frame: HubToChromeExtensionFrame): void {
    switch (frame.type) {
      case 'op':
        void runOp(frame).then((result) => {
          if (!deps.send({ type: 'op-result', id: frame.id, result })) {
            deps.log?.(`[chrome] result for ${frame.id} not sent: the socket closed`);
          }
        });
        return;
      case 'session-closed':
        void deps.tabs.closeSession(frame.sessionId);
        return;
      case 'sessions': {
        const w = waiting.get(frame.requestId);
        if (!w) return;
        waiting.delete(frame.requestId);
        clearTimer(w.timer);
        w.resolve({ ok: true, sessions: frame.sessions });
        return;
      }
      default:
        return;
    }
  }

  function listSessions(): Promise<ListSessionsReply> {
    const requestId = `list-${++seq}`;
    return new Promise((resolve) => {
      if (!deps.send({ type: 'list-sessions', requestId })) {
        resolve({ ok: false, error: 'Not connected to the Hub.' });
        return;
      }
      const timer = setTimer(() => {
        waiting.delete(requestId);
        resolve({ ok: false, error: 'The Hub did not answer in time.' });
      }, LIST_SESSIONS_TIMEOUT_MS);
      waiting.set(requestId, { resolve, timer });
    });
  }

  return { onFrame, listSessions, runOp };
}

export type SessionChoice = ChromeExtensionSessionInfo;
