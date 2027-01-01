/**
 * The planning step of a launch: an Epic mode session that nobody answers writes the
 * epic, and Agent Hub decides from the board whether it can be built.
 *
 * A turn that asks a person something ends the attempt, as with unattended setups. The
 * end of a turn is stored on the step before anything is made of it, so a restart in
 * between loses nothing. A later attempt gets the epic of the one before to finish, and
 * {@link launchEpicRefusal} keeps the session from making a second one.
 */
import {
  deliversLaunchItem,
  launchItemMark,
  leftOutMark,
  leftOutReason,
  type LaunchPlanContext,
} from './launch-plan-items.js';
import { unwantedBilling } from './billing/billing-baseline.js';
import { launchPlanItems } from './launch-plan-contract.js';
import { LAUNCH_EPIC_LIMITS, buildLaunchPlanPrompt } from './launch-plan-prompt.js';
import type { LaunchRunRow } from './launch-run-schema.js';
import { getStmts } from './db.js';
import { getActiveOrgId } from './orgs.js';
import { getLaunchStep, launchPlannedIn, patchLaunchStep } from './launch-run-store.js';
import { wakeLaunchRuns } from './launch-run-wake.js';
import {
  createPlanningSession,
  epicPlanProblems,
  epicPlannedIn,
  planningTurnEnd,
  sendPlanningPrompt,
  type PlanningEnd,
  type PlanningSessionDeps,
  type PlanningTurn,
} from './unattended-epic-plan.js';
import type { Agent, KanbanCardRow, KanbanEpicRow, Project } from './types.js';

export type LaunchSessionDeps = PlanningSessionDeps;

/** An Epic mode session for the launch, linked to its epic once there is one. */
export function createLaunchSession(
  deps: Pick<LaunchSessionDeps, 'config'>,
  input: { project: Project; agent: Agent; ownerUserId: string | null; epicId: string | null },
): string {
  const { project, agent, ownerUserId, epicId } = input;
  const name = `[Launch] ${project.name || project.id}: first epic`;
  return createPlanningSession(deps, { agent, ownerUserId, epicId, name });
}

/** Send the planning session its first message. */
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
  const { agent, sessionId, ...prompt } = input;
  sendPlanningPrompt(deps, {
    ...{ agentId: agent.id, sessionId, content: buildLaunchPlanPrompt(prompt) },
    failed: (error) => endLaunchPlanningTurn({ sessionId, asked: [], willResume: false, error }),
  });
}

/** Private to the step `plan`: how the turn of its session ended. */
export interface PlanStepData {
  ended?: PlanningEnd;
  /** Why that did not give a plan, for the session that tries next. */
  problem?: string;
}

/** A turn of a session is over and no further one is scheduled. */
export function endLaunchPlanningTurn(turn: PlanningTurn): void {
  const run = launchPlannedIn(turn.sessionId);
  const ended = run && planningTurnEnd(turn);
  if (!ended) return;
  const data: PlanStepData = { ended };
  patchLaunchStep(run.project_id, 'plan', { data: JSON.stringify(data) });
  wakeLaunchRuns();
}

/** The epic a planning session of the launch made or was given. */
export const plannedEpic = (run: LaunchRunRow): string | null =>
  epicPlannedIn(run.project_id, getLaunchStep(run.project_id, 'plan').session_id, run.epic_id);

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
  const problems = epicPlanProblems(epicId, LAUNCH_EPIC_LIMITS);
  const cards = getStmts().getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
  const texts = cards.map((c) => c.description ?? '');
  const { description } = getStmts().getKanbanEpic.get(epicId) as KanbanEpicRow;
  const items = launchPlanItems(ctx)
    .filter((i) => i.kind === 'requirement')
    .map((item) => ({
      item,
      delivered: deliversLaunchItem(item.id, texts),
      leftOut: !!item.mayLeaveOut && leftOutReason(item.id, description) !== null,
    }));
  const missing = items.filter((i) => !i.delivered && !i.leftOut).map((i) => i.item);
  if (missing.length > 0) {
    const marks = missing.map((i) => `${launchItemMark(i.id)} (${i.title})`).join(', ');
    problems.push(`No ticket names these requirements: ${marks}.`);
    const may = missing.filter((i) => i.mayLeaveOut).map((i) => leftOutMark(i.id));
    if (may.length > 0) {
      problems.push(
        `Where one does not fit this app, the epic description gives the reason in a sentence after its mark: ${may.join(', ')}.`,
      );
    }
  }
  const both = items.filter((i) => i.delivered && i.leftOut).map((i) => i.item.id);
  if (both.length > 0) {
    problems.push(`These are left out and have a ticket as well: ${both.join(', ')}.`);
  }
  const unwanted = unwantedBilling({ orgId: getActiveOrgId(), projectId: ctx.project.id }, cards);
  if (unwanted) problems.push(unwanted);
  return problems.length > 0 ? problems.join('\n') : null;
}
