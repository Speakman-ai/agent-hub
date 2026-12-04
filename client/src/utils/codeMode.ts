import { canOpenCodeModeHere, desktopRunMachineBoundReason } from '@shared/utils/desktopRunSession';
import type { PanelTab } from '@shared/utils/panelRoute';
import { currentHubUrl } from '../components/LocalSessionAction';
import { clientMachineId } from './clientMachine';

interface CodeModeSession {
  id?: string | null;
  project_id?: string | null;
  runner_kind?: string | null;
  runner_machine_id?: string | null;
  worktree_path?: string | null;
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
}

/**
 * This window is the desktop app's own local UI, talking to its bundled
 * server: the preload says so, and the API this page uses is on its own origin.
 */
export function isDesktopLocalUi(): boolean {
  if (typeof window === 'undefined' || window.electronAPI?.codeModeLocalUi !== true) return false;
  try {
    return new URL(currentHubUrl()).origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * Whether this window can open the session in Code mode: the desktop app on a
 * Hub page it trusts, for a desktop-run session on this machine, or the app's
 * local UI, for a local-server session with a worktree or one that works in
 * place in its project folder.
 */
export function codeModeAvailable(session: CodeModeSession | null | undefined): boolean {
  if (typeof window === 'undefined' || typeof window.electronAPI?.openCodeMode !== 'function') {
    return false;
  }
  return (
    !!session?.id &&
    canOpenCodeModeHere(session, {
      clientMachineId: clientMachineId(),
      localUi: isDesktopLocalUi(),
    })
  );
}

/**
 * In the desktop app on another machine, why a desktop-run session does not
 * open in Code mode here (its worktree is on the machine that runs it), so the
 * header can say so instead of hiding the action. Null elsewhere.
 */
export function codeModeElsewhereReason(
  session: CodeModeSession | null | undefined,
): string | null {
  if (typeof window === 'undefined' || typeof window.electronAPI?.openCodeMode !== 'function') {
    return null;
  }
  if (codeModeAvailable(session)) return null;
  return desktopRunMachineBoundReason(session, clientMachineId());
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

/**
 * A session of the local server that will work in its own worktree but has
 * none yet (worktrees are made on demand). Opening Code mode makes it first,
 * which can take a while on a large repo.
 */
export function localSessionWorktreePending(session: CodeModeSession | null | undefined): boolean {
  return (
    !!session?.id &&
    !session.runner_kind &&
    !session.worktree_path &&
    !session.sidebar_parent_id &&
    Number(session.use_worktree ?? 1) !== 0
  );
}

/**
 * Whether a just-created session should open in Code mode instead of the chat
 * view. On a remote Hub page: every new desktop-run session. On the desktop
 * app's local UI: every session of a code project (not an internal workflow
 * project), whether it works in place, has its worktree, or still needs one
 * (the local server makes it when Code mode asks for the folder). Never in a
 * plain browser.
 */
export function opensLocalSessionsInCodeMode(
  session?: CodeModeSession | null,
  opts: { workflowProject?: boolean } = {},
): boolean {
  if (typeof window === 'undefined' || typeof window.electronAPI?.openCodeMode !== 'function') {
    return false;
  }
  if (window.electronAPI.codeModeLocalUi !== true) return true;
  if (!session || opts.workflowProject) return false;
  return codeModeAvailable(session);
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

/** A desktop-run session a person started on this machine by pressing a Session forward card. */
export interface PressedLocalForward {
  agentId: string;
  sessionId: string;
  projectId: string;
  machineId: string;
}

/**
 * Opens a session started by a Session forward press with Runs on: This
 * computer the way New local session does: its Code mode window, or the chat
 * view with the reason when the editor cannot start. Outside a desktop app
 * with Code mode it does nothing, so the person stays in the current chat.
 * Only a press reaches this; forwards the server starts on its own never do.
 */
export function openPressedLocalForward(
  started: PressedLocalForward,
  openLocalSession: (agentId: string, session: CodeModeSession) => Promise<'code-mode' | 'chat'>,
): Promise<'code-mode' | 'chat'> | null {
  const session: CodeModeSession = {
    id: started.sessionId,
    project_id: started.projectId,
    runner_kind: 'desktop',
    runner_machine_id: started.machineId,
  };
  if (!opensLocalSessionsInCodeMode(session)) return null;
  return openLocalSession(started.agentId, session);
}
