/**
 * Checks for a Session forward card that starts its session on the owner's
 * machine (`runner` on `POST /api/projects/:projectId/sessions/dispatch`).
 *
 * The person pressed Session forward in the desktop app on that machine, so
 * the forwarded prompt is their first message there: it runs as the owner
 * typing on the owning machine. Everything else matches creating a
 * desktop-run session from the sidebar (`checkDesktopRunnerCreate`), except
 * the first prompt and the forward's mode, which the card supplies.
 */
import {
  DESKTOP_RUN_UPDATE_APP_REFUSAL,
  desktopRunModeRefusal,
} from '../../shared/utils/desktopRunModes.js';
import { checkDesktopRunnerCreate } from './session-create.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './registry.js';
import { desktopTurnAccess } from './turn-access.js';

export interface DesktopRunForwardInput {
  /** The signed-in user who pressed Session forward; null on the global key. */
  callerUserId: string | null;
  /** Who the new session belongs to. */
  ownerUserId: string;
  machineId: string;
  projectId: string;
  agentRole: string | null;
  /** The `session_mode` the forward's control resolves to. */
  sessionMode: string;
  workflowProject: boolean;
  /** The forward starts an epic card's worker, which always runs in the cloud. */
  epicCard: boolean;
}

export type DesktopRunForwardResult =
  | { ok: true; machineId: string; machineName: string }
  | { ok: false; status: number; error: string; code: string };

const refuse = (status: number, error: string): DesktopRunForwardResult => ({
  ok: false,
  status,
  error,
  code: 'desktop_runner_unavailable',
});

export function checkDesktopRunForward(
  input: DesktopRunForwardInput,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
): DesktopRunForwardResult {
  if (input.epicCard) {
    return refuse(409, "An epic card's worker starts in the cloud. Forward it to Cloud.");
  }
  if (!input.callerUserId || input.callerUserId !== input.ownerUserId) {
    return refuse(403, 'Only you can start a session on your own machine.');
  }
  const closed = desktopRunModeRefusal(input.sessionMode);
  if (closed) return refuse(400, closed);
  const created = checkDesktopRunnerCreate(
    {
      callerUserId: input.callerUserId,
      machineId: input.machineId,
      projectId: input.projectId,
      agentRole: input.agentRole,
      workflowProject: input.workflowProject,
    },
    registry,
  );
  if ('error' in created) return refuse(created.status, created.error);
  const access = desktopTurnAccess({
    session: { session_mode: input.sessionMode, ask_mode: 0 },
    workflowProject: input.workflowProject,
    hasWorktree: true,
  });
  if (access && !registry.supports(input.callerUserId, input.machineId, 'turn-access')) {
    return refuse(400, DESKTOP_RUN_UPDATE_APP_REFUSAL);
  }
  return { ok: true, machineId: created.machineId, machineName: created.machineName };
}
