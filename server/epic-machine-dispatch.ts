/**
 * Epic workers on the epic starter's machine: the board-side bookkeeping
 * around `desktop-runner/epic-run-target.ts`.
 *
 * - `machineDispatchGate` answers whether a worker may start on the epic's
 *   machine now (used by the tick before offering cards and by the worker
 *   start inside its claim).
 * - Waits are written where people look: `kanban_epics.run_target_wait` for
 *   the epic page and `kanban_cards.machine_wait` for the card.
 * - `noteDesktopWorkerTurnEnded` marks a laptop worker whose work is done but
 *   whose Finalize automation cannot start itself, using the same check
 *   Finalize kickoff uses, so the mark stops appearing once that opens up.
 */
import type { KanbanCardRow, KanbanEpicRow, SessionRow, Stmts } from './types.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './desktop-runner/registry.js';
import { desktopRunnerTarget, machineLabel } from './desktop-runner/session-runner.js';
import {
  epicAutomationStartedBy,
  type DesktopTurnSourceKind,
} from './desktop-runner/turn-policy.js';
import {
  checkMachineDispatch,
  disconnectedWorkerReason,
  epicRunTarget,
  finalizeWaitReason,
  workerSessionCapFor,
  type MachineDispatchCheck,
} from './desktop-runner/epic-run-target.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoStartFinalize,
} from './finalize/automation.js';
import { countMembershipsForUser } from './memberships-store.js';
import { isLocalBundledServer } from './auth.js';
import { isSpikeSession } from './epic-spec.js';

export type EpicMachineStmts = Pick<
  Stmts,
  | 'getKanbanEpic'
  | 'getKanbanPhase'
  | 'getKanbanCard'
  | 'getSession'
  | 'getKanbanColumns'
  | 'setEpicRunTargetWait'
  | 'setKanbanCardMachineWait'
  | 'clearKanbanCardMachineWaitsForEpic'
  | 'listActiveDesktopWorkersOnMachine'
> &
  Partial<Pick<Stmts, 'setKanbanCardMachineWaitOwner'>>;

/**
 * Whether a turn is the worker's own work, which takes, frees and marks its
 * machine slot. Finalize's turns on the worker (review, fixes) are not: they
 * run whatever the cap says, and leave the card's Finalize wait alone, so
 * Finalize can always reach its hand-off.
 */
export function isWorkerSlotTurn(source: DesktopTurnSourceKind | null): boolean {
  return source !== 'finalize-automation' && source !== 'reviewer';
}

/** Whether a user still belongs to an organization on this Hub. */
export function userIsMember(userId: string): boolean {
  if (isLocalBundledServer()) return true;
  try {
    return countMembershipsForUser(userId) > 0;
  } catch {
    // No orgs database (tests, early boot): membership cannot be judged.
    return true;
  }
}

export interface MachineGateDeps {
  stmts: EpicMachineStmts;
  registry?: DesktopRunnerRegistry;
  hubCap?: number | null;
  isMember?: (userId: string) => boolean;
}

/**
 * The machine check for starting one of this epic's workers, or null when the
 * epic runs its workers in the cloud.
 */
export function machineDispatchGate(
  deps: MachineGateDeps,
  args: {
    epic: KanbanEpicRow;
    phaseId: string | null;
    ownerUserId: string | null;
    projectId: string;
    workflowProject: boolean;
    needsTurnAccess?: boolean;
    /** Who starts this worker; defaults to whoever started the epic. */
    starterUserId?: string | null;
  },
): MachineDispatchCheck | null {
  const target = epicRunTarget(args.epic);
  if (!target) return null;
  const registry = deps.registry ?? desktopRunnerRegistry;
  const starterUserId =
    args.starterUserId ??
    epicAutomationStartedBy(deps.stmts, {
      epicId: args.epic.id,
      phaseId: args.phaseId,
    });
  const active = deps.stmts.listActiveDesktopWorkersOnMachine.all(
    target.machineId,
    target.userId,
  ) as unknown[];
  return checkMachineDispatch({
    target,
    starterUserId,
    ownerUserId: args.ownerUserId,
    starterIsMember: (deps.isMember ?? userIsMember)(target.userId),
    runner: registry.getRunner(target.userId, target.machineId),
    projectId: args.projectId,
    workflowProject: args.workflowProject,
    needsTurnAccess: args.needsTurnAccess ?? false,
    activeWorkers: active.length,
    hubCap: deps.hubCap,
  });
}

/**
 * Record why dispatch to the epic's machine waits, on the epic and on the
 * cards that would have started. True when the epic's reason changed.
 */
export function recordEpicMachineWait(
  stmts: Pick<EpicMachineStmts, 'setEpicRunTargetWait' | 'setKanbanCardMachineWait'> &
    Partial<Pick<Stmts, 'setKanbanCardMachineWaitOwner'>>,
  epicId: string,
  cardIds: string[],
  reason: string,
  machine: MachineWaitOwner | null = null,
): boolean {
  for (const cardId of cardIds) {
    stmts.setKanbanCardMachineWait.run(reason, 'dispatch', cardId);
    recordCardMachineWaitOwner(stmts, cardId, machine);
  }
  return stmts.setEpicRunTargetWait.run(reason, epicId, reason).changes > 0;
}

/** The machine a card's wait names and its owner. */
export interface MachineWaitOwner {
  userId: string | null;
  machineId: string;
  machineName: string | null;
}

function recordCardMachineWaitOwner(
  stmts: Partial<Pick<Stmts, 'setKanbanCardMachineWaitOwner'>>,
  cardId: string,
  machine: MachineWaitOwner | null,
): void {
  stmts.setKanbanCardMachineWaitOwner?.run(
    machine?.userId ?? null,
    machine?.machineId ?? null,
    machine?.machineName ?? null,
    cardId,
  );
}

/** Dispatch to the machine is moving again: drop the epic's and waiting cards' reasons. */
export function clearEpicMachineWait(
  stmts: Pick<EpicMachineStmts, 'setEpicRunTargetWait' | 'clearKanbanCardMachineWaitsForEpic'>,
  epicId: string,
): boolean {
  const cards = stmts.clearKanbanCardMachineWaitsForEpic.run(epicId).changes;
  const epic = stmts.setEpicRunTargetWait.run(null, epicId, null).changes;
  return cards + epic > 0;
}

export type DesktopWorkerTurnOutcome =
  | { status: 'completed' }
  | { status: 'cancelled' }
  | { status: 'failed'; disconnected: boolean };

/**
 * A turn ended on a desktop-run session. For an epic worker whose card is
 * still In Progress, say what the card waits for: Finalize, when the worker's
 * level leaves it to a person (automation starts it on the machine otherwise;
 * spike sessions never ship, so they never wait for it), or the
 * machine, when it disconnected mid-turn. Returns the card and its new wait
 * (null when cleared), or null when the session is not such a worker.
 */
export function noteDesktopWorkerTurnEnded(
  stmts: Pick<
    EpicMachineStmts,
    'getSession' | 'getKanbanCard' | 'getKanbanColumns' | 'setKanbanCardMachineWait'
  > &
    Pick<Stmts, 'getKanbanCardBySession'> &
    Partial<Pick<Stmts, 'getKanbanEpic' | 'setKanbanCardMachineWaitOwner'>>,
  sessionId: string,
  outcome: DesktopWorkerTurnOutcome,
  source: DesktopTurnSourceKind | null,
): { card: KanbanCardRow; wait: string | null } | null {
  if (!isWorkerSlotTurn(source)) return null;
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const target = desktopRunnerTarget(session);
  const cardId = session?.worker_card_id;
  if (!session || !target || !cardId || session.deleted_at) return null;
  const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
  if (!card || card.session_id !== sessionId || !card.epic_id) return null;
  const epic = stmts.getKanbanEpic?.get(card.epic_id) as KanbanEpicRow | undefined;
  const columns = epic
    ? (stmts.getKanbanColumns.all(epic.board_id) as Array<{ id: string; name: string }>)
    : [];
  const column = columns
    .find((c) => c.id === card.column_id)
    ?.name.trim()
    .toLowerCase();
  if (column !== 'in progress') return null;
  let wait: string | null = null;
  let kind: 'disconnected' | 'finalize' | null = null;
  if (outcome.status === 'failed' && outcome.disconnected) {
    wait = disconnectedWorkerReason(machineLabel(target));
    kind = 'disconnected';
  } else if (
    outcome.status === 'completed' &&
    !shouldAutoStartFinalize(resolveSessionFinalizeAutomation(session)) &&
    // Spike sessions never ship, so Finalize is not something they wait for.
    !isSpikeSession(stmts, session, card)
  ) {
    wait = finalizeWaitReason(machineLabel(target));
    kind = 'finalize';
  }
  if (outcome.status === 'cancelled' && card.machine_wait == null) return null;
  stmts.setKanbanCardMachineWait.run(wait, kind, card.id);
  recordCardMachineWaitOwner(
    stmts,
    card.id,
    wait
      ? {
          userId: session.owner_user_id ?? null,
          machineId: target.machineId,
          machineName: target.machineName ?? null,
        }
      : null,
  );
  return { card, wait };
}

/**
 * A turn is starting on a desktop-run session. An epic worker's card stops
 * waiting (it was done, or its machine had dropped) and its worker counts
 * against the machine's cap again while the turn runs. Returns the card when
 * a wait was cleared.
 */
export type DesktopWorkerTurnReservation =
  /** Not an epic worker with a wait: nothing to reserve. */
  | { ok: true; card: null; restore: null }
  /** The worker holds a slot for this turn; `restore` hands it back if the turn never starts. */
  | { ok: true; card: KanbanCardRow; restore: (() => void) | null }
  /** The worker finished and gave its slot back, and the machine is full. */
  | { ok: false; reason: string };

/**
 * Check the machine cap and take the slot in one synchronous step, right
 * before the turn is handed to the machine. Nothing can run between the
 * check and the write, so two resumes (or a resume and a dispatch) cannot
 * both take the last slot.
 */
export function noteDesktopWorkerTurnStarting(
  deps: Pick<MachineGateDeps, 'stmts' | 'registry' | 'hubCap'>,
  sessionId: string,
  source: DesktopTurnSourceKind | null,
): DesktopWorkerTurnReservation {
  const { stmts } = deps;
  const none = { ok: true as const, card: null, restore: null };
  if (!isWorkerSlotTurn(source)) return none;
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const cardId = session?.worker_card_id;
  if (!session || !desktopRunnerTarget(session) || !cardId) return none;
  const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
  if (!card || card.session_id !== sessionId || card.machine_wait == null) return none;
  const refusal = desktopWorkerResumeRefusal(deps, sessionId, source);
  if (refusal) return { ok: false, reason: refusal };
  clearCardMachineWait(stmts, card.id);
  const released = card.machine_wait_kind === 'finalize';
  const restore = released
    ? () => {
        const now = stmts.getKanbanCard.get(card.id) as KanbanCardRow | undefined;
        if (!now || now.session_id !== sessionId || now.machine_wait != null) return;
        stmts.setKanbanCardMachineWait.run(card.machine_wait, card.machine_wait_kind, card.id);
        recordCardMachineWaitOwner(
          stmts,
          card.id,
          card.machine_wait_machine_id
            ? {
                userId: card.machine_wait_user_id ?? null,
                machineId: card.machine_wait_machine_id,
                machineName: card.machine_wait_machine_name ?? null,
              }
            : null,
        );
      }
    : null;
  return { ok: true, card, restore };
}

/**
 * Why a turn may not start now on an epic worker that finished on its machine
 * and gave its slot back, or null. Such a worker takes a slot again when it
 * resumes, so it waits while the machine is at its worker cap; any other turn
 * (a running worker, one whose machine dropped, or a Finalize turn) may run.
 */
export function desktopWorkerResumeRefusal(
  deps: Pick<MachineGateDeps, 'stmts' | 'registry' | 'hubCap'>,
  sessionId: string,
  source: DesktopTurnSourceKind | null,
): string | null {
  if (!isWorkerSlotTurn(source)) return null;
  const { stmts } = deps;
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const target = desktopRunnerTarget(session);
  const cardId = session?.worker_card_id;
  if (!session || !target || !cardId || !session.owner_user_id) return null;
  const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
  if (!card || card.session_id !== sessionId || card.machine_wait_kind !== 'finalize') return null;
  const registry = deps.registry ?? desktopRunnerRegistry;
  const cap = workerSessionCapFor(
    registry.getRunner(session.owner_user_id, target.machineId),
    deps.hubCap,
  );
  const active = (
    stmts.listActiveDesktopWorkersOnMachine.all(target.machineId, session.owner_user_id) as Array<{
      session_id: string;
    }>
  ).filter((w) => w.session_id !== sessionId).length;
  if (active < cap) return null;
  const machine = machineLabel(target);
  return `${machine} is running ${cap} epic worker session${cap === 1 ? '' : 's'}, its limit. This worker gave its slot back when it finished; continue it once one of them finishes, or press Finalize to hand its work to the Hub.`;
}

/** Drop a card's machine wait (its worker started, or Finalize took the work over). */
export function clearCardMachineWait(
  stmts: Pick<EpicMachineStmts, 'setKanbanCardMachineWait'> &
    Partial<Pick<Stmts, 'setKanbanCardMachineWaitOwner'>>,
  cardId: string,
): void {
  stmts.setKanbanCardMachineWait.run(null, null, cardId);
  recordCardMachineWaitOwner(stmts, cardId, null);
}
