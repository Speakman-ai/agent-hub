import { canOpenCodeMode } from '@shared/utils/desktopRunSession';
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
): Promise<string | null> {
  const open = window.electronAPI?.openCodeMode;
  const project = projectId || session.project_id;
  if (!open || !session.id || !project) return 'Code mode is not available here.';
  try {
    const result = await open({
      hubUrl: currentHubUrl(),
      projectId: project,
      sessionId: session.id,
    });
    return result.ok ? null : result.error;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
