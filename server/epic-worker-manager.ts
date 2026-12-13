/**
 * Which epic manager, if any, answers for a worker session. Kept apart from
 * `epic-manager.ts` so the needs-input computation and the Finalize
 * orchestrator can ask without importing the manager itself.
 */
import type { KanbanCardRow, KanbanEpicRow, KanbanPhaseRow, SessionRow, Stmts } from './types.js';
import { sessionHostsSpawnedWorkers } from './session-mode.js';

type EpicLookupStmts = Pick<
  Stmts,
  'getKanbanCardBySession' | 'getKanbanEpic' | 'getSession' | 'getKanbanPhasesByEpic'
>;

/** Whether an epic is running: the epic itself, or any of its phases. */
export function epicIsRunning(
  stmts: Pick<Stmts, 'getKanbanPhasesByEpic'>,
  epic: Pick<KanbanEpicRow, 'id' | 'autonomous'>,
): boolean {
  if (epic.autonomous) return true;
  const phases = (stmts.getKanbanPhasesByEpic?.all(epic.id) as KanbanPhaseRow[] | undefined) ?? [];
  return phases.some((p) => p.autonomous_running);
}

/** The live session linked as the epic's manager, if any. */
export function liveEpicManager(
  stmts: Pick<Stmts, 'getSession'>,
  epic: Pick<KanbanEpicRow, 'manager_session_id'>,
): SessionRow | null {
  const id = epic.manager_session_id;
  if (!id) return null;
  const session = stmts.getSession.get(id) as SessionRow | undefined;
  if (!session || session.deleted_at || !sessionHostsSpawnedWorkers(session)) return null;
  return session;
}

/**
 * The epic and live manager a worker session belongs to, running or paused,
 * or null. Used to let the manager talk to its workers.
 */
export function epicManagerForWorker(
  stmts: EpicLookupStmts,
  workerSessionId: string,
): { epic: KanbanEpicRow; card: KanbanCardRow; manager: SessionRow } | null {
  try {
    const card = stmts.getKanbanCardBySession.get(workerSessionId) as KanbanCardRow | undefined;
    if (!card?.epic_id) return null;
    const epic = stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined;
    if (!epic) return null;
    const manager = liveEpicManager(stmts, epic);
    if (!manager || manager.id === workerSessionId) return null;
    return { epic, card, manager };
  } catch {
    return null;
  }
}

/**
 * The running epic whose live manager handles this worker's outcomes, or
 * null. A paused epic drops the manager's wakes, so it does not count.
 */
export function runningEpicManagerForWorker(
  stmts: EpicLookupStmts,
  workerSessionId: string,
): { epic: KanbanEpicRow; card: KanbanCardRow; manager: SessionRow } | null {
  const found = epicManagerForWorker(stmts, workerSessionId);
  if (!found) return null;
  try {
    return epicIsRunning(stmts, found.epic) ? found : null;
  } catch {
    return null;
  }
}
