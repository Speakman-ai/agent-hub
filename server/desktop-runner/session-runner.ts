/**
 * Rules for desktop-run sessions: cloud sessions whose turns run in the
 * owner's desktop app instead of a CLI the Hub spawns.
 *
 * The session row carries the runner target (`runner_kind = 'desktop'` plus
 * the machine id). Only the owner's own messages reach the machine: the turn
 * runs under their local login, in their linked folder, so nothing else may
 * start work there. Pollers, epic and autonomous dispatch, kanban assign,
 * review automation, Finalize and other users are all refused here.
 */
import type { SessionRow } from '../types.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './registry.js';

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

/** Shown wherever an automated path tries to run or pick a desktop-run session. */
export function desktopRunAutomationRefusal(target: DesktopRunnerTarget, what: string): string {
  return `${what} cannot use this session: it runs on ${machineLabel(target)}, and only its owner can send it messages.`;
}

/** The parts of a chat message that say who or what sent it. */
export interface DesktopTurnSender {
  /** The signed-in user on the WebSocket that sent the message; null for server-side callers. */
  senderUserId: string | null;
  /**
   * The desktop machine the sending client says it is on (the Electron page
   * tags its chat WebSocket); null for plain browsers and mobile. The owner's
   * own client supplies it, so it stops accidental sends from the wrong
   * device, not a hostile owner: ownership is the security check.
   */
  senderMachineId?: string | null;
  /** True for a server-side caller with no WebSocket (pollers, dispatch, Finalize, REST). */
  fromServer: boolean;
  /** The message was queued while a turn ran; it passed this check when queued. */
  fromQueue: boolean;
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

function automationName(s: DesktopTurnSender): string | null {
  if (s.sessionPollerRun) return 'A session poller';
  if (s.epicManagerWake || s.epicManagerRuling) return 'The epic manager';
  if (s.fromAutonomousDispatch) return 'Autonomous dispatch';
  if (s.finalizeInternal) return 'Finalize';
  if (s.backgroundShellWake) return 'A background shell wake-up';
  if (s.autoResume) return 'Crash resume';
  if (s.autoContinuation) return 'A Hub continuation';
  if (s.skipUserMessagePersist) return 'An automated turn';
  return null;
}

/**
 * Why a message may not run on the session's desktop runner, or null when it
 * may. Queued messages were checked when they were queued.
 */
export function desktopTurnRefusal(
  target: DesktopRunnerTarget,
  ownerUserId: string | null,
  sender: DesktopTurnSender,
): string | null {
  const automation = automationName(sender);
  if (automation) return desktopRunAutomationRefusal(target, automation);
  if (sender.fromQueue) return null;
  if (sender.fromServer || !sender.senderUserId) {
    return desktopRunAutomationRefusal(target, 'An automated sender');
  }
  if (!ownerUserId || sender.senderUserId !== ownerUserId) {
    return `This session runs on ${machineLabel(target)}. Only its owner can send it messages.`;
  }
  if (sender.senderMachineId !== target.machineId) return desktopRunWrongMachineRefusal(target);
  return null;
}

/** Shown when the owner sends from a browser, phone or another machine. */
export function desktopRunWrongMachineRefusal(target: DesktopRunnerTarget): string {
  return `This session runs on ${machineLabel(target)}. Send messages from the desktop app there.`;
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
