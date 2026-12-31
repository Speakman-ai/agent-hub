/** The epic of a launch: how far it is, and what holds its later phases. */
import { epicIsRunning, liveEpicManager } from './epic-worker-manager.js';
import { getEpicManager } from './epic-manager.js';
import { hasHoldLabel } from './epic-manager-events.js';
import { getStmts } from './db.js';
import { isColumnCancelled, isColumnDone } from './kanban-blockers.js';
import type { LaunchRunRow } from './launch-run-schema.js';
import { getLaunchRun } from './launch-run-store.js';
import { fail, wait, type Outcome } from './launch-run-types.js';
import { registerAutomaticWorkCheck } from './project-autonomy.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import { LAUNCH_STEPS } from '../shared/utils/launchRun.js';
import type { KanbanCardRow, KanbanColumnRow, KanbanEpicRow, KanbanPhaseRow } from './types.js';

export interface EpicProgress {
  epic: KanbanEpicRow;
  running: boolean;
  /** Phases from the first on in which every ticket is done or cancelled. */
  phasesOver: number;
  /** A ticket of the epic is neither done nor cancelled. */
  open: KanbanCardRow[];
  done: number;
  total: number;
}

export function epicProgress(epicId: string | null): EpicProgress | null {
  const stmts = getStmts();
  const epic = epicId ? (stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined) : undefined;
  if (!epic) return null;
  const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
  const name = new Map(columns.map((c) => [c.id, c.name]));
  const cards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
  const isDone = (c: KanbanCardRow) => isColumnDone(name.get(c.column_id));
  const isCancelled = (c: KanbanCardRow) => isColumnCancelled(name.get(c.column_id));
  const open = cards.filter((c) => !isDone(c) && !isCancelled(c));
  const phases = stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[];
  const first = phases.findIndex((p) => open.some((c) => c.phase_id === p.id));
  return {
    epic,
    open,
    running: epicIsRunning(stmts, epic),
    phasesOver: first === -1 ? phases.length : first,
    done: cards.filter(isDone).length,
    total: cards.filter((c) => !isCancelled(c)).length,
  };
}

export const epicGone = (epicId: string | null): Outcome =>
  fail('epic_gone', `gone:${epicId}`, null, { final: true });

/** What an epic that is not finished waits for. */
export function epicWait(progress: EpicProgress): Outcome {
  const { epic, open, running, done, total } = progress;
  const stmts = getStmts();
  const manager = liveEpicManager(stmts, epic);
  const sessions = [
    ...open.flatMap((c) =>
      c.session_id ? [{ sessionId: c.session_id, what: `the ticket "${c.title}"` }] : [],
    ),
    ...(manager ? [{ sessionId: manager.id, what: 'managing the epic' }] : []),
  ];
  for (const { sessionId, what } of sessions) {
    const needs = computeSessionNeedsInput(stmts, sessionId);
    if (!needs) continue;
    return wait('session_needs_person', {
      detail: `The session for ${what} waits: ${needs.replace(/_/g, ' ')}.`,
      about: `${sessionId}:${needs}`,
      links: { sessionId },
    });
  }
  if (!running) return wait('epic_stopped', { detail: `${done} of ${total} tickets are done.` });
  const held = open.find((c) => hasHoldLabel(c.labels) || getEpicManager()?.isHeld(c.id));
  if (held) return wait('ticket_on_hold', { detail: `"${held.title}"`, about: held.id });
  return wait('epic_building', { detail: `${done} of ${total} tickets are done.` });
}

/** The refusal the tickets of later phases get while the setups are under way. */
export const LAUNCH_SETUP_HOLD = 'launch_setup';

/**
 * Whether the rest of the epic waits for the setups, so that it is built with checks and
 * QA. Read from the board, because the next phase would start before the launch looks.
 */
export function launchHoldsEpic(run: LaunchRunRow | null, epicId: string): boolean {
  if (!run || run.epic_id !== epicId || run.state === 'done') return false;
  if (LAUNCH_STEPS.indexOf(run.step) >= LAUNCH_STEPS.indexOf('build')) return false;
  const progress = epicProgress(epicId);
  return !!progress && progress.open.length > 0 && progress.phasesOver >= run.setup_after_phases;
}

registerAutomaticWorkCheck(
  LAUNCH_SETUP_HOLD,
  (project, _kind, { epicId }) =>
    epicId && launchHoldsEpic(getLaunchRun(project.id), epicId) ? LAUNCH_SETUP_HOLD : null,
  (_project, reason) =>
    reason === LAUNCH_SETUP_HOLD
      ? 'The rest of the launch epic waits until the checks, the dev server and QA are set up. It goes on by itself.'
      : null,
);
