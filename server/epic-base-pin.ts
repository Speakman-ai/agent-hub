/**
 * Changing an epic's target branch applies to workers started afterwards.
 * Workers already running were cut from the old base, and their Finalize
 * resolves the base through the card's epic, so without a pin they would
 * rebase onto and open their PR against the new branch. This writes the old
 * base onto each running worker session that has no target of its own.
 */
import { parsePrBaseBranchInput } from './kanban-pr-base.js';
import type { KanbanCardRow, KanbanEpicRow, SessionRow, Stmts } from './types.js';

export type EpicBasePinStmts = Pick<
  Stmts,
  'getKanbanCardsByEpic' | 'getKanbanColumns' | 'getSession' | 'pinSessionPrBaseBranch'
>;

function trimmed(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

/** Sessions of the epic's cards that are not Done and follow the epic's base. */
export function epicWorkersFollowingEpicBase(
  stmts: Omit<EpicBasePinStmts, 'pinSessionPrBaseBranch'>,
  epic: Pick<KanbanEpicRow, 'id' | 'board_id'>,
): string[] {
  const columns = stmts.getKanbanColumns.all(epic.board_id) as Array<{ id: string; name: string }>;
  const doneIds = new Set(
    columns.filter((c) => c.name.trim().toLowerCase() === 'done').map((c) => c.id),
  );
  const cards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
  const out: string[] = [];
  for (const card of cards) {
    if (!card.session_id || doneIds.has(card.column_id) || trimmed(card.pr_base_branch)) continue;
    const session = stmts.getSession.get(card.session_id) as SessionRow | undefined;
    if (!session || session.deleted_at || trimmed(session.pr_base_branch)) continue;
    out.push(session.id);
  }
  return out;
}

/**
 * Pin `previousBase` on the epic's running workers. `previousBase` is the
 * epic's old target, or the repo default when it had none; null pins nothing.
 * Returns the pinned session ids.
 */
export function pinEpicWorkersToPreviousBase(
  stmts: EpicBasePinStmts,
  epic: Pick<KanbanEpicRow, 'id' | 'board_id'>,
  previousBase: string | null,
): string[] {
  const base = trimmed(previousBase);
  if (!base) return [];
  const pinned: string[] = [];
  for (const sessionId of epicWorkersFollowingEpicBase(stmts, epic)) {
    if (stmts.pinSessionPrBaseBranch.run(base, sessionId).changes > 0) pinned.push(sessionId);
  }
  return pinned;
}

/**
 * Whether an epic update would move running workers off the repo default
 * branch: the epic has no target now, the request sets one, and some worker
 * follows the epic. Only then is the default branch looked up.
 */
export function needsDefaultBaseForPinning(
  stmts: Omit<EpicBasePinStmts, 'pinSessionPrBaseBranch'> & Pick<Stmts, 'getKanbanEpic'>,
  epicId: string,
  rawNextBase: unknown,
): boolean {
  if (rawNextBase === undefined) return false;
  const parsed = parsePrBaseBranchInput(rawNextBase);
  if (!parsed.ok || !parsed.value) return false;
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
  if (!epic || trimmed(epic.pr_base_branch)) return false;
  return epicWorkersFollowingEpicBase(stmts, epic).length > 0;
}
