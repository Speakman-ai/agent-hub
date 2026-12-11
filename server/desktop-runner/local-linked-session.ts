/**
 * A Local session in a project linked to a Hub: the desktop app's own row, on
 * one of the project's local agents, whose project goes through the Hub
 * gateway. Finalize on it moves it to the Hub (local-session-handoff.ts) and
 * nothing of the pipeline runs on this computer, whoever starts it.
 */
import { isLocalBundledServer } from '../local-mode.js';
import { gatewayLinkFor } from '../hub-gateway.js';
import { isRunnerSessionRow } from '../project-link-transfer.js';
import { desktopRunnerTarget } from './session-runner.js';
import type { Project, SessionRow } from '../types.js';

export const LOCAL_LINKED_FINALIZE_ERROR = 'local_linked_session';
export const LOCAL_LINKED_FINALIZE_MESSAGE =
  'This Local session belongs to a project linked to a Hub. Finalize moves it to the Hub and runs there: press Finalize on Hub in the desktop app. Nothing of Finalize runs on this computer.';

export function isLocalLinkedSession(
  project: Pick<Project, 'agents' | 'remoteLink'> | null | undefined,
  session: Pick<SessionRow, 'id' | 'agent_id'> &
    Partial<Pick<SessionRow, 'runner_kind' | 'runner_machine_id'>>,
  isRunner: (sessionId: string) => boolean = (id) => isRunnerSessionRow(id),
): boolean {
  if (!isLocalBundledServer() || !project) return false;
  if (!gatewayLinkFor(project as Project)) return false;
  if (desktopRunnerTarget(session)) return false;
  if (!project.agents?.some((a) => a.id === session.agent_id)) return false;
  return !isRunner(session.id);
}
