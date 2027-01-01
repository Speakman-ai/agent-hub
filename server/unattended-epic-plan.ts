/**
 * Planning an epic with nobody there to answer: the Epic mode session, how its turn
 * ends, what every such plan has to be, and arming its phases. The launch of a project
 * (`launch-run-plan.ts`) and the product owner (`product-owner.ts`) both plan this way
 * and add what only they ask for.
 */
import { v4 as uuidv4 } from 'uuid';
import { currentDbHandle, getStmts } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { loadBoardBlockers, isColumnNotStarted } from './kanban-blockers.js';
import type { LaunchPlanContext, LaunchPlanItem } from './launch-plan-items.js';
import { automaticWorkStop } from './project-autonomy.js';
import { getOrCreateBoard } from './routes/board.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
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

const MINUTE = 60_000;
export const PLANNING_LIMIT_MS = 2 * 60 * MINUTE;
/** An idle session is given this long to be resumed (error retries, boot recovery). */
export const PLANNING_IDLE_MS = 5 * MINUTE;

/** What a ticket's acceptance criteria are recognized by. */
export const ACCEPTANCE_HEADING = 'Acceptance criteria';

export type PlanningSessionDeps = Pick<RouteDeps, 'config' | 'handleChat'>;

/** An Epic mode session that plans, linked to its epic once there is one. */
export function createPlanningSession(
  deps: Pick<PlanningSessionDeps, 'config'>,
  input: { agent: Agent; ownerUserId: string | null; epicId: string | null; name: string },
): string {
  const { agent, ownerUserId, epicId, name } = input;
  const stmts = getStmts();
  const sessionId = uuidv4();
  const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, ownerUserId);
  stmts.createSession.run(sessionId, agent.id, name.slice(0, 100), engine, model, 1, 0, 1);
  setSessionOwner(sessionId, ownerUserId);
  stmts.updateSessionMode.run('scoping', sessionId);
  stmts.setSessionEpicPlanning.run(1, sessionId);
  if (epicId) stmts.updateSessionLinkedEpic.run(epicId, sessionId);
  return sessionId;
}

/** Send a planning session its first message. `failed` is told when no turn could be started. */
export function sendPlanningPrompt(
  deps: Pick<PlanningSessionDeps, 'handleChat'>,
  input: { agentId: string; sessionId: string; content: string; failed: (error: string) => void },
): void {
  const { db } = currentDbHandle();
  const { agentId, sessionId, content, failed } = input;
  void deps
    .handleChat(null, { type: 'chat', agentId, sessionId, content })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[planning] session ${sessionId} could not start: ${message}`);
      if (currentDbHandle().db === db) failed(message);
    });
}

/** How the turn of a planning session ended. */
export interface PlanningEnd {
  sessionId: string;
  /** What it asked a person for. */
  asked: string | null;
  error: string | null;
}

/** A turn that is over, as `chat.ts` hands it over. */
export interface PlanningTurn {
  sessionId: string;
  /** What the turn asked a person for. */
  asked: string[];
  /** Work the agent left running will start its next turn. */
  willResume: boolean;
  error?: string | null;
}

/** The end to store, or null while a next turn will come. */
export function planningTurnEnd(turn: PlanningTurn): PlanningEnd | null {
  if (turn.willResume && turn.asked.length === 0) return null;
  return {
    sessionId: turn.sessionId,
    asked: turn.asked.length > 0 ? turn.asked.join('\n') : null,
    error: turn.error ?? null,
  };
}

/** Since when each planning session has had nothing going on, also in `active_ms`. */
const idleSince = new Map<string, { at: number; active: number }>();

export const forgetPlanningIdle = (sessionId: string): void => void idleSince.delete(sessionId);

export interface PlanningWatchDeps {
  isSessionBusy: (sessionId: string) => boolean;
  willResume: (sessionId: string) => boolean;
  handleCancel?: RouteDeps['handleCancel'];
}

/**
 * How the turn of a planning session ended, or null while it goes on. `stored` is the
 * end that was recorded; without one the session itself is looked at, so an end that was
 * lost with a restart is found too. `activeMs` is time in which work was not on hold.
 */
export function readPlanningEnd(
  deps: PlanningWatchDeps,
  input: {
    project: Project;
    sessionId: string;
    stored: PlanningEnd | undefined;
    activeMs: number;
    now: number;
  },
): PlanningEnd | null {
  const { project, sessionId, stored, activeMs, now } = input;
  if (stored?.sessionId === sessionId) return stored;
  const stmts = getStmts();
  const over = (asked: string | null, error: string | null) => ({ sessionId, asked, error });
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return over(null, 'The session was deleted.');
  const busy = deps.isSessionBusy(sessionId);
  const needs = computeSessionNeedsInput(stmts, sessionId);
  if (needs) {
    if (busy) deps.handleCancel?.(sessionId);
    return over(`The session waits for a person: ${needs}.`, null);
  }
  const queued = stmts.countQueuedMessages.get(sessionId) as { n?: number } | undefined;
  if (busy || queued?.n || deps.willResume(sessionId)) {
    idleSince.delete(sessionId);
    return null;
  }
  const since = idleSince.get(sessionId) ?? { at: now, active: activeMs };
  idleSince.set(sessionId, since);
  // On hold it is given up without being counted, so that a new one can begin.
  const idle = automaticWorkStop(project) ? now - since.at : activeMs - since.active;
  return idle < PLANNING_IDLE_MS ? null : over(null, session.last_turn_error ?? null);
}

/** The epic a planning session made or was given, when it is on the project's board. */
export function epicPlannedIn(
  projectId: string,
  sessionId: string | null,
  known: string | null,
): string | null {
  const stmts = getStmts();
  const session = sessionId
    ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
    : undefined;
  const epicId = session?.linked_epic_id ?? known;
  if (!epicId) return null;
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
  const { board } = getOrCreateBoard(stmts, projectId);
  return epic?.board_id === board.id ? epicId : null;
}

export interface EpicPlanLimits {
  phases: number;
  tickets: number;
}

export const quotedTitles = (titles: readonly string[]): string =>
  titles.map((t) => `"${t}"`).join(', ');

/** Why this epic could not be built as it is on the board. Empty when it could. */
export function epicPlanProblems(epicId: string, limits: EpicPlanLimits): string[] {
  const stmts = getStmts();
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow;
  const phases = stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[];
  const cards = stmts.getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
  const specs = stmts.getKanbanSpecItemsByEpic.all(epicId) as KanbanEpicSpecItemRow[];
  const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
  const columnName = new Map(columns.map((c) => [c.id, c.name]));
  const phaseIndex = new Map(phases.map((p, i) => [p.id, i]));
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
  };
  const checkCards = (ok: (c: KanbanCardRow) => boolean, problem: string) => {
    const wrong = cards.filter((c) => !ok(c)).map((c) => c.title);
    check(wrong.length === 0, `${problem}: ${quotedTitles(wrong)}.`);
  };

  check(!!epic.description?.trim(), 'The epic has no description.');
  check(phases.length > 0, 'The epic has no phase.');
  check(cards.length > 0, 'The epic has no ticket.');
  check(
    phases.length <= limits.phases,
    `The epic has ${phases.length} phases, and at most ${limits.phases} are allowed.`,
  );
  check(
    cards.length <= limits.tickets,
    `The epic has ${cards.length} tickets, and at most ${limits.tickets} are allowed.`,
  );
  check(
    specs.some((s) => s.status === 'chosen'),
    'No spec decision is recorded.',
  );
  const open = specs.filter((s) => s.status === 'open').map((s) => s.title);
  check(open.length === 0, `Spec decisions are still open: ${quotedTitles(open)}.`);
  const empty = phases.filter((p) => !cards.some((c) => c.phase_id === p.id)).map((p) => p.name);
  check(empty.length === 0, `Phases have no ticket: ${quotedTitles(empty)}.`);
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
  return problems;
}

/**
 * Let every phase start by itself when the one before is done. Starting an epic does
 * that for its first phase only.
 */
export function armEpicPhases(epicId: string): void {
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

/** Prompt lines on what a run nobody answers may not do. `open`: how to settle a question. */
export const unattendedPlanRules = (open: string): string[] => [
  '## Rules of an unattended run',
  '',
  '- Never emit `agenthub:ask`, `agenthub:credential-request`, `agenthub:forward` or `agenthub:poller`, and never use the `approval`, `request_login` or Chrome `connect` actions. Agent Hub ends the run when you do. Do not ask in prose either. These rules replace any other instruction to ask or confirm.',
  `- Decide every open question yourself and record it as a spec decision with its reason. ${open}`,
  '- Do not use **Decide for me**, file no spikes and start no session. Lock each spec item yourself.',
  '- Do not start the epic. Agent Hub checks the plan when your turn ends and starts it, after a person approved it where the project asks for that.',
  '- Write no code and change no file.',
];

/** Prompt lines on the form {@link epicPlanProblems} asks of every plan. */
export const planFormRules = (): string[] => [
  '- At least one spec decision, such as the stack, and none left open.',
  '- Every ticket is in To Do, has no assignee, belongs to a phase of the epic, names its main files, and has a section `' +
    ACCEPTANCE_HEADING +
    '`. Record blockers between tickets where one needs another, never on a ticket of a later phase or of another epic.',
  '- The phases run one after another. Every phase has at least one ticket.',
];

export const planItemSection = (
  ctx: LaunchPlanContext,
  item: LaunchPlanItem,
  heading = item.title,
): string[] => [`### ${heading}`, '', item.text(ctx), ''];

/** Test seam. */
export function __resetPlanningIdle(): void {
  idleSince.clear();
}
