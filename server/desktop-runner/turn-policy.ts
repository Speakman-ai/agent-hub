/**
 * Who may start a turn on a desktop-run session.
 *
 * A turn runs on the owner's machine, under their local CLI login, in their
 * linked folder. It may start when it comes from the owner, or from
 * automation acting for the owner on that session:
 *
 * - `mode`: a session mode the owner chose (`sessions.session_mode_set_by`, `modeActingFor`).
 * - `poller`: a session poller (`actingForUserId` = `session_pollers.created_by`).
 * - `epic-manager`: an epic manager wake-up or ruling for an epic the owner
 *   started (`actingForUserId` = `kanban_epics.autonomous_enabled_by`).
 * - `phase-dispatch`: autonomous phase dispatch of such an epic (same field).
 * - `finalize-automation` / `reviewer`: Finalize and review automation: who
 *   started the run (`finalize_runs.triggered_by_user_id`), or for a run
 *   automation started, who set the level (`sessions.finalize_automation_set_by`).
 *   See `finalizeAutomationActingFor`.
 * - `hub-relay`: a follow-up the owner's hub assistant sends to a session it
 *   relayed from one of their channels (`actingForUserId` = the relay owner,
 *   `hub_relay_sessions.owner_user_id`).
 * - `approval-answer`: the answer to a request the session's own agent made
 *   (`actingForUserId` = the session owner, whose machine ran the asking turn).
 *
 * The caller resolves `actingForUserId` from what it stored when the
 * automation was set up. When it cannot (null), the turn is refused: the Hub
 * never assumes automation belongs to the owner.
 *
 * Messages the owner types may come from any of their devices: the desktop
 * app on that machine or another one, the web app or mobile. The turn runs on
 * the session's machine either way. While that machine is offline the message
 * is queued for its reconnect, unless the owner turned local sessions off for
 * this Hub in the desktop app there.
 */
import {
  DESKTOP_TURN_SOURCE_KINDS,
  type DesktopTurnSourceKind,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DesktopRunnerTarget } from './session-runner.js';

export { DESKTOP_TURN_SOURCE_KINDS, type DesktopTurnSourceKind };

/** What started an automated turn, and the user it acts for. */
export interface DesktopTurnSource {
  kind: DesktopTurnSourceKind;
  /** The user who set the automation up; null when the Hub cannot tell. */
  actingForUserId: string | null;
  /** The poller, epic, mode or Finalize run behind the turn, for the record. */
  ref?: string | null;
}

const SOURCE_LABELS: Record<DesktopTurnSourceKind, string> = {
  mode: 'The session mode',
  poller: 'A session poller',
  'epic-manager': 'The epic manager',
  'phase-dispatch': 'Epic phase dispatch',
  'finalize-automation': 'Finalize automation',
  reviewer: 'Review automation',
  'hub-relay': "The user's hub assistant",
  'approval-answer': 'The answer to an approval request',
};

export function desktopTurnSourceLabel(kind: DesktopTurnSourceKind): string {
  return SOURCE_LABELS[kind];
}

export function isDesktopTurnSourceKind(v: unknown): v is DesktopTurnSourceKind {
  return typeof v === 'string' && (DESKTOP_TURN_SOURCE_KINDS as readonly string[]).includes(v);
}

/** The sender of one turn, as the policy sees it. */
export type DesktopTurnActor =
  /** A message a signed-in person sent from a client. */
  | { kind: 'person'; userId: string; machineId: string | null }
  /** Automation that named its source. */
  | { kind: 'automation'; source: DesktopTurnSource }
  /**
   * A server-side sender with no named source (crash resume, Hub-side
   * continuations, background shell wakes, REST injects). `what` names it
   * in the refusal.
   */
  | { kind: 'unattributed'; what: string };

export interface DesktopRunnerState {
  online: boolean;
  /** The machine's switch for automated turns on this Hub. */
  automatedTurnsAllowed: boolean;
  /** Offline because its user turned "Allow local sessions" off for this Hub. */
  localSessionsOff?: boolean;
}

export type DesktopTurnRefusalCode =
  | 'not_owner'
  | 'local_sessions_off'
  | 'unattributed'
  | 'not_owners_automation'
  | 'automation_off';

export type DesktopTurnDecision =
  | { action: 'allow' }
  | { action: 'hold'; message: string }
  /** A typed message for an offline machine: keep it in the session's queue until it reconnects. */
  | { action: 'queue'; message: string }
  | { action: 'refuse'; code: DesktopTurnRefusalCode; message: string };

export function machineLabelOf(target: DesktopRunnerTarget): string {
  return target.machineName?.trim() || target.machineId;
}

/** Shown under the composer and on a message queued for an offline machine. */
export function desktopMachineOfflineQueueMessage(machine: string): string {
  return `${machine} is offline. Your message will be sent when it reconnects.`;
}

/** Refusal for a message to a machine whose user turned local sessions off for this Hub. */
export function desktopLocalSessionsOffMessage(machine: string): string {
  return `This session runs on ${machine}, and local sessions for this Hub are turned off in the desktop app there. Turn them on to send messages.`;
}

export function decideDesktopTurn(args: {
  target: DesktopRunnerTarget;
  ownerUserId: string | null;
  actor: DesktopTurnActor;
  runner: DesktopRunnerState;
}): DesktopTurnDecision {
  const { target, ownerUserId, actor, runner } = args;
  const machine = machineLabelOf(target);
  if (actor.kind === 'person') {
    if (!ownerUserId || actor.userId !== ownerUserId) {
      return {
        action: 'refuse',
        code: 'not_owner',
        message: `This session runs on ${machine}. Only its owner can send it messages.`,
      };
    }
    if (runner.online) return { action: 'allow' };
    if (runner.localSessionsOff) {
      return {
        action: 'refuse',
        code: 'local_sessions_off',
        message: desktopLocalSessionsOffMessage(machine),
      };
    }
    return { action: 'queue', message: desktopMachineOfflineQueueMessage(machine) };
  }
  if (actor.kind === 'unattributed') {
    return {
      action: 'refuse',
      code: 'unattributed',
      message: `${actor.what} cannot start a turn on this session: it runs on ${machine}, and the Hub cannot tell that its owner set it up.`,
    };
  }
  const { source } = actor;
  const label = desktopTurnSourceLabel(source.kind);
  if (!source.actingForUserId) {
    return {
      action: 'refuse',
      code: 'unattributed',
      message: `${label} cannot start a turn on this session: it runs on ${machine}, and the Hub cannot tell that its owner set it up.`,
    };
  }
  if (!ownerUserId || source.actingForUserId !== ownerUserId) {
    return {
      action: 'refuse',
      code: 'not_owners_automation',
      message: `${label} cannot start a turn on this session: it runs on ${machine}, and someone other than its owner set it up.`,
    };
  }
  if (!runner.online && runner.localSessionsOff) {
    return {
      action: 'refuse',
      code: 'local_sessions_off',
      message: `${label} did not run: local sessions for this Hub are turned off in the desktop app on ${machine}.`,
    };
  }
  if (!runner.online) {
    return {
      action: 'hold',
      message: `Waiting for ${machine}: ${label.charAt(0).toLowerCase()}${label.slice(1)} will run when it reconnects.`,
    };
  }
  if (!runner.automatedTurnsAllowed) {
    return {
      action: 'refuse',
      code: 'automation_off',
      message: `${label} did not run: automated turns are turned off in the desktop app on ${machine}.`,
    };
  }
  return { action: 'allow' };
}

interface EpicAutomationStmts {
  getKanbanEpic: { get(id: string): unknown };
  getKanbanPhase?: { get(id: string): unknown };
  getKanbanPhasesByEpic?: { all(epicId: string): unknown[] };
}

/**
 * Who started an epic's automation: the phase's `autonomous_enabled_by`
 * (who pressed Start on it), else the epic's. Null when neither is recorded.
 */
export function epicAutomationStartedBy(
  stmts: EpicAutomationStmts,
  ref: { epicId?: string | null; phaseId?: string | null },
): string | null {
  const enabledBy = (row: unknown): string | null => {
    const v = (row as { autonomous_enabled_by?: unknown } | undefined)?.autonomous_enabled_by;
    return typeof v === 'string' && v ? v : null;
  };
  try {
    const fromPhase =
      ref.phaseId && stmts.getKanbanPhase ? enabledBy(stmts.getKanbanPhase.get(ref.phaseId)) : null;
    if (fromPhase) return fromPhase;
    return ref.epicId ? enabledBy(stmts.getKanbanEpic.get(ref.epicId)) : null;
  } catch {
    return null;
  }
}

/**
 * Who the epic manager's wake-ups act for: whoever pressed Start on a phase
 * that is running (starting the epic from an Epic mode session records it
 * there), else whoever started the epic, else the last phase someone started
 * (a phase that just completed). Null when none is recorded.
 */
export function epicManagerActingFor(stmts: EpicAutomationStmts, epicId: string): string | null {
  type Phase = { autonomous_enabled_by?: unknown; autonomous_running?: unknown };
  const by = (p: Phase): string | null =>
    typeof p.autonomous_enabled_by === 'string' && p.autonomous_enabled_by
      ? p.autonomous_enabled_by
      : null;
  let phases: Phase[] = [];
  try {
    phases = (stmts.getKanbanPhasesByEpic?.all(epicId) ?? []) as Phase[];
  } catch {
    phases = [];
  }
  const running = phases.find((p) => Number(p.autonomous_running) === 1 && by(p));
  if (running) return by(running);
  const fromEpic = epicAutomationStartedBy(stmts, { epicId });
  if (fromEpic) return fromEpic;
  const started = [...phases].reverse().find((p) => by(p));
  return started ? by(started) : null;
}

/** The id stored for a Finalize run nobody started by hand. */
const AUTOMATION_TRIGGER = 'automation';

/**
 * Who a Finalize fix turn acts for: the person who started the run, or for
 * a run automation started, who set the session's automation level.
 */
export function finalizeAutomationActingFor(
  session: { finalize_automation_set_by?: string | null } | null | undefined,
  run: { triggered_by_user_id?: string | null } | null | undefined,
): string | null {
  const trigger = run?.triggered_by_user_id;
  if (trigger && trigger !== AUTOMATION_TRIGGER) return trigger;
  return session?.finalize_automation_set_by || null;
}

/**
 * Who set the session's Finalize level, for automation that starts a run.
 * The level recorded through the session PATCH wins. A dispatched epic
 * worker's level is a system default; it counts as set by whoever started
 * the epic (or the phase running the worker's card). Null when unknown.
 */
export function finalizeLevelSetBy(
  stmts: EpicAutomationStmts & { getKanbanCardBySession?: { get(id: string): unknown } },
  session: {
    id: string;
    finalize_automation_set_by?: string | null;
    linked_epic_id?: string | null;
  },
): string | null {
  if (session.finalize_automation_set_by) return session.finalize_automation_set_by;
  if (!session.linked_epic_id) return null;
  let phaseId: string | null = null;
  try {
    const card = stmts.getKanbanCardBySession?.get(session.id) as
      | { phase_id?: string | null; epic_id?: string | null }
      | undefined;
    if (card?.epic_id === session.linked_epic_id) phaseId = card.phase_id ?? null;
  } catch {
    phaseId = null;
  }
  return epicAutomationStartedBy(stmts, { epicId: session.linked_epic_id, phaseId });
}

/** Who chose the session's mode, for turns the mode starts. */
export function modeActingFor(
  session: { session_mode_set_by?: string | null } | null | undefined,
): string | null {
  return session?.session_mode_set_by || null;
}

/** Read a queued turn's stored source back as `_desktopTurnSource`. */
export function queuedDesktopTurnSource(raw: string | null | undefined): {
  _desktopTurnSource?: DesktopTurnSource;
} {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as Partial<DesktopTurnSource>;
    if (!isDesktopTurnSourceKind(v.kind)) return {};
    return {
      _desktopTurnSource: {
        kind: v.kind,
        actingForUserId: typeof v.actingForUserId === 'string' ? v.actingForUserId : null,
        ref: typeof v.ref === 'string' ? v.ref : null,
      },
    };
  } catch {
    return {};
  }
}
