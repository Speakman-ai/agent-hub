/**
 * Checks for creating a desktop-run session (`runner` on
 * `POST /api/agents/:agentId/sessions`).
 *
 * The caller must be a signed-in user whose machine is connected now and has
 * a folder linked to the agent's project. A desktop-run session starts empty
 * in chat mode: a seed that auto-starts would be a turn nobody sent, and the
 * other modes need Hub-side workspaces or automation.
 */
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './registry.js';

export interface DesktopRunnerCreateInput {
  callerUserId: string | null;
  machineId: string;
  projectId: string | null;
  agentRole: string | null;
  seedMessage?: string;
  autoStart?: boolean;
  sessionMode?: string;
  askMode?: boolean;
  workflowProject: boolean;
}

export type DesktopRunnerCreateResult =
  | { machineId: string; machineName: string }
  | { status: number; error: string };

export function checkDesktopRunnerCreate(
  input: DesktopRunnerCreateInput,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
): DesktopRunnerCreateResult {
  if (!input.callerUserId) {
    return {
      status: 403,
      error: 'Only a signed-in user can start a session on their own desktop machine.',
    };
  }
  if (!input.projectId) return { status: 404, error: 'Agent not found' };
  if (input.workflowProject || input.agentRole === 'qa' || input.agentRole === 'reviewer') {
    return { status: 400, error: 'This agent cannot run sessions on a desktop machine.' };
  }
  if (input.seedMessage?.trim() || input.autoStart) {
    return {
      status: 400,
      error:
        'A session that runs on a desktop machine starts empty; send the first message yourself.',
    };
  }
  if ((input.sessionMode && input.sessionMode !== 'chat') || input.askMode === true) {
    return { status: 400, error: 'A session that runs on a desktop machine uses chat mode.' };
  }
  const runner = registry.getRunner(input.callerUserId, input.machineId);
  if (!runner) {
    return {
      status: 409,
      error:
        'That machine is not connected. Open the Agent Hub desktop app on it and allow local sessions for this Hub.',
    };
  }
  if (!runner.folders.some((f) => f.remoteProjectId === input.projectId)) {
    return {
      status: 409,
      error: `${runner.machineName} has no folder linked to this project. Link one in the desktop app first.`,
    };
  }
  return { machineId: runner.machineId, machineName: runner.machineName };
}
