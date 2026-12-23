import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { currentHubUrl } from '../../utils/currentHubUrl';
import { useCodeModePanelBridge } from '../../hooks/useCodeModePanelBridge';
import type { CodeModePanelApi, FileRef } from '../../utils/fileRef';
import type { PanelLinkTarget } from '../../utils/navigation';
import type { PanelLogTarget } from '@shared/utils/editorNavigation';
import { codeViewRefSearchApi } from '../../utils/codeRefs';
import { getAuthHeaders, getServerBase } from '../../utils/connection';
import { createOpenImageInEditor, type OpenImageInEditor } from './codeViewImage';
import {
  clampChatWidth,
  codeViewApi,
  codeViewOffered,
  readCodeViewLayout,
  routeFocusPanelTab,
  routePanelLink,
  writeCodeViewLayout,
  type CodeViewApi,
  type CodeViewLayout,
  type CodeViewRoute,
  type CodeViewSessionRef,
  type CodeViewState,
  type ColumnState,
  type MainViewTarget,
} from './codeViewModel';

import {
  readSessionView,
  sessionViewKey,
  writeSessionView,
  readSessionPageOwner,
  writeSessionPageOwner,
  type SessionPageOwner,
} from './sessionViewStorage';
import {
  sessionCodeViewChoice,
  sessionViewTarget,
  sessionViewForTarget,
  isSessionPageView,
  type CodeViewKind,
  type SessionView,
} from './sessionViews';
export type { SessionView } from './sessionViews';

interface CodeViewSession {
  id?: string | null;
  project_id?: string | null;
  linked_epic_id?: string | null;
  runner_kind?: string | null;
  runner_machine_id?: string | null;
  worktree_path?: string | null;
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
}

export interface UseCodeViewParams {
  /** False where the session page has no header to switch from (the simple shell). */
  enabled: boolean;
  session: CodeViewSession | null;
  projectId: string | null;
  /** The session page (chat view of a session) is what the main window shows. */
  onSessionPage: boolean;
  /** Main route, so Board/Wiki reached through this session keep its title bar. */
  currentView?: string;
  wikiProjectId?: string | null;
  /** Insert text into the session composer; false when it is not mounted yet. */
  insertIntoComposer: (text: string) => boolean;
  sendToAgent: (text: string) => void;
  notify: (message: string) => void;
  /** Change the main window's view (the board, the wiki, another project's epic). */
  openView: (target: MainViewTarget) => void;
  /** Show a Finalize step log the editor asked for. */
  openLog: (log: PanelLogTarget) => void;
  /** Injectable for tests. */
  api?: CodeViewApi | null;
  hubUrl?: string;
}

/**
 * The session page's Code view: whether it is offered for the active session,
 * which of Chat, Code, Board or Wiki the person picked, the chat column's tab and saved
 * layout, and the editor's requests (composer inserts, tab focus, the chat
 * toggle) routed to the column.
 */
export function useCodeView(params: UseCodeViewParams) {
  const { enabled, session, projectId, onSessionPage } = params;
  const api = useMemo(() => (params.api !== undefined ? params.api : codeViewApi()), [params.api]);
  const latest = useRef(params);
  latest.current = params;

  const sessionId = session?.id ?? null;
  const offered = enabled && !!projectId && codeViewOffered(session, api);
  // The diff-first viewer serves every session the editor cannot host here.
  const codeChoice = sessionCodeViewChoice(session, offered);
  const codeKind: CodeViewKind | null =
    enabled && !!projectId && !!sessionId ? codeChoice.codeKind : null;
  const hubUrl = params.hubUrl ?? currentHubUrl();
  const key = sessionId && projectId ? sessionViewKey(hubUrl, projectId, sessionId) : null;
  const [viewBySession, setViewBySession] = useState<Record<string, SessionView>>({});
  const savedView: SessionView =
    enabled && key ? (viewBySession[key] ?? readSessionView(key)) : 'chat';
  const rememberView = useCallback(
    (id: string, project: string, next: SessionView) => {
      const targetKey = sessionViewKey(hubUrl, project, id);
      writeSessionView(targetKey, next);
      setViewBySession((prev) =>
        prev[targetKey] === next ? prev : { ...prev, [targetKey]: next },
      );
    },
    [hubUrl],
  );
  const [owners, setOwners] = useState<Record<string, SessionPageOwner | null>>({});
  const pageOwner = enabled
    ? Object.hasOwn(owners, hubUrl)
      ? owners[hubUrl]
      : readSessionPageOwner(hubUrl)
    : null;
  const setPageOwner = useCallback(
    (owner: SessionPageOwner | null) => {
      writeSessionPageOwner(hubUrl, owner);
      setOwners((prev) => ({ ...prev, [hubUrl]: owner }));
    },
    [hubUrl],
  );
  const ownedTarget = pageOwner && projectId ? sessionViewTarget(pageOwner.view, projectId) : null;
  const ownsPage =
    pageOwner?.key === key &&
    !!ownedTarget &&
    params.currentView === ownedTarget.view &&
    (ownedTarget.view !== 'wiki' || params.wikiProjectId === projectId);
  const sessionViewActive = enabled && !!sessionId && !!projectId && (onSessionPage || ownsPage);
  const view =
    (savedView === 'code' && !codeKind) || (onSessionPage && isSessionPageView(savedView))
      ? 'chat'
      : savedView;
  const onScreen = offered && onSessionPage && view === 'code';
  /** The diff-first Code view is what the session page shows now. */
  const changesOnScreen = codeKind === 'changes' && onSessionPage && view === 'code';

  const setView = useCallback(
    (next: SessionView) => {
      if (!sessionId || !projectId || (next === 'code' && !codeKind)) return;
      setPageOwner(isSessionPageView(next) ? { key: key!, view: next } : null);
      latest.current.openView(sessionViewTarget(next, projectId));
      rememberView(sessionId, projectId, next);
    },
    [sessionId, projectId, codeKind, key, rememberView, setPageOwner],
  );

  // Independently opened project routes do not acquire a session title bar.
  useEffect(() => {
    if (key && pageOwner && params.currentView !== undefined && !ownsPage) setPageOwner(null);
  }, [params.currentView, params.wikiProjectId, key, ownsPage, pageOwner, setPageOwner]);
  const previousSelection = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !key || !onSessionPage) {
      if (!onSessionPage) previousSelection.current = null;
      return;
    }
    if (previousSelection.current === key) return;
    previousSelection.current = key;
    if (isSessionPageView(savedView)) setView(savedView);
  }, [enabled, key, onSessionPage, savedView, setView]);

  const [layout, setLayoutState] = useState<CodeViewLayout>(() => readCodeViewLayout());
  const updateLayout = useCallback((patch: Partial<CodeViewLayout>) => {
    setLayoutState((prev) => {
      const next = { ...prev, ...patch };
      next.width = clampChatWidth(next.width);
      if (
        next.side === prev.side &&
        next.width === prev.width &&
        next.collapsed === prev.collapsed
      ) {
        return prev;
      }
      writeCodeViewLayout(next);
      return next;
    });
  }, []);

  const [column, setColumn] = useState<ColumnState>({ tab: 'chat' });
  useEffect(() => {
    setColumn({ tab: 'chat' });
  }, [sessionId]);
  const selectTab = useCallback((tab: ColumnState['tab']) => setColumn({ tab }), []);

  const ref: CodeViewSessionRef | null = useMemo(
    () =>
      offered && sessionId && projectId
        ? { hubUrl: params.hubUrl ?? currentHubUrl(), projectId, sessionId }
        : null,
    [offered, sessionId, projectId, params.hubUrl],
  );

  // Sessions whose editor is loaded in the host, as one key string so a status
  // change (download progress) that leaves the set alone does not re-render.
  const [loadedKeys, setLoadedKeys] = useState('');
  // The loaded sessions whose editor is up, for opens that need its Browser tab to show.
  const [readyKeys, setReadyKeys] = useState('');
  const searchable =
    !!api && typeof api.searchRefs === 'function' && typeof api.activeEditorRef === 'function';
  useEffect(() => {
    if (
      !api ||
      !(
        searchable ||
        typeof api.openUrl === 'function' ||
        typeof api.showBrowser === 'function' ||
        typeof api.showAgentBrowser === 'function' ||
        typeof api.showChanges === 'function'
      )
    )
      return undefined;
    let live = true;
    const take = (state: CodeViewState | null) => {
      if (live && state) {
        setLoadedKeys(loadedSessionKeys(state));
        setReadyKeys(readySessionKeys(state));
      }
    };
    let receivedEvent = false;
    const off = api.onState((state) => {
      receivedEvent = true;
      take(state);
    });
    api
      .getState()
      .then((state) => {
        if (!receivedEvent) take(state);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      off();
    };
  }, [api, searchable]);
  const editorLoaded = !!ref && loadedKeys.split('\n').includes(sessionKey(ref));
  const editorReady = !!ref && readyKeys.split('\n').includes(sessionKey(ref));
  // The composer's `@` picker searches this session's editor whenever it is
  // loaded in the host, in the Chat view as well as the Code view.
  const refSearchApi = useMemo(
    () => (editorLoaded ? codeViewRefSearchApi(api, ref) : null),
    [editorLoaded, api, ref],
  );

  const applyRoute = useCallback(
    (route: CodeViewRoute) => {
      if (route.kind === 'view') {
        const next = projectId ? sessionViewForTarget(route.target, projectId) : null;
        if (next && sessionId) {
          rememberView(sessionId, projectId!, next);
          if (isSessionPageView(next)) setPageOwner({ key: key!, view: next });
        }
        latest.current.openView(route.target);
        return;
      }
      setColumn(route.column);
      updateLayout({ collapsed: false });
      const log = route.log as { log?: PanelLogTarget } | undefined;
      if (log?.log) latest.current.openLog(log.log);
    },
    [updateLayout, projectId, sessionId, key, rememberView, setPageOwner],
  );

  const openLink = useCallback(
    (target: PanelLinkTarget) => {
      if (projectId) applyRoute(routePanelLink(target, projectId));
    },
    [applyRoute, projectId],
  );

  // Editor requests about this session: show a tab, or show / hide the chat.
  useEffect(() => {
    if (!api || !ref) return undefined;
    const mine = (e: { sessionId?: string; hubUrl?: string }) =>
      e.sessionId === ref.sessionId && (!e.hubUrl || sameOrigin(e.hubUrl, ref.hubUrl));
    const offs: Array<() => void> = [];
    if (typeof api.onFocusPanelTab === 'function') {
      offs.push(
        api.onFocusPanelTab((event) => {
          if (mine(event)) applyRoute(routeFocusPanelTab(event, ref.projectId));
        }),
      );
    }
    if (typeof api.onToggleChat === 'function') {
      offs.push(
        api.onToggleChat((event) => {
          if (!mine(event)) return;
          setLayoutState((prev) => {
            const next = { ...prev, collapsed: !prev.collapsed };
            writeCodeViewLayout(next);
            return next;
          });
        }),
      );
    }
    return () => {
      for (const off of offs) off();
    };
  }, [api, ref, applyRoute]);

  // The editor's selections and prompts land in this session's composer, as in the panel.
  const bridgeApi = useMemo<CodeModePanelApi | null>(() => {
    if (!api || !ref || typeof api.onInsertIntoComposer !== 'function') return null;
    const openFile = api.openFile;
    return {
      openFile: (file: FileRef) =>
        typeof openFile === 'function'
          ? openFile({ ...ref, ...file })
          : Promise.resolve({
              ok: false as const,
              error: 'Update the desktop app to open files from chat in the editor.',
            }),
      onInsertIntoComposer: (callback) =>
        api.onInsertIntoComposer((event) => {
          if (event.sessionId === ref.sessionId) callback(event.insert);
        }),
    };
  }, [api, ref]);
  const { openFile } = useCodeModePanelBridge({
    api: bridgeApi,
    showChat: () => {
      setColumn({ tab: 'chat' });
      updateLayout({ collapsed: false });
    },
    insertIntoComposer: (text) => latest.current.insertIntoComposer(text),
    sendToAgent: (text) => latest.current.sendToAgent(text),
    notify: (message) => latest.current.notify(message),
  });

  // Photos from chat and artifacts open in the editor's image viewer while it is on screen.
  const openImageApi = api?.openImage;
  const openImage = useMemo<OpenImageInEditor | null>(
    () =>
      onScreen && ref && editorReady && typeof openImageApi === 'function'
        ? createOpenImageInEditor({
            send: (image) => openImageApi({ ...ref, ...image }),
            notify: (message) => latest.current.notify(message),
            openUrl:
              typeof api?.openUrl === 'function' ? (url) => api.openUrl!({ ...ref, url }) : null,
            hubBase: getServerBase(),
            hubHeaders: getAuthHeaders,
          })
        : null,
    [onScreen, ref, editorReady, openImageApi, api],
  );

  // The session's dev preview and other web addresses open in its Browser tab,
  // once the editor is up: before that the tab could not be shown.
  const openUrlApi = api?.openUrl;
  const openUrl = useMemo(
    () =>
      onScreen && ref && editorReady && typeof openUrlApi === 'function'
        ? (url: string, opts?: { focus?: boolean; localUrl?: string }) =>
            openUrlApi({ ...ref, url, ...opts })
        : null,
    [onScreen, ref, editorReady, openUrlApi],
  );
  const showBrowserApi = api?.showBrowser;
  const showBrowser = useMemo(
    () =>
      onScreen && ref && editorReady && typeof showBrowserApi === 'function'
        ? () => showBrowserApi({ ...ref })
        : null,
    [onScreen, ref, editorReady, showBrowserApi],
  );

  const showAgentBrowserApi = api?.showAgentBrowser;
  const showAgentBrowser = useMemo(
    () =>
      onScreen && ref && editorReady && typeof showAgentBrowserApi === 'function'
        ? (opts?: { auto?: boolean }) => showAgentBrowserApi({ ...ref, auto: opts?.auto === true })
        : null,
    [onScreen, ref, editorReady, showAgentBrowserApi],
  );

  // Actions > Changes shows the session's diff in Code. The editor can only
  // reveal its Agent changes view once it is up, so the request waits for that.
  const [changesRequestKey, setChangesRequestKey] = useState<string | null>(null);
  const showChangesApi = api?.showChanges;
  const openChanges = useCallback(() => {
    if (!codeKind) return false;
    // A desktop app without the call cannot reveal the diff; the caller's side pane can.
    if (codeKind === 'editor' && (!ref || typeof showChangesApi !== 'function')) return false;
    setView('code');
    if (codeKind === 'editor') setChangesRequestKey(sessionKey(ref!));
    return true;
  }, [codeKind, setView, ref, showChangesApi]);
  useEffect(() => {
    if (!changesRequestKey) return;
    // Dropped when the person moves on before the editor is up.
    if (
      !ref ||
      sessionKey(ref) !== changesRequestKey ||
      view !== 'code' ||
      typeof showChangesApi !== 'function'
    ) {
      setChangesRequestKey(null);
      return;
    }
    if (!onScreen || !editorReady) return;
    setChangesRequestKey(null);
    void showChangesApi({ ...ref }).catch(() => undefined);
  }, [changesRequestKey, ref, view, onScreen, editorReady, showChangesApi]);

  return {
    api,
    /** The desktop editor can host the active session's Code view. */
    offered,
    /** How Code shows the active session; null when it cannot be picked here. */
    codeKind,
    codeDisabledReason: enabled ? codeChoice.codeDisabledReason : null,
    changesOnScreen,
    view,
    setView,
    rememberView,
    sessionViewActive,
    /** All editor and column navigation shares the title bar's view state. */
    openMainView: (target: MainViewTarget) => applyRoute({ kind: 'view', target }),
    /** The Code view is on the main window's screen now. */
    onScreen,
    session: ref,
    linkedEpicId: session?.linked_epic_id ?? null,
    layout,
    updateLayout,
    column,
    setColumn,
    selectTab,
    openLink,
    /** The composer's `@` search in this session's editor; null when it is not loaded or the app lacks it. */
    refSearchApi,
    /** Opens a file reference in the editor; only while the Code view is on screen. */
    openFile: onScreen ? openFile : null,
    /** Opens a chat or artifact image in the editor; null off screen or when the app lacks it. */
    openImage,
    /** Opens a web address in this session's Browser tab; null off screen or when the app lacks it. */
    openUrl,
    /** Opens the session's diff in Code: the changes view, or the editor's Agent changes view. False when Code is not available. */
    openChanges,
    /** Shows this session's Browser tab, empty when nothing has opened in it; null off screen or when the app lacks it. */
    showBrowser,
    /** Shows the live Agent browser in this session's Browser tab; null off screen or when the app lacks it. */
    showAgentBrowser,
  };
}

export type CodeViewController = ReturnType<typeof useCodeView>;

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a === b;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function sessionKey(ref: { hubUrl: string; sessionId: string }): string {
  return `${originOf(ref.hubUrl)} ${ref.sessionId}`;
}

function loadedSessionKeys(state: CodeViewState): string {
  return (state.loaded ?? []).map(sessionKey).join('\n');
}

function readySessionKeys(state: CodeViewState): string {
  return (state.loaded ?? [])
    .filter((session) => session.status?.state === 'ready')
    .map(sessionKey)
    .join('\n');
}
