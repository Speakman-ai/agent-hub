/**
 * Where an epic's workers run: the cloud (the default) or a desktop machine
 * of the person who started the epic.
 *
 * One rule decides a worker's place: the epic's run target. A manager's
 * forward card for an epic card does not pick its own place; a `runner` on
 * such a forward must name the epic's machine or it is refused.
 *
 * A worker starts on the machine only when the machine's owner is the one
 * the epic's automation acts for, that owner is still a member, the machine
 * is connected with automated turns on, a folder there is linked to the
 * project, and the machine has room under its worker cap. Otherwise the card
 * waits with a reason; nothing falls back to the cloud.
 */
import type { DesktopRunnerInfo } from './registry.js';
import type { KanbanEpicRow } from '../types.js';

/** Epic workers a machine runs at once when the desktop app reports no cap. */
export const DEFAULT_DESKTOP_WORKER_SESSION_CAP = 2;

export interface EpicRunTarget {
  machineId: string;
  machineName: string | null;
  /** The person whose machine it is. */
  userId: string;
}

type TargetFields = Pick<
  KanbanEpicRow,
  'run_target_machine_id' | 'run_target_machine_name' | 'run_target_user_id'
>;

/** The epic's machine target, or null when its workers run in the cloud. */
export function epicRunTarget(
  epic: Partial<TargetFields> | null | undefined,
): EpicRunTarget | null {
  const machineId = epic?.run_target_machine_id?.trim();
  const userId = epic?.run_target_user_id?.trim();
  if (!machineId || !userId) return null;
  return { machineId, machineName: epic?.run_target_machine_name?.trim() || null, userId };
}

export function runTargetMachineLabel(target: Pick<EpicRunTarget, 'machineId' | 'machineName'>) {
  return target.machineName || target.machineId;
}

/** A machine the picker can offer: connected now or used before for this project. */
export interface KnownDesktopMachine {
  machineId: string;
  machineName: string;
  online: boolean;
  /** A folder on it is linked to the project; null while it is offline. */
  linked: boolean | null;
}

/**
 * The user's machines for a project: every connected one, then the ones that
 * ran a desktop-run session on one of the project's agents before.
 */
export function listKnownDesktopMachines(args: {
  projectId: string;
  projectAgentIds: ReadonlySet<string>;
  connected: DesktopRunnerInfo[];
  seen: Array<{ machine_id: string; machine_name: string | null; agent_id: string }>;
}): KnownDesktopMachine[] {
  const out = new Map<string, KnownDesktopMachine>();
  for (const runner of args.connected) {
    out.set(runner.machineId, {
      machineId: runner.machineId,
      machineName: runner.machineName,
      online: true,
      linked: runner.folders.some((f) => f.remoteProjectId === args.projectId),
    });
  }
  for (const row of args.seen) {
    if (out.has(row.machine_id) || !args.projectAgentIds.has(row.agent_id)) continue;
    out.set(row.machine_id, {
      machineId: row.machine_id,
      machineName: row.machine_name?.trim() || row.machine_id,
      online: false,
      linked: null,
    });
  }
  return [...out.values()];
}

export type RunTargetChangeResult =
  | { ok: true; target: EpicRunTarget | null }
  | { ok: false; status: number; error: string };

/**
 * Check a run target change on an epic. Anyone who can edit the epic may set
 * it to the cloud. A machine target needs a signed-in caller who started the
 * epic (or anyone, before it was started) and one of their own machines.
 */
export function validateEpicRunTargetChange(args: {
  callerUserId: string | null;
  /** Who the epic's automation acts for now; null when it was never started. */
  starterUserId: string | null;
  /** Null for the cloud. */
  machineId: string | null;
  callerMachines: KnownDesktopMachine[];
}): RunTargetChangeResult {
  if (!args.machineId) return { ok: true, target: null };
  if (!args.callerUserId) {
    return {
      ok: false,
      status: 403,
      error: 'Sign in to run this epic on one of your machines.',
    };
  }
  if (args.starterUserId && args.starterUserId !== args.callerUserId) {
    return {
      ok: false,
      status: 403,
      error: 'Only the person who started this epic can run its workers on their machine.',
    };
  }
  const machine = args.callerMachines.find((m) => m.machineId === args.machineId);
  if (!machine) {
    return {
      ok: false,
      status: 400,
      error:
        'That machine is not one of yours for this project. Open the Agent Hub desktop app on it and allow local sessions for this Hub.',
    };
  }
  return {
    ok: true,
    target: {
      machineId: machine.machineId,
      machineName: machine.machineName,
      userId: args.callerUserId,
    },
  };
}

/** The cap the machine reported, else the Hub default. */
export function workerSessionCapFor(
  runner: Pick<DesktopRunnerInfo, 'workerSessionCap'> | null | undefined,
  hubDefault: number | null | undefined,
): number {
  const reported = runner?.workerSessionCap;
  if (typeof reported === 'number' && Number.isInteger(reported) && reported > 0) return reported;
  if (typeof hubDefault === 'number' && Number.isInteger(hubDefault) && hubDefault > 0) {
    return hubDefault;
  }
  return DEFAULT_DESKTOP_WORKER_SESSION_CAP;
}

export type MachineDispatchRefusalCode =
  | 'not_starter'
  | 'owner_mismatch'
  | 'left_org'
  | 'offline'
  | 'automation_off'
  | 'not_linked'
  | 'unsupported'
  | 'update_app'
  | 'machine_full';

export type MachineDispatchCheck =
  | { ok: true; machineId: string; machineName: string; room: number }
  | { ok: false; code: MachineDispatchRefusalCode; reason: string };

/**
 * Whether a worker may start on the epic's machine now. `ownerUserId` is who
 * the worker would belong to; `starterUserId` who the epic's automation acts
 * for. `activeWorkers` counts the epic workers already running there, across
 * every epic.
 */
export function checkMachineDispatch(args: {
  target: EpicRunTarget;
  starterUserId: string | null;
  ownerUserId: string | null;
  starterIsMember: boolean;
  runner: DesktopRunnerInfo | null;
  projectId: string;
  workflowProject: boolean;
  /** The worker's turns are read-only and need the runner's `turn-access`. */
  needsTurnAccess: boolean;
  activeWorkers: number;
  hubCap: number | null | undefined;
}): MachineDispatchCheck {
  const { target } = args;
  const machine = args.runner?.machineName || runTargetMachineLabel(target);
  const refuse = (code: MachineDispatchRefusalCode, reason: string): MachineDispatchCheck => ({
    ok: false,
    code,
    reason,
  });
  if (args.workflowProject) {
    return refuse(
      'unsupported',
      `This project's agents cannot run on a desktop machine. Set the epic's run target to Cloud.`,
    );
  }
  if (!args.starterUserId || args.starterUserId !== target.userId) {
    return refuse(
      'not_starter',
      `Workers for this epic are set to run on ${machine}, but someone else started the epic. Only that machine's owner can run its workers there; set the run target to Cloud or to your own machine.`,
    );
  }
  if (!args.ownerUserId || args.ownerUserId !== target.userId) {
    return refuse(
      'owner_mismatch',
      `A worker owned by someone other than ${machine}'s owner cannot run there.`,
    );
  }
  if (!args.starterIsMember) {
    return refuse(
      'left_org',
      `Workers for this epic are set to run on ${machine}, but its owner is no longer a member here. Set the run target to Cloud.`,
    );
  }
  const runner = args.runner;
  if (!runner) {
    return refuse(
      'offline',
      `Waiting for ${machine}: it is offline. Dispatch resumes when the Agent Hub desktop app there reconnects.`,
    );
  }
  if (runner.automatedTurns === false) {
    return refuse(
      'automation_off',
      `Waiting for ${machine}: automated turns are turned off in the desktop app there.`,
    );
  }
  if (!runner.folders.some((f) => f.remoteProjectId === args.projectId)) {
    return refuse(
      'not_linked',
      `Waiting for ${machine}: no folder there is linked to this project. Link or clone the project in the desktop app on ${machine}.`,
    );
  }
  if (args.needsTurnAccess && !runner.capabilities?.includes('turn-access')) {
    return refuse(
      'update_app',
      `Waiting for ${machine}: update the Agent Hub desktop app there to run read-only worker turns.`,
    );
  }
  const cap = workerSessionCapFor(runner, args.hubCap);
  const room = Math.max(0, cap - args.activeWorkers);
  if (room === 0) {
    return refuse(
      'machine_full',
      `Waiting for ${machine}: it is already running ${cap} worker session${cap === 1 ? '' : 's'}, its limit. The next card starts when one finishes.`,
    );
  }
  return { ok: true, machineId: runner.machineId, machineName: runner.machineName, room };
}

/** Shown on a card whose laptop worker finished at a level that leaves Finalize to a person. */
export function finalizeWaitReason(machine: string): string {
  return `Work done on ${machine}, waiting for Finalize. Open the worker session and press Finalize.`;
}

/** Shown on a card whose worker's machine disconnected during its turn. */
export function disconnectedWorkerReason(machine: string): string {
  return `Waiting for ${machine}: it went offline during the worker's turn. Continue the worker session once it reconnects.`;
}
