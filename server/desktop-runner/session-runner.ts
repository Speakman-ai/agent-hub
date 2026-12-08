/**
 * Rules for desktop-run sessions: cloud sessions whose turns run in the
 * owner's desktop app instead of a CLI the Hub spawns.
 *
 * The session row carries the runner target (`runner_kind = 'desktop'` plus
 * the machine id). Who may start a turn there is decided by
 * `decideDesktopTurn` (turn-policy.ts): the owner, or automation acting for
 * the owner on that session.
 */
import type { SessionRow } from '../types.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './registry.js';
import {
  decideDesktopTurn,
  desktopMachineOfflineQueueMessage,
  type DesktopRunnerState,
  type DesktopTurnActor,
  type DesktopTurnDecision,
  type DesktopTurnSource,
} from './turn-policy.js';

export interface DesktopRunnerTarget {
  kind: 'desktop';
  machineId: string;
  machineName: string | null;
}

type RunnerRow = Pick<SessionRow, 'runner_kind' | 'runner_machine_id' | 'runner_machine_name'>;

export function desktopRunnerTarget(
  row: Partial<RunnerRow> | null | undefined,
): DesktopRunnerTarget | null {
  if (!row || row.runner_kind !== 'desktop' || !row.runner_machine_id) return null;
  return {
    kind: 'desktop',
    machineId: row.runner_machine_id,
    machineName: row.runner_machine_name ?? null,
  };
}

export function isDesktopRunSession(row: Partial<RunnerRow> | null | undefined): boolean {
  return desktopRunnerTarget(row) !== null;
}

export function machineLabel(target: DesktopRunnerTarget): string {
  return target.machineName?.trim() || target.machineId;
}

/**
 * Shown where an entry point that is not open on desktop-run sessions yet is
 * refused (mode changes, pollers, automated Finalize kickoff). `what` names
 * the refused thing, e.g. "Ask mode".
 */
export function desktopRunUnavailable(target: DesktopRunnerTarget, what: string): string {
  return `${what} is not available yet on sessions that run on a machine. This session runs on ${machineLabel(target)}.`;
}

/** The parts of a chat message that say who or what sent it. */
export interface DesktopTurnSender {
  /** The signed-in user on the WebSocket that sent the message; null for server-side callers. */
  senderUserId: string | null;
  /**
   * The desktop machine the sending client says it is on (the Electron page
   * tags its chat WebSocket); null for plain browsers and mobile. The client
   * claims it, so it only records which device sent the message (and whether
   * the machine should show a notice); ownership is the check.
   */
  senderMachineId?: string | null;
  /** True for a server-side caller with no WebSocket (pollers, dispatch, Finalize, REST). */
  fromServer: boolean;
  /** The message was queued while a turn ran; it passed this check when queued. */
  fromQueue: boolean;
  /**
   * For a dequeued typed message: the user the check passed for when it was
   * queued. It runs only when that user is still the owner.
   */
  queuedByUserId?: string | null;
  /**
   * The sender authenticated with an agent's per-session key minted for a
   * different session. An agent may message its own session, not another.
   */
  agentKeyFromOtherSession?: boolean;
  /** What started an automated turn; wins over the flags below. */
  source?: DesktopTurnSource | null;
  /**
   * A message the Hub sends for a person, as typed on that machine (a Session
   * forward they pressed in the desktop app there). Only server code sets it.
   */
  person?: { userId: string; machineId: string } | null;
  autoContinuation?: boolean;
  autoResume?: boolean;
  sessionPollerRun?: boolean;
  epicManagerWake?: boolean;
  epicManagerRuling?: boolean;
  backgroundShellWake?: boolean;
  finalizeInternal?: boolean;
  fromAutonomousDispatch?: boolean;
  skipUserMessagePersist?: boolean;
}

/** Name of an automation flag set without a source. */
function flaggedAutomationName(s: DesktopTurnSender): string | null {
  if (s.agentKeyFromOtherSession) return 'An agent in another session';
  if (s.sessionPollerRun) return 'A session poller';
  if (s.epicManagerWake || s.epicManagerRuling) return 'The epic manager';
  if (s.fromAutonomousDispatch) return 'Epic phase dispatch';
  if (s.finalizeInternal) return 'Finalize automation';
  if (s.backgroundShellWake) return 'A background shell wake-up';
  if (s.autoResume) return 'Crash resume';
  if (s.autoContinuation) return 'A Hub continuation';
  if (s.skipUserMessagePersist) return 'An automated turn';
  return null;
}

export function desktopTurnActor(s: DesktopTurnSender): DesktopTurnActor {
  if (s.source) return { kind: 'automation', source: s.source };
  if (s.person) return { kind: 'person', userId: s.person.userId, machineId: s.person.machineId };
  const what =
    flaggedAutomationName(s) ?? (s.fromServer || !s.senderUserId ? 'An automated sender' : null);
  if (what) return { kind: 'unattributed', what };
  return { kind: 'person', userId: s.senderUserId!, machineId: s.senderMachineId ?? null };
}

/**
 * Whether a message may run on the session's desktop runner now, wait for
 * the machine, or is refused. Queued typed messages were checked when
 * queued and run for the sender recorded then.
 */
export function desktopTurnDecision(
  target: DesktopRunnerTarget,
  ownerUserId: string | null,
  sender: DesktopTurnSender,
  runner: DesktopRunnerState,
): DesktopTurnDecision {
  const actor = desktopTurnActor(sender);
  // Typed messages were checked when queued; one whose machine dropped after
  // the drain goes back to the queue. Automation is checked again on dequeue,
  // so a machine that went offline meanwhile holds it; an automation flag
  // without a source is refused even from the queue.
  if (
    sender.fromQueue &&
    actor.kind !== 'automation' &&
    !(actor.kind === 'unattributed' && flaggedAutomationName(sender))
  ) {
    // The drain runs server-side, so the sender is the one recorded at queue
    // time. A row without one, or from someone who no longer owns the
    // session, gets the same check a fresh message from them would.
    if (!sender.queuedByUserId || sender.queuedByUserId !== ownerUserId) {
      return decideDesktopTurn({
        target,
        ownerUserId,
        actor: sender.queuedByUserId
          ? { kind: 'person', userId: sender.queuedByUserId, machineId: null }
          : { kind: 'unattributed', what: 'A queued message with no recorded sender' },
        runner,
      });
    }
    return runner.online
      ? { action: 'allow' }
      : { action: 'queue', message: desktopMachineOfflineQueueMessage(machineLabel(target)) };
  }
  return decideDesktopTurn({ target, ownerUserId, actor, runner });
}

/** Message shown in the session when the machine is not connected. */
export function desktopRunnerOfflineMessage(target: DesktopRunnerTarget): string {
  return `Offline: ${machineLabel(target)} is not connected. Open the Agent Hub desktop app on that machine and try again.`;
}

// Set at boot (index.ts) rather than imported: session-ownership loads the
// database, and this module sits in the import graph of DB-free tests.
let ownerLookup: (sessionId: string) => string | null = () => null;

export function setDesktopRunnerOwnerLookup(fn: (sessionId: string) => string | null): void {
  ownerLookup = fn;
}

/** Whether the session's machine is connected; null for sessions without a runner. */
export function desktopRunnerOnline(
  row: (Partial<RunnerRow> & { id: string }) | null | undefined,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
  ownerOf?: (sessionId: string) => string | null,
): boolean | null {
  const target = desktopRunnerTarget(row);
  if (!target || !row) return null;
  const owner = (ownerOf ?? ownerLookup)(row.id);
  return owner ? registry.getRunner(owner, target.machineId) !== null : false;
}

/**
 * Whether the session's machine is offline because its owner turned local
 * sessions off for this Hub; null for sessions without a runner.
 */
export function desktopRunnerLocalSessionsOff(
  row: (Partial<RunnerRow> & { id: string }) | null | undefined,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
  ownerOf?: (sessionId: string) => string | null,
): boolean | null {
  const target = desktopRunnerTarget(row);
  if (!target || !row) return null;
  const owner = (ownerOf ?? ownerLookup)(row.id);
  return owner ? desktopRunnerState(owner, target, registry).localSessionsOff === true : false;
}

/** The machine's connection and automation switch, as the turn policy needs them. */
export function desktopRunnerState(
  ownerUserId: string | null,
  target: DesktopRunnerTarget,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
): DesktopRunnerState {
  const info = ownerUserId ? registry.getRunner(ownerUserId, target.machineId) : null;
  return {
    online: info !== null,
    automatedTurnsAllowed: info?.automatedTurns !== false,
    // Optional call: callers that only check automation pass a partial registry.
    localSessionsOff:
      info === null &&
      !!ownerUserId &&
      registry.localSessionsTurnedOff?.(ownerUserId, target.machineId) === true,
  };
}

/**
 * Whether the machine can apply a restricted turn (`turn-access`): true or
 * false while it is connected, null while it is offline.
 */
export function desktopRunnerSupportsTurnAccess(
  ownerUserId: string | null,
  target: DesktopRunnerTarget,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
): boolean | null {
  const info = ownerUserId ? registry.getRunner(ownerUserId, target.machineId) : null;
  return info ? !!info.capabilities?.includes('turn-access') : null;
}

/**
 * The policy's answer for an automated turn on a desktop-run session, with
 * the machine's label. Null for sessions the Hub runs. For callers that act
 * on the answer themselves (pollers skip instead of holding).
 */
export function desktopAutomationCheck(
  row: Partial<RunnerRow> | null | undefined,
  ownerUserId: string | null,
  source: DesktopTurnSource,
  registry: DesktopRunnerRegistry = desktopRunnerRegistry,
): { decision: DesktopTurnDecision; machine: string } | null {
  const target = desktopRunnerTarget(row);
  if (!target) return null;
  return {
    decision: decideDesktopTurn({
      target,
      ownerUserId,
      actor: { kind: 'automation', source },
      runner: desktopRunnerState(ownerUserId, target, registry),
    }),
    machine: machineLabel(target),
  };
}

/** WebSocket event telling a user's clients that one of their machines came or went. */
export const DESKTOP_RUNNER_STATUS_EVENT = 'desktop_runner_status';

/**
 * Push `desktop_runner_status` to the machine owner's clients on connect and
 * disconnect, so open desktop-run sessions flip their offline state live.
 * The broadcast filter delivers it only to `ownerUserId`.
 */
export function attachDesktopRunnerStatusBroadcast(
  registry: DesktopRunnerRegistry,
  broadcast: (data: Record<string, unknown>) => void,
): () => void {
  const send = (
    info: { userId: string; machineId: string; machineName: string },
    online: boolean,
  ) =>
    broadcast({
      type: DESKTOP_RUNNER_STATUS_EVENT,
      ownerUserId: info.userId,
      machineId: info.machineId,
      machineName: info.machineName,
      online,
      localSessionsOff: !online && registry.localSessionsTurnedOff(info.userId, info.machineId),
    });
  const onConnect = (info: { userId: string; machineId: string; machineName: string }) =>
    send(info, true);
  const onDisconnect = (info: { userId: string; machineId: string; machineName: string }) =>
    send(info, registry.getRunner(info.userId, info.machineId) !== null);
  registry.on('connect', onConnect);
  registry.on('disconnect', onDisconnect);
  return () => {
    registry.off('connect', onConnect);
    registry.off('disconnect', onDisconnect);
  };
}

// Sessions whose Finalize hand-off is under way: the machine is pushing and
// the Hub is checking the branch out. Turns wait, so nothing lands on the
// laptop branch after the commit the Hub adopts.
const handoffsInFlight = new Set<string>();

/** Claim the hand-off for a session. False when one is already running. */
export function claimDesktopHandoff(sessionId: string): boolean {
  if (handoffsInFlight.has(sessionId)) return false;
  handoffsInFlight.add(sessionId);
  return true;
}

export function releaseDesktopHandoff(sessionId: string): void {
  handoffsInFlight.delete(sessionId);
}

export function desktopHandoffInFlight(sessionId: string): boolean {
  return handoffsInFlight.has(sessionId);
}

export const DESKTOP_HANDOFF_IN_FLIGHT_MESSAGE =
  'This session is being handed off to the Hub for Finalize. Wait for the hand-off to finish.';
