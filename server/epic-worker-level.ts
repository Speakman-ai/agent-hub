/**
 * The Finalize level an epic worker runs at. Autonomous dispatch and the epic
 * manager's forward cards both start workers through `spawnEpicWorkerForCard`,
 * which reads the level from here; the Orchestrate launch route reports the
 * same levels so forward cards show what a worker will start as.
 */
import type { KanbanCardRow, KanbanEpicRow, KanbanPhaseRow, Project, Stmts } from './types.js';
import {
  assignedFinalizeAutomationLevel,
  type FinalizeAutomationLevel,
} from './finalize/automation.js';
import { resolveShouldAutoMerge, type GithubWorkflowLike } from './auto-merge.js';
import { isSpikeCard } from './epic-spec.js';

/** The epic row carrying the phase's run settings when a phase is dispatched. */
export function scopedDispatchEpic(
  epic: KanbanEpicRow,
  phase: KanbanPhaseRow | null,
): KanbanEpicRow {
  if (!phase) return epic;
  return {
    ...epic,
    autonomous_model: phase.autonomous_model,
    autonomous_send_it: phase.autonomous_send_it ?? 0,
    autonomous_max_concurrent: phase.autonomous_max_concurrent,
    autonomous_enabled_by: phase.autonomous_enabled_by ?? null,
  };
}

/**
 * The epic or phase whose run settings (cap, model, Auto Merge) govern a card:
 * its phase while that phase runs, else the epic.
 */
export function epicDispatchScope(
  epic: KanbanEpicRow,
  phase: KanbanPhaseRow | null,
): { phase: KanbanPhaseRow | null; dispatchEpic: KanbanEpicRow; running: boolean } {
  if (phase?.autonomous_running) {
    return { phase, dispatchEpic: scopedDispatchEpic(epic, phase), running: true };
  }
  return { phase: null, dispatchEpic: epic, running: !!epic.autonomous };
}

/**
 * Workers run at least Build and Push. The scope's Auto Merge setting, or the
 * project's auto-merge, makes it Auto Merge.
 */
export function epicWorkerFinalizeLevel(
  dispatchEpic: Pick<KanbanEpicRow, 'autonomous_send_it'>,
  projectWorkflow: GithubWorkflowLike | null | undefined,
): FinalizeAutomationLevel {
  if (dispatchEpic.autonomous_send_it) return 'merge';
  return assignedFinalizeAutomationLevel(resolveShouldAutoMerge(undefined, projectWorkflow));
}

/** A card's worker level, including spikes, which start at Build. */
export function epicCardWorkerLevel(
  card: Pick<KanbanCardRow, 'card_kind' | 'title'>,
  dispatchEpic: Pick<KanbanEpicRow, 'autonomous_send_it'>,
  projectWorkflow: GithubWorkflowLike | null | undefined,
): FinalizeAutomationLevel {
  if (isSpikeCard(card)) return 'manual';
  return epicWorkerFinalizeLevel(dispatchEpic, projectWorkflow);
}

/**
 * The level each card of the epic a session manages would start its worker
 * at, keyed by card id. Null when the session manages no epic.
 */
export function epicWorkerLevelsForManager(
  stmts: Partial<
    Pick<
      Stmts,
      'getEpicByManagerSession' | 'getKanbanCardsByEpic' | 'getKanbanPhase' | 'getKanbanBoardById'
    >
  >,
  sessionId: string,
  findProject: ((projectId: string) => Project | null | undefined) | undefined,
): Record<string, FinalizeAutomationLevel> | null {
  const epic = stmts.getEpicByManagerSession?.get(sessionId) as KanbanEpicRow | undefined;
  if (!epic) return null;
  const board = stmts.getKanbanBoardById?.get(epic.board_id) as
    | { project_id?: string | null }
    | undefined;
  const project = board?.project_id ? findProject?.(board.project_id) : null;
  const workflow = project?.githubWorkflow;
  const cards = (stmts.getKanbanCardsByEpic?.all(epic.id) ?? []) as KanbanCardRow[];
  const phases = new Map<string, KanbanPhaseRow | null>();
  const levels: Record<string, FinalizeAutomationLevel> = {};
  for (const card of cards) {
    let phase: KanbanPhaseRow | null = null;
    if (card.phase_id) {
      if (!phases.has(card.phase_id)) {
        phases.set(
          card.phase_id,
          (stmts.getKanbanPhase?.get(card.phase_id) as KanbanPhaseRow | undefined) ?? null,
        );
      }
      phase = phases.get(card.phase_id) ?? null;
    }
    levels[card.id] = epicCardWorkerLevel(
      card,
      epicDispatchScope(epic, phase).dispatchEpic,
      workflow,
    );
  }
  return levels;
}
