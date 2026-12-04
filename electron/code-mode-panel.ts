/**
 * The Agent Hub panel in a Code mode window: the session's Hub on its compact
 * panel route, in a WebContentsView beside the editor. The Hub is either a
 * remote Hub (desktop-run sessions) or the app's bundled local server (local
 * sessions, which run single-tenant and need no credential).
 *
 * The view shares the main window's session (cookies, localStorage and the
 * remote auth header injector), so the sign-in the user already has on a
 * remote Hub carries over and no key is handed to the page. The injector adds
 * credentials only to the connection's own remote origin, so a local panel's
 * requests never carry a remote key. The panel gets the main window's
 * preload, but main answers the bridge questions for a panel only when the
 * panel is on its own session's Hub origin. Nothing here imports Electron, so
 * the rules run under plain Node in tests.
 */
import {
  buildPanelPath,
  DEFAULT_PANEL_TAB,
  type PanelLogTarget,
  type PanelTab,
} from '../shared/utils/panelRoute.js';
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { urlOrigin, type RemoteConnection } from './remote-auth-scope.js';
import type { CodeModeHub } from './code-mode-bridge.js';

export type { PanelTab };

/** Panel page to main (sync): whether this page gets `electronAPI.codeMode`. */
export const CODE_MODE_PANEL_ALLOWED_CHANNEL = 'code-mode:panel-allowed';
/** Panel page to main: open a worktree file in the editor. */
export const CODE_MODE_OPEN_FILE_CHANNEL = 'code-mode:open-file';
/** Main to panel page: insert an editor selection into the composer. */
export const CODE_MODE_INSERT_CHANNEL = 'code-mode:insert-into-composer';
/** Panel page to main: search worktree files and symbols through the editor. */
export const CODE_MODE_SEARCH_REFS_CHANNEL = 'code-mode:search-refs';
/** Panel page to main: the editor's active file and selection, read now. */
export const CODE_MODE_ACTIVE_REF_CHANNEL = 'code-mode:active-ref';

/** The panel URL for a session: the Hub base (with any path prefix) plus the panel path. */
export function buildCodeModePanelUrl(
  hubUrl: string,
  route: {
    projectId: string;
    sessionId: string;
    tab?: PanelTab;
    /** Board tab: open this card. */
    cardId?: string | null;
    /** Epic tab: show this epic. */
    epicId?: string | null;
    /** Chat tab: open this Finalize step log over the chat. */
    log?: PanelLogTarget | null;
  },
): string | null {
  const base = normalizeRemoteBase(hubUrl);
  if (!base) return null;
  return `${base}${buildPanelPath({
    projectId: route.projectId,
    sessionId: route.sessionId,
    tab: route.tab ?? DEFAULT_PANEL_TAB,
    cardId: route.cardId ?? null,
    epicId: route.epicId ?? null,
    log: route.log ?? null,
  })}`;
}

/**
 * Whether the panel's current URL already shows `tab` for the session. The
 * page switches tabs in place (history updates), so this reads the live URL
 * rather than the last tab main loaded.
 */
export function panelShowsTab(
  currentUrl: string,
  hubUrl: string,
  route: { projectId: string; sessionId: string; tab: PanelTab },
): boolean {
  const target = buildCodeModePanelUrl(hubUrl, route);
  if (!target || !currentUrl) return false;
  try {
    const a = new URL(currentUrl);
    const b = new URL(target);
    return a.origin === b.origin && a.pathname.replace(/\/+$/, '') === b.pathname;
  } catch {
    return false;
  }
}

/** The panel stays on its Hub; anything else opens in the system browser. */
export function isPanelUrlOnHub(url: string, hubUrl: string): boolean {
  const hub = urlOrigin(hubUrl);
  return !!hub && urlOrigin(url) === hub;
}

/**
 * Tracks which webContents are Code mode panels and the Hub each belongs to,
 * so main's IPC handlers can tell a panel sender from the main window.
 */
export function createCodeModePanelRegistry() {
  const panels = new Map<number, { hubUrl: string; sessionId: string | null; hub: CodeModeHub }>();
  const get = (id: number | null | undefined) =>
    typeof id === 'number' ? (panels.get(id) ?? null) : null;
  return {
    register(
      webContentsId: number,
      hubUrl: string,
      sessionId: string | null = null,
      hub: CodeModeHub = 'remote',
    ) {
      panels.set(webContentsId, { hubUrl, sessionId, hub });
    },
    unregister(webContentsId: number) {
      panels.delete(webContentsId);
    },
    /** The panel's Hub URL, or null when the sender is not a Code mode panel. */
    hubFor(webContentsId: number | null | undefined): string | null {
      return get(webContentsId)?.hubUrl ?? null;
    },
    /** The session whose window holds this panel, or null when it is not a panel. */
    sessionFor(webContentsId: number | null | undefined): string | null {
      return get(webContentsId)?.sessionId ?? null;
    },
    /** Whether the panel shows a remote Hub or the bundled local server; null when not a panel. */
    kindFor(webContentsId: number | null | undefined): CodeModeHub | null {
      return get(webContentsId)?.hub ?? null;
    },
  };
}

export type CodeModePanelRegistry = ReturnType<typeof createCodeModePanelRegistry>;

/**
 * Whether a sender may use the local session bridge (and learn the machine
 * id). A remote Code mode panel passes only on its own session's Hub origin,
 * and that Hub must still pass the normal gate; a local panel never does
 * (desktop-run is a remote Hub concept). Every other sender gets the normal
 * gate unchanged.
 */
export function panelAwareBridgeAllowed(params: {
  senderOrigin: string | null | undefined;
  panelHubUrl: string | null;
  panelKind?: CodeModeHub | null;
  isAllowedBridgeOrigin: (origin: string | null | undefined) => boolean;
}): boolean {
  if (params.panelKind === 'local') return false;
  if (params.panelHubUrl !== null) {
    const hub = urlOrigin(params.panelHubUrl);
    if (!hub || urlOrigin(params.senderOrigin ?? null) !== hub) return false;
  }
  return params.isAllowedBridgeOrigin(params.senderOrigin);
}

/**
 * Whether a sender gets the Code mode panel API (open a file in the editor,
 * selections into the composer). Only a registered Code mode panel on its own
 * session's Hub origin: a remote panel must also pass the same gate as the
 * machine id, a local panel must be on one of the local server's origins. The
 * main window and any other page never get it.
 */
export function codeModePanelApiAllowed(params: {
  senderOrigin: string | null | undefined;
  panelHubUrl: string | null;
  panelSessionId: string | null;
  panelKind?: CodeModeHub | null;
  isAllowedBridgeOrigin: (origin: string | null | undefined) => boolean;
  isLocalOrigin?: (origin: string | null | undefined) => boolean;
}): boolean {
  if (params.panelHubUrl === null || !params.panelSessionId) return false;
  if (params.panelKind === 'local') {
    const hub = urlOrigin(params.panelHubUrl);
    const sender = urlOrigin(params.senderOrigin ?? null);
    return !!hub && sender === hub && !!params.isLocalOrigin?.(sender);
  }
  return panelAwareBridgeAllowed({ ...params, panelKind: 'remote' });
}

/** What a local panel's page sees: same-origin API calls, no remote URL or key. */
const LOCAL_PANEL_CONNECTION: RemoteConnection = { mode: 'local', remoteUrl: '', apiKey: '' };

/**
 * The connection config a panel's page sees. It talks to its own Hub even
 * when the app's connection has since moved to another one; the API key is
 * passed through only when the connection is for that same Hub. A local panel
 * always gets local mode, so it calls its own origin and never a remote Hub.
 */
export function panelConnectionConfig(
  connection: RemoteConnection,
  hubUrl: string,
  kind: CodeModeHub = 'remote',
): RemoteConnection {
  if (kind === 'local') return { ...LOCAL_PANEL_CONNECTION };
  const hub = urlOrigin(hubUrl);
  if (connection.mode === 'remote' && hub && urlOrigin(connection.remoteUrl) === hub) {
    return connection;
  }
  return { mode: 'remote', remoteUrl: normalizeRemoteBase(hubUrl) ?? hubUrl, apiKey: '' };
}

/**
 * Whether a panel may write the app's connection-wide sign-in (the JWT slot
 * the header injector reads). Only a remote panel, and only when the
 * connection points at its Hub; a panel on another Hub, or a local panel,
 * must not sign the main window out or replace its remote sign-in.
 */
export function panelMayWriteAuth(
  connection: RemoteConnection,
  hubUrl: string,
  kind: CodeModeHub = 'remote',
): boolean {
  if (kind === 'local') return false;
  const hub = urlOrigin(hubUrl);
  return connection.mode === 'remote' && !!hub && urlOrigin(connection.remoteUrl) === hub;
}

/** Load failures that are not the Hub being unreachable (a newer navigation took over). */
const IGNORED_LOAD_ERRORS = new Set([-3 /* ERR_ABORTED */]);

/** What the panel slot shows after a main-frame load event. */
export type PanelLoadState =
  | { state: 'loading' }
  | { state: 'ready' }
  | { state: 'offline'; host: string; message: string };

export function panelHost(hubUrl: string): string {
  try {
    return new URL(hubUrl).host;
  } catch {
    return hubUrl;
  }
}

/** A main-frame `did-fail-load`: offline unless the load was only superseded. */
export function panelStateForLoadFailure(
  hubUrl: string,
  failure: { errorCode: number; errorDescription: string; isMainFrame: boolean },
): PanelLoadState | null {
  if (!failure.isMainFrame || IGNORED_LOAD_ERRORS.has(failure.errorCode)) return null;
  return {
    state: 'offline',
    host: panelHost(hubUrl),
    message: failure.errorDescription || `Load failed (${failure.errorCode}).`,
  };
}

/** A main-frame navigation finished with an HTTP status; a 5xx means the Hub is down. */
export function panelStateForResponse(hubUrl: string, httpStatus: number): PanelLoadState | null {
  if (httpStatus < 500) return null;
  return {
    state: 'offline',
    host: panelHost(hubUrl),
    message: `The Hub answered ${httpStatus}.`,
  };
}
