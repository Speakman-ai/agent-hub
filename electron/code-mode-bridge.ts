/**
 * How a Hub page asks the desktop app to open Code mode for a session.
 *
 * The page passes ids only. Main checks the page is a configured remote Hub
 * asking about its own session, or the app's local UI asking about a session
 * of the bundled server, then asks the bundled local server which folder the
 * session works in. That path stays on this machine: it goes from
 * the server to main over the fork IPC channel and never back to the page or
 * the Hub.
 */
import { randomUUID } from 'crypto';
import { isAllowedBridgeOrigin } from './local-session-bridge.js';
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { urlOrigin } from './remote-auth-scope.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER,
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
  DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
} from '../shared/utils/desktopRunnerProtocol.js';
import { PANEL_TABS, type PanelTab } from '../shared/utils/editorNavigation.js';

/** Page to main: open (or focus) the Code mode window for a session. */
export const CODE_MODE_OPEN_CHANNEL = 'code-mode:open';
/** Page to main: focus the most recent Code mode window, if any. */
export const CODE_MODE_FOCUS_LAST_CHANNEL = 'code-mode:focus-last';
/**
 * Preload to main (sync): is this page the app's own local UI? It then gets
 * Code mode for sessions of the bundled server.
 */
export const CODE_MODE_LOCAL_UI_CHANNEL = 'code-mode:local-ui';
/** Preload to main (sync): can the code editor run on this platform at all? */
export const CODE_MODE_SUPPORTED_CHANNEL = 'code-mode:supported';
/** Main to page: View > Code mode was picked; open the current session. */
export const CODE_MODE_MENU_CHANNEL = 'menu:code-mode';

export interface CodeModeOpenRequest {
  hubUrl: string;
  projectId: string;
  sessionId: string;
  /** Show the Hub panel on this tab and focus it. */
  tab?: PanelTab;
  /**
   * Resolve only once the editor is up. A start failure then closes the
   * window and comes back as the error, so the page can fall back to its
   * chat view. A session created a moment ago may not have its worktree
   * yet, so the folder lookup is retried for a few seconds.
   */
  waitForEditor?: boolean;
}

export type CodeModeOpenResult = { ok: true } | { ok: false; error: string };

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseCodeModeOpenRequest(
  raw: unknown,
): { ok: true; value: CodeModeOpenRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Missing request.' };
  const r = raw as Record<string, unknown>;
  const hubUrl = normalizeRemoteBase(r.hubUrl);
  if (!hubUrl) return { ok: false, error: 'hubUrl must be an http(s) Hub URL.' };
  const projectId = typeof r.projectId === 'string' ? r.projectId.trim() : '';
  if (!ID_RE.test(projectId)) return { ok: false, error: 'projectId is not a valid project id.' };
  const sessionId = typeof r.sessionId === 'string' ? r.sessionId.trim() : '';
  if (!ID_RE.test(sessionId)) return { ok: false, error: 'sessionId is not a valid session id.' };
  let tab: PanelTab | undefined;
  if (r.tab !== undefined) {
    if (!PANEL_TABS.includes(r.tab as PanelTab)) {
      return { ok: false, error: `tab must be one of ${PANEL_TABS.join(', ')}.` };
    }
    tab = r.tab as PanelTab;
  }
  if (r.waitForEditor !== undefined && typeof r.waitForEditor !== 'boolean') {
    return { ok: false, error: 'waitForEditor must be true or false.' };
  }
  return {
    ok: true,
    value: {
      hubUrl,
      projectId,
      sessionId,
      ...(tab ? { tab } : {}),
      ...(r.waitForEditor ? { waitForEditor: true } : {}),
    },
  };
}

/**
 * Whether a sender is the desktop app's local UI. A Code mode panel never
 * counts, whatever page it shows: its bridge is the panel API.
 */
export function isCodeModeLocalUiSender(params: {
  senderOrigin: string | null | undefined;
  isPanel: boolean;
  localOrigins: string[];
}): boolean {
  if (params.isPanel) return false;
  return isLocalUiOrigin(urlOrigin(params.senderOrigin ?? null), params.localOrigins);
}

/** Where the session lives: a configured remote Hub, or this app's bundled local server. */
export type CodeModeHub = 'remote' | 'local';

export type AuthorizedCodeModeOpen = CodeModeOpenRequest & { hub: CodeModeHub };

function isLocalUiOrigin(origin: string | null, localOrigins: string[]): boolean {
  return !!origin && localOrigins.some((o) => urlOrigin(o) === origin);
}

/**
 * Two separate gates, decided by the sender alone. The desktop app's local UI
 * may open sessions of its own local server (`hubUrl` is that page's origin).
 * Any other page must be a configured remote Hub naming one of its own
 * sessions, the same gate as starting a local session; the local server then
 * refuses sessions this machine does not run. Neither caller can borrow the
 * other's path: the request's `hubUrl` must always be the sender's origin.
 */
export function authorizeCodeModeOpen(
  senderOrigin: string | null | undefined,
  raw: unknown,
  opts: { remoteBases: Array<string | null | undefined>; localOrigins: string[] },
): { ok: true; value: AuthorizedCodeModeOpen } | { ok: false; error: string } {
  const origin = urlOrigin(senderOrigin ?? null);
  const local = isLocalUiOrigin(origin, opts.localOrigins);
  if (!local && !isAllowedBridgeOrigin(senderOrigin, opts)) {
    return { ok: false, error: 'Only a configured remote Hub can open Code mode.' };
  }
  const parsed = parseCodeModeOpenRequest(raw);
  if (!parsed.ok) return parsed;
  if (urlOrigin(parsed.value.hubUrl) !== origin) {
    return {
      ok: false,
      error: local
        ? 'The local app can only open Code mode for its own sessions.'
        : 'A Hub can only open Code mode for its own sessions.',
    };
  }
  return { ok: true, value: { ...parsed.value, hub: local ? 'local' : 'remote' } };
}

export type CodeModeFolderResult = { ok: true; folder: string } | { ok: false; error: string };

/** A desktop-run session of a remote Hub, or (`local`) a session of the bundled server. */
export type CodeModeFolderQuery =
  | { hubUrl: string; hubId: string | null; sessionId: string; remoteProjectId: string }
  /** `projectId` is the local project the page showed the session under: a linked one names its Hub. */
  | { local: true; sessionId: string; projectId?: string };

/**
 * Asks the local server for a session's folder over the fork IPC channel.
 * `handleServerMessage` takes the server's replies; it returns false for
 * messages that are not one.
 */
export function createCodeModeFolderClient(deps: {
  /** Returns false when the server is not running. */
  send(msg: Record<string, unknown>): boolean;
  timeoutMs?: number;
  newId?: () => string;
}) {
  const timeoutMs = deps.timeoutMs ?? 120_000;
  const newId = deps.newId ?? randomUUID;
  const pending = new Map<
    string,
    { resolve: (r: CodeModeFolderResult) => void; timer: ReturnType<typeof setTimeout> }
  >();

  function request(query: CodeModeFolderQuery): Promise<CodeModeFolderResult> {
    const id = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'The local server did not answer in time.' });
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      let sent = false;
      try {
        sent = deps.send(
          'local' in query
            ? {
                type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
                id,
                sessionId: query.sessionId,
                ...(query.projectId ? { projectId: query.projectId } : {}),
              }
            : { type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER, id, ...query },
        );
      } catch {
        sent = false;
      }
      if (!sent) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'The local server is not running. Restart the app.' });
      }
    });
  }

  function handleServerMessage(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const msg = raw as Record<string, unknown>;
    if (msg.type !== DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT) return false;
    const id = typeof msg.id === 'string' ? msg.id : '';
    const entry = pending.get(id);
    if (!entry) return true;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.ok === true && typeof msg.folder === 'string' && msg.folder) {
      entry.resolve({ ok: true, folder: msg.folder });
    } else {
      entry.resolve({
        ok: false,
        error:
          typeof msg.error === 'string' && msg.error ? msg.error : 'No folder for this session.',
      });
    }
    return true;
  }

  return { request, handleServerMessage };
}

/**
 * View > Code mode. Only a page that passes the bridge gate listens for the
 * menu request (the preload leaves it out elsewhere), so any other page, or
 * no main window, falls back to the last Code mode window.
 */
export function routeCodeModeMenu(deps: {
  /** URL of the main window's page, or null when there is no main window. */
  mainPageUrl: string | null;
  isBridgePage(origin: string | null): boolean;
  sendToMainPage(): void;
  focusLast(): boolean;
}): 'page' | 'focus-last' {
  const origin = deps.mainPageUrl ? urlOrigin(deps.mainPageUrl) : null;
  if (origin && deps.isBridgePage(origin)) {
    deps.sendToMainPage();
    return 'page';
  }
  deps.focusLast();
  return 'focus-last';
}
