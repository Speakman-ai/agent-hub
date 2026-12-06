import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { currentHubUrl } from '../LocalSessionAction';
import { useCodeModePanelBridge } from '../../hooks/useCodeModePanelBridge';
import type { CodeModePanelApi, FileRef } from '../../utils/fileRef';
import type { PanelLinkTarget, PanelLogTarget } from '../../utils/navigation';
import { codeViewRefSearchApi } from '../../utils/codeRefs';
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

export type SessionView = 'chat' | 'code';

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
  /** False where the session page has no header to switch from (the panel route, the simple shell). */
  enabled: boolean;
  session: CodeViewSession | null;
  projectId: string | null;
  /** The session page (chat view of a session) is what the main window shows. */
  onSessionPage: boolean;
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
 * which of Chat or Code the person picked, the chat column's tab and saved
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
  const [viewBySession, setViewBySession] = useState<Record<string, SessionView>>({});
  const view: SessionView = (sessionId && viewBySession[sessionId]) || 'chat';
  const onScreen = offered && onSessionPage && view === 'code';

  const setView = useCallback(
    (next: SessionView) => {
      if (!sessionId) return;
      setViewBySession((prev) =>
        prev[sessionId] === next ? prev : { ...prev, [sessionId]: next },
      );
    },
    [sessionId],
  );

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
  const searchable =
    !!api && typeof api.searchRefs === 'function' && typeof api.activeEditorRef === 'function';
  useEffect(() => {
    if (!api || !searchable) return undefined;
    let live = true;
    const take = (state: CodeViewState | null) => {
      if (live && state) setLoadedKeys(loadedSessionKeys(state));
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
  // The composer's `@` picker searches this session's editor whenever it is
  // loaded in the host, in the Chat view as well as the Code view.
  const refSearchApi = useMemo(
    () => (editorLoaded ? codeViewRefSearchApi(api, ref) : null),
    [editorLoaded, api, ref],
  );

  const applyRoute = useCallback(
    (route: CodeViewRoute) => {
      if (route.kind === 'view') {
        latest.current.openView(route.target);
        return;
      }
      setColumn(route.column);
      updateLayout({ collapsed: false });
      const log = route.log as { log?: PanelLogTarget } | undefined;
      if (log?.log) latest.current.openLog(log.log);
    },
    [updateLayout],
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

  return {
    api,
    /** The Code view can be picked for the active session. */
    offered,
    view,
    setView,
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
