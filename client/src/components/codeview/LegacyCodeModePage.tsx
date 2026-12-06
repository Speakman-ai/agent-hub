import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../utils/api';
import type { CodeModePanelApi } from '../../utils/fileRef';
import type { NavigationState } from '../../utils/navigation';
import type { PanelLogTarget } from '@shared/utils/editorNavigation';

export interface LegacyCodeModeTarget {
  api: CodeModePanelApi;
  projectId: string;
  sessionId: string;
  path: string;
  tab: string;
  cardId: string | null;
  epicId: string | null;
  log: PanelLogTarget | null;
}

export interface LegacyCodeModeContext extends LegacyCodeModeTarget {
  navigation: NavigationState;
}

/** Only old desktop panel preloads expose codeMode. This is not a web route. */
export function readLegacyCodeModeTarget(): LegacyCodeModeTarget | null {
  const desktop = window.electronAPI;
  const bridge = desktop?.codeMode;
  if (
    !desktop?.isElectron ||
    desktop.codeView ||
    typeof bridge?.openFile !== 'function' ||
    typeof bridge.onInsertIntoComposer !== 'function'
  )
    return null;
  const match = /^(.*\/panel\/([^/]+)\/session\/([^/]+))(?:\/(chat|board|epic|wiki))?\/?$/.exec(
    window.location.pathname,
  );
  if (!match) return null;
  try {
    const projectId = decodeURIComponent(match[2]).trim();
    const sessionId = decodeURIComponent(match[3]).trim();
    if (!projectId || !sessionId || /[/\\]/.test(projectId + sessionId)) return null;
    const params = new URLSearchParams(window.location.search);
    const tab = match[4] || params.get('tab') || 'chat';
    const log = /^([A-Za-z0-9_-]{1,128}):([1-9]\d{0,5})$/.exec(params.get('log') ?? '');
    return {
      api: bridge,
      projectId,
      sessionId,
      path: match[1],
      tab,
      cardId: params.get('card'),
      epicId: params.get('epic'),
      log:
        tab === 'chat' && log
          ? {
              runId: log[1],
              stepIndex: Number(log[2]),
              name: params.get('logName')?.slice(0, 256) ?? null,
            }
          : null,
    };
  } catch {
    return null;
  }
}

/** Keep the old desktop's pathname-based tab check in sync with normal navigation. */
export function legacyCodeModePath(target: LegacyCodeModeTarget, view: string): string {
  const tab = view.startsWith('kanban:')
    ? 'board'
    : view.startsWith('epic:') || view.startsWith('epics:')
      ? 'epic'
      : view === 'wiki'
        ? 'wiki'
        : 'chat';
  return `${target.path}${tab === 'chat' ? '' : `/${tab}`}`;
}

/** Resolve the session before mounting App so stored selections cannot win the boot race. */
export function LegacyCodeModePage({
  target,
  children,
}: {
  target: LegacyCodeModeTarget;
  children: (context: LegacyCodeModeContext) => ReactNode;
}) {
  const [context, setContext] = useState<LegacyCodeModeContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    api
      .getSession(target.sessionId)
      .then((session) => {
        if (cancelled) return;
        if (
          !session?.agent_id ||
          session.id !== target.sessionId ||
          (session.project_id && session.project_id !== target.projectId)
        ) {
          throw new Error('The Code mode session could not be resolved.');
        }
        const epicId = target.epicId || session.linked_epic_id;
        const view =
          target.tab === 'board'
            ? `kanban:${target.projectId}`
            : target.tab === 'wiki'
              ? 'wiki'
              : target.tab === 'epic'
                ? epicId
                  ? `epic:${target.projectId}:${epicId}`
                  : `epics:${target.projectId}`
                : 'chat';
        setContext({
          ...target,
          navigation: {
            view,
            projectId: target.projectId,
            sessionId: target.sessionId,
            agentId: session.agent_id,
            ...(target.cardId ? { cardId: target.cardId } : {}),
          },
        });
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [target, attempt]);
  if (context) return children(context);
  return (
    <div className="p-6 text-gray-300 bg-gray-950 min-h-dvh" role={error ? 'alert' : 'status'}>
      <p>{error || 'Loading the Code mode session…'}</p>
      {error && (
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </button>
      )}
    </div>
  );
}
