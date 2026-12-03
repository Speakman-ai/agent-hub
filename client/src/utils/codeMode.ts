import { canOpenCodeMode } from '@shared/utils/desktopRunSession';
import type { PanelTab } from '@shared/utils/panelRoute';
import { currentHubUrl } from '../components/LocalSessionAction';
import { clientMachineId } from './clientMachine';

interface CodeModeSession {
  id?: string | null;
  project_id?: string | null;
  runner_kind?: string | null;
  runner_machine_id?: string | null;
}

/**
 * Whether this window can open the session in Code mode: the desktop app on a
 * Hub page it trusts (it exposes the bridge only there), for a desktop-run
 * session on this machine.
 */
export function codeModeAvailable(session: CodeModeSession | null | undefined): boolean {
  if (typeof window === 'undefined' || typeof window.electronAPI?.openCodeMode !== 'function') {
    return false;
  }
  return !!session?.id && canOpenCodeMode(session, clientMachineId());
}

/** Open (or focus) the session's Code mode window; resolves with the error text on failure. */
export async function openCodeMode(
  session: CodeModeSession,
  projectId: string | null | undefined,
  opts: { tab?: PanelTab; waitForEditor?: boolean } = {},
): Promise<string | null> {
  const open = window.electronAPI?.openCodeMode;
  const project = projectId || session.project_id;
  if (!open || !session.id || !project) return 'Code mode is not available here.';
  try {
    const result = await open({
      hubUrl: currentHubUrl(),
      projectId: project,
      sessionId: session.id,
      ...(opts.tab ? { tab: opts.tab } : {}),
      ...(opts.waitForEditor ? { waitForEditor: true } : {}),
    });
    return result.ok ? null : result.error;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Whether a new local session should open in Code mode instead of the chat view. */
export function opensLocalSessionsInCodeMode(): boolean {
  return typeof window !== 'undefined' && typeof window.electronAPI?.openCodeMode === 'function';
}

/** Open a new local session in Code mode, editor up and the panel on its chat. */
export function openLocalSessionInCodeMode(
  session: CodeModeSession,
  projectId: string | null | undefined,
): Promise<string | null> {
  return openCodeMode(session, projectId, { tab: 'chat', waitForEditor: true });
}

/**
 * Where a just-created local session opens. With Code mode in this desktop
 * app the main window stays put (the session only shows in the sidebar) and
 * the session opens in its Code mode window; when that window cannot start,
 * the session opens in the chat view with the reason. Older desktop apps
 * without Code mode open the chat view as before.
 */
export async function routeNewLocalSession<S extends CodeModeSession>(
  session: S,
  deps: {
    codeMode: boolean;
    showInSidebar(session: S): void;
    openCodeMode(session: S): Promise<string | null>;
    openChat(session: S, codeModeError?: string): void;
  },
): Promise<'code-mode' | 'chat'> {
  if (!deps.codeMode) {
    deps.openChat(session);
    return 'chat';
  }
  deps.showInSidebar(session);
  const error = await deps.openCodeMode(session);
  if (error === null) return 'code-mode';
  deps.openChat(session, error);
  return 'chat';
}
