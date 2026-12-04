import { canOpenCodeModeHere } from '@shared/utils/desktopRunSession';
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
 * none yet (worktrees are made on demand). It must be prepared before Code
 * mode can open on it.
 */
export function localSessionNeedsWorktree(session: CodeModeSession | null | undefined): boolean {
  return (
    !!session?.id &&
    !session.runner_kind &&
    !session.worktree_path &&
    !session.sidebar_parent_id &&
    Number(session.use_worktree ?? 1) === 1
  );
}

/**
 * Whether a just-created session should open in Code mode instead of the chat
 * view. On a remote Hub page: every new desktop-run session. On the desktop
 * app's local UI: every session of a code project (not an internal workflow
 * project), whether it works in place, has its worktree, or still needs one
 * prepared first. Never in a plain browser.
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
  return codeModeAvailable(session) || (isDesktopLocalUi() && localSessionNeedsWorktree(session));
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
    /**
     * Make the session's folder ready (create its worktree) before the editor
     * opens; resolves with the updated session, or with the error text.
     */
    prepare?(session: S): Promise<{ session: S } | { error: string }>;
    openCodeMode(session: S): Promise<string | null>;
    openChat(session: S, codeModeError?: string): void;
  },
): Promise<'code-mode' | 'chat'> {
  if (!deps.codeMode) {
    deps.openChat(session);
    return 'chat';
  }
  deps.showInSidebar(session);
  let ready = session;
  if (deps.prepare) {
    const prepared = await deps.prepare(session).catch((err: unknown) => ({
      error: err instanceof Error ? err.message : String(err),
    }));
    if ('error' in prepared) {
      deps.openChat(session, prepared.error);
      return 'chat';
    }
    ready = prepared.session;
  }
  const error = await deps.openCodeMode(ready);
  if (error === null) return 'code-mode';
  deps.openChat(ready, error);
  return 'chat';
}

/**
 * Create the worktree of a local session that needs one, through the
 * server's workspace ensure; other sessions come back as they are.
 */
export async function prepareLocalSessionFolder<S extends CodeModeSession>(
  session: S,
  ensure: (sessionId: string) => Promise<{ session?: Partial<S> | null } | null | undefined>,
): Promise<{ session: S } | { error: string }> {
  if (!localSessionNeedsWorktree(session)) return { session };
  try {
    const result = await ensure(String(session.id));
    const updated = { ...session, ...(result?.session ?? {}) } as S;
    if (!updated.worktree_path) {
      return { error: 'The session worktree could not be prepared.' };
    }
    return { session: updated };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { error: `The session worktree could not be prepared: ${detail}` };
  }
}
