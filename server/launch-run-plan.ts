/**
 * The planning step of a launch: an Epic mode session that nobody answers writes the
 * epic, and Agent Hub decides from the board whether it can be built.
 *
 * A turn that asks a person something ends the attempt, as with unattended setups. The
 * end of a turn is stored on the step before anything is made of it, so a restart in
 * between loses nothing. A later attempt gets the epic of the one before to finish, and
 * {@link launchEpicRefusal} keeps the session from making a second one.
 */
import { v4 as uuidv4 } from 'uuid';
import { currentDbHandle, getStmts } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { loadBoardBlockers, isColumnNotStarted } from './kanban-blockers.js';
import { deliversLaunchItem, launchItemMark, type LaunchPlanContext } from './launch-plan-items.js';
import { launchPlanItems } from './launch-plan-contract.js';
import {
  ACCEPTANCE_HEADING,
  LAUNCH_EPIC_LIMITS,
  buildLaunchPlanPrompt,
} from './launch-plan-prompt.js';
import type { LaunchRunRow } from './launch-run-schema.js';
import { getLaunchStep, launchPlannedIn, patchLaunchStep } from './launch-run-store.js';
import { wakeLaunchRuns } from './launch-run-wake.js';
import { getOrCreateBoard } from './routes/board.js';
import { setSessionOwner } from './session-ownership.js';
import type {
  Agent,
  KanbanCardRow,
  KanbanColumnRow,
  KanbanEpicRow,
  KanbanEpicSpecItemRow,
  KanbanPhaseRow,
  Project,
  RouteDeps,
  SessionRow,
} from './types.js';

export type LaunchSessionDeps = Pick<RouteDeps, 'stmts' | 'config' | 'handleChat'>;

/** An Epic mode session for the launch, linked to its epic once there is one. */
export function createLaunchSession(
  deps: Pick<LaunchSessionDeps, 'config'>,
  input: { project: Project; agent: Agent; ownerUserId: string | null; epicId: string | null },
): string {
  const { project, agent, ownerUserId, epicId } = input;
  const stmts = getStmts();
  const sessionId = uuidv4();
  const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, ownerUserId);
  const name = `[Launch] ${project.name || project.id}: first epic`.slice(0, 100);
  stmts.createSession.run(sessionId, agent.id, name, engine, model, 1, 0, 1);
  setSessionOwner(sessionId, ownerUserId);
  stmts.updateSessionMode.run('scoping', sessionId);
  stmts.setSessionEpicPlanning.run(1, sessionId);
  if (epicId) stmts.updateSessionLinkedEpic.run(epicId, sessionId);
  return sessionId;
}

/** Send the planning session its first message. `failed` when no turn could be started. */
export function startLaunchPlanning(
  deps: LaunchSessionDeps,
  input: LaunchPlanContext & {
    agent: Agent;
    sessionId: string;
    goals: string | null;
    epicId: string | null;
    lastProblem: string | null;
  },
): void {
  const { db } = currentDbHandle();
  const { agent, sessionId, ...prompt } = input;
  void deps
    .handleChat(null, {
      type: 'chat',
      agentId: agent.id,
      sessionId,
      content: buildLaunchPlanPrompt(prompt),
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[launch] planning session ${sessionId} could not start: ${message}`);
      if (currentDbHandle().db !== db) return;
      endLaunchPlanningTurn({ sessionId, asked: [], willResume: false, error: message });
    });
}

/** Private to the step `plan`: how the turn of its session ended. */
export interface PlanStepData {
  ended?: { sessionId: string; asked: string | null; error: string | null };
  /** Why that did not give a plan, for the session that tries next. */
  problem?: string;
}

/** A turn of a session is over and no further one is scheduled. */
export function endLaunchPlanningTurn(turn: {
  sessionId: string;
  /** What the turn asked a person for. */
  asked: string[];
  /** Work the agent left running will start its next turn. */
  willResume: boolean;
  error?: string | null;
}): void {
  const run = launchPlannedIn(turn.sessionId);
  if (!run || (turn.willResume && turn.asked.length === 0)) return;
  const asked = turn.asked.length > 0 ? turn.asked.join('\n') : null;
  const data: PlanStepData = {
    ended: { sessionId: turn.sessionId, asked, error: turn.error ?? null },
  };
  patchLaunchStep(run.project_id, 'plan', { data: JSON.stringify(data) });
  wakeLaunchRuns();
}

/** The epic a planning session of the launch made or was given. */
export function plannedEpic(run: LaunchRunRow): string | null {
  const stmts = getStmts();
  const { session_id: sessionId } = getLaunchStep(run.project_id, 'plan');
  const session = sessionId
    ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
    : undefined;
  const epicId = session?.linked_epic_id ?? run.epic_id;
  if (!epicId) return null;
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
  const { board } = getOrCreateBoard(stmts, run.project_id);
  return epic?.board_id === board.id ? epicId : null;
}

/** Why this session may not create an epic, or null: a launch has one. */
export function launchEpicRefusal(sessionId: string | null): string | null {
  const run = launchPlannedIn(sessionId);
  const epicId = run && plannedEpic(run);
  return epicId
    ? `This launch already has the epic ${epicId}, and gets only one. Change that one instead.`
    : null;
}

/** Why the epic cannot be built as it was planned, or null when it can. */
export function launchPlanProblem(ctx: LaunchPlanContext, epicId: string | null): string | null {
  if (!epicId) return 'No epic was created.';
  const stmts = getStmts();
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow;
  const phases = stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[];
  const cards = stmts.getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
  const specs = stmts.getKanbanSpecItemsByEpic.all(epicId) as KanbanEpicSpecItemRow[];
  const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
  const columnName = new Map(columns.map((c) => [c.id, c.name]));
  const phaseIndex = new Map(phases.map((p, i) => [p.id, i]));
  const problems: string[] = [];
  const list = (titles: string[]) => titles.map((t) => `"${t}"`).join(', ');
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
  };
  const checkCards = (ok: (c: KanbanCardRow) => boolean, problem: string) => {
    const wrong = cards.filter((c) => !ok(c)).map((c) => c.title);
    check(wrong.length === 0, `${problem}: ${list(wrong)}.`);
  };

  check(!!epic.description?.trim(), 'The epic has no description.');
  check(phases.length > 0, 'The epic has no phase.');
  check(cards.length > 0, 'The epic has no ticket.');
  check(
    phases.length <= LAUNCH_EPIC_LIMITS.phases,
    `The epic has ${phases.length} phases, and at most ${LAUNCH_EPIC_LIMITS.phases} are allowed.`,
  );
  check(
    cards.length <= LAUNCH_EPIC_LIMITS.tickets,
    `The epic has ${cards.length} tickets, and at most ${LAUNCH_EPIC_LIMITS.tickets} are allowed.`,
  );
  check(
    specs.some((s) => s.status === 'chosen'),
    'No spec decision is recorded.',
  );
  const open = specs.filter((s) => s.status === 'open').map((s) => s.title);
  check(open.length === 0, `Spec decisions are still open: ${list(open)}.`);
  const empty = phases.filter((p) => !cards.some((c) => c.phase_id === p.id)).map((p) => p.name);
  check(empty.length === 0, `Phases have no ticket: ${list(empty)}.`);
  checkCards((c) => phaseIndex.has(c.phase_id ?? ''), 'Tickets belong to no phase of the epic');
  checkCards(
    (c) => (c.description ?? '').toLowerCase().includes(ACCEPTANCE_HEADING.toLowerCase()),
    `Tickets have no section "${ACCEPTANCE_HEADING}"`,
  );
  // Neither is ever given to an agent.
  checkCards((c) => !c.assignee?.trim(), 'Tickets have an assignee');
  checkCards((c) => isColumnNotStarted(columnName.get(c.column_id)), 'Tickets are not in To Do');

  const { blockersByCard } = loadBoardBlockers(stmts, epic.board_id);
  const byId = new Map(cards.map((c) => [c.id, c]));
  checkCards(
    (card) =>
      (blockersByCard.get(card.id) ?? []).every((b) => {
        const blocker = byId.get(b.id);
        if (!blocker) return b.done;
        return (
          (phaseIndex.get(blocker.phase_id ?? '') ?? 0) <=
          (phaseIndex.get(card.phase_id ?? '') ?? 0)
        );
      }),
    'Tickets are blocked by a ticket of a later phase or outside the epic, so they could never start',
  );
  const missing = launchPlanItems(ctx)
    .filter((i) => i.kind === 'requirement')
    .filter(
      (i) =>
        !deliversLaunchItem(
          i.id,
          cards.map((c) => c.description ?? ''),
        ),
    );
  check(
    missing.length === 0,
    `No ticket names these requirements: ${missing.map((i) => `${launchItemMark(i.id)} (${i.title})`).join(', ')}.`,
  );
  return problems.length > 0 ? problems.join('\n') : null;
}

/**
 * Let every phase start by itself when the one before is done. Starting an epic does
 * that for its first phase only.
 */
export function armLaunchPhases(epicId: string): void {
  const stmts = getStmts();
  for (const p of stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[]) {
    if (p.autonomous) continue;
    stmts.updateKanbanPhase.run(
      p.name,
      p.description,
      1,
      p.autonomous_interval,
      p.autonomous_max_concurrent,
      p.autonomous_model ?? null,
      p.autonomous_send_it ?? 0,
      p.id,
    );
  }
}
