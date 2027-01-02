/**
 * The standing loop of a self-running project: when an epic an agent started is
 * complete, or nothing was planned for a while, its product owner decides what is built
 * next. How a person can follow and check it is in `docs/deployment/product-owner.md`.
 *
 * {@link createProductOwner} looks at every self-running project every few seconds. All
 * it knows is stored, so a completion the Hub was down for is acted on too, and a run
 * goes on where it was. One run is under way per project:
 *
 *   planning ─ the session writes an epic and hands in its case ─▶ starting ─▶ started
 *            ├ or a reason to build nothing ─▶ nothing_to_do    └▶ waiting ─▶ denied
 *            └ no usable plan after {@link PRODUCT_MAX_ATTEMPTS} attempts ─▶ failed
 *
 * It plans only when it could also start: never while an epic runs, during a launch, or
 * inside the bounds of `autonomy.productOwner`. The spend caps, a pause and a missing
 * owner hold it through the gate every automatic work asks.
 *
 * Projects are loaded for the active organization only, as for launches.
 */
import { cancelApprovalRequest } from './approval-requests.js';
import { getApprovalRequest } from './approvals-store.js';
import { currentDbHandle, getDb, getStmts } from './db.js';
import { epicStart, epicStartsOnBoard, pendingEpicStartApproval } from './epic-plan-approval.js';
import { startEpicAsAgent } from './epic-session-planning.js';
import { epicIsRunning, liveEpicManager } from './epic-worker-manager.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { epicProgress } from './launch-run-epic.js';
import { LaunchInterrupted, assertLaunchIsHere, startOutside } from './launch-run-org.js';
import { launchPlatform } from './launch-run-platform.js';
import { getLaunchRun } from './launch-run-store.js';
import { listUserIdsBySourceKey } from './notifications-store.js';
import { stayInOrg } from './org-work.js';
import { cardsNobodyWorksOn } from './product-inputs/signals.js';
import { ensureProductAgent } from './product-owner-agent.js';
import { gatherProductInputs } from './product-owner-inputs.js';
import {
  buildProductPlanPrompt,
  caseProblems,
  describeWithCase,
  productPlanProblems,
  uncoveredItems,
  type RequiredItems,
} from './product-owner-plan.js';
import { judgeShippedEpics, parsedCase, unreportedReviews } from './product-owner-results.js';
import type { ProductRunRow } from './product-owner-schema.js';
import {
  claimCompletedEpics,
  completedEpics,
  forgetCompletedEpic,
  getProductRun,
  insertProductRun,
  listProductRuns,
  noteCompletedEpic,
  openProductRun,
  patchProductRun,
  productOwnerSince,
  productPlannedIn,
} from './product-owner-store.js';
import { wakeProductOwner } from './product-owner-wake.js';
import { automaticWorkOwner, automaticWorkRefusal, automaticWorkStop } from './project-autonomy.js';
import { readProjectGoals } from './project-goals.js';
import { readSetupStatus } from './project-setup-status.js';
import { epicHasToBring, onlyPersonCanFix } from './setup-status-registry.js';
import type { AgentSeedDeps } from './provisioning/lead-dev-agent.js';
import { localAutomationOwner } from './session-ownership.js';
import {
  PLANNING_LIMIT_MS,
  armEpicPhases,
  createPlanningSession,
  forgetPlanningIdle,
  planningTurnEnd,
  readPlanningEnd,
  sendPlanningPrompt,
  type PlanningEnd,
  type PlanningTurn,
  type PlanningWatchDeps,
} from './unattended-epic-plan.js';
import type {
  Agent,
  KanbanBoardRow,
  KanbanEpicRow,
  Project,
  RouteDeps,
  SessionRow,
} from './types.js';
import type { GoalMeasure } from '../shared/utils/projectGoals.js';
import {
  PRODUCT_HOLDS,
  PRODUCT_OWNER_EVENT,
  productOwnerSettings,
  type EpicReview,
  type LeftOutItem,
  type ProductCase,
  type ProductCaseInput,
  type ProductHold,
  type ProductOwnerWire,
  type ProductRunWire,
} from '../shared/utils/productOwner.js';

export const PRODUCT_OWNER_TICK_MS = 15_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A longer gap between two looks is time this organization was not active. None of it counts. */
const MAX_GAP_MS = 4 * PRODUCT_OWNER_TICK_MS;
export const PRODUCT_MAX_ATTEMPTS = 3;
/** Between two attempts, times the number that failed. */
export const PRODUCT_RETRY_MS = MINUTE;
/** The manager of a complete epic may still file follow-up tickets in it. */
export const COMPLETION_SETTLE_MS = MINUTE;

export type ProductOwnerDeps = PlanningWatchDeps &
  AgentSeedDeps &
  Pick<
    RouteDeps,
    'config' | 'handleChat' | 'broadcast' | 'findProject' | 'findAgent' | 'getProjects' | 'nativePr'
  > & {
    /** The notification fan-out. */
    notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
    /** Told instead of the owner on an install with no sign-in. */
    projectViewers: (projectId: string) => string[];
    now: () => number;
    startEpic: typeof startEpicAsAgent;
    readSetupStatus: typeof readSetupStatus;
    defaultBranchCommit: typeof defaultBranchCommit;
  };

export const defaultProductOwnerParts = {
  now: () => Date.now(),
  startEpic: startEpicAsAgent,
  readSetupStatus,
  defaultBranchCommit,
};

const settingsOf = (project: Project) => productOwnerSettings(project.autonomy?.productOwner);
const requiredOf = (run: ProductRunRow): RequiredItems => ({
  ...{ signals: [], setup: [] },
  ...(JSON.parse(run.required_json) as Partial<RequiredItems>),
});

function boardEpics(projectId: string): KanbanEpicRow[] {
  const stmts = getStmts();
  const board = stmts.getKanbanBoard.get(projectId) as KanbanBoardRow | undefined;
  return board ? (stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[]) : [];
}

// --- When it plans ----------------------------------------------------------

/**
 * Epics whose completion it follows: those an agent started, which a launch's is, and
 * those it planned itself, whoever started them.
 */
function noteCompletions(project: Project, now: number): void {
  const stmts = getStmts();
  const board = stmts.getKanbanBoard.get(project.id) as KanbanBoardRow | undefined;
  if (!board) return;
  const own = listProductRuns(project.id).filter((r) => r.state === 'started');
  const followed = new Set([
    ...epicStartsOnBoard(board.id)
      .filter((s) => s.agent_started)
      .map((s) => s.epic_id),
    ...own.map((r) => r.epic_id!),
  ]);
  for (const epicId of followed) {
    const progress = epicProgress(epicId);
    if (!progress) continue;
    if (progress.open.length > 0) forgetCompletedEpic(epicId);
    else if (progress.done > 0 && !progress.running) noteCompletedEpic(project.id, epicId, now);
  }
  const completed = new Map(completedEpics(project.id).map((e) => [e.epic_id, e]));
  for (const run of own) {
    const progress = run.result_json ? null : epicProgress(run.epic_id);
    if (!progress) continue;
    if (progress.open.length > 0) {
      // Follow-up tickets came after it looked complete, so it has not shipped yet.
      if (run.epic_shipped_at) patchProductRun(run.id, { epic_shipped_at: null });
      continue;
    }
    const row = completed.get(run.epic_id!);
    if (!row || run.epic_shipped_at) continue;
    // A completion a run followed already is of the time before it was opened again.
    if (progress.done > 0 && !progress.running) {
      patchProductRun(run.id, { epic_shipped_at: row.run_id ? now : row.completed_at });
    }
  }
}

interface Due {
  trigger: ProductRunRow['trigger'];
}

/**
 * The completions nothing followed yet, once their managers are done with them: a manager
 * files follow-up tickets in its wrap-up. One that never gets to it does not hold the
 * schedule.
 */
function settledCompletion(
  deps: Pick<ProductOwnerDeps, 'isSessionBusy'>,
  projectId: string,
  now: number,
): boolean {
  const waiting = completedEpics(projectId).filter((e) => !e.run_id);
  if (waiting.length === 0) return false;
  const stmts = getStmts();
  return waiting.every(({ epic_id, completed_at }) => {
    if (now - completed_at < COMPLETION_SETTLE_MS) return false;
    const epic = stmts.getKanbanEpic.get(epic_id) as KanbanEpicRow | undefined;
    const manager = epic && liveEpicManager(stmts, epic);
    if (!manager) return true;
    const queued = getDb()
      .prepare(
        `SELECT 1 FROM epic_manager_wake_queue
          WHERE epic_id = ? AND kind IN ('epic_complete','phase_complete') LIMIT 1`,
      )
      .get(epic_id);
    return !queued && !deps.isSessionBusy(manager.id);
  });
}

/** When the schedule is up, in epoch ms, or null when there is none. */
function scheduledAt(project: Project, runs: ProductRunRow[], now: number): number | null {
  const { planEveryDays } = settingsOf(project);
  if (planEveryDays === 0) return null;
  const last = Math.max(
    productOwnerSince(project.id, now),
    getLaunchRun(project.id)?.ended_at ?? 0,
    ...completedEpics(project.id).map((e) => e.completed_at),
    ...runs.map((r) => r.ended_at ?? r.created_at),
  );
  return last + planEveryDays * DAY;
}

/** From when its bounds let it start another epic, and which of them holds it. */
function boundedUntil(
  project: Project,
  runs: ProductRunRow[],
): { until: number; code: 'min_interval' | 'week_limit' } | null {
  const { minHoursBetweenEpics, maxEpicsPerWeek } = settingsOf(project);
  const starts = runs.flatMap((r) => r.epic_started_at ?? []).sort((a, b) => b - a);
  if (starts.length === 0) return null;
  const interval = starts[0]! + minHoursBetweenEpics * HOUR;
  const week = (starts[maxEpicsPerWeek - 1] ?? -Infinity) + 7 * DAY;
  return week > interval
    ? { until: week, code: 'week_limit' }
    : { until: interval, code: 'min_interval' };
}

/** Why no epic of the product owner may be planned or started beside what is on the board. */
function boardHold(project: Project, exceptEpicId: string | null = null): ProductHold | null {
  const launch = getLaunchRun(project.id);
  if (launch && launch.state !== 'done') return 'launch';
  const stmts = getStmts();
  const others = boardEpics(project.id).filter((e) => e.id !== exceptEpicId);
  // Also a person's: two epics at once would change the same files.
  if (others.some((e) => epicIsRunning(stmts, e))) return 'epic_running';
  const last = listProductRuns(project.id).find((r) => r.state === 'started');
  const unfinished = last && epicProgress(last.epic_id);
  return unfinished && unfinished.open.length > 0 ? 'epic_unfinished' : null;
}

/**
 * Why the epic of a run may not start now, or null. The bounds are asked again, because
 * the owner can tighten them while it plans or while a cap holds it.
 */
function startHold(project: Project, run: ProductRunRow, now: number): ProductHold | null {
  const hold = boardHold(project, run.epic_id);
  if (hold) return hold;
  const bound = boundedUntil(project, listProductRuns(project.id));
  return bound && bound.until > now ? bound.code : null;
}

/** What starts a run now, or why none starts. */
function nextRun(
  deps: Pick<ProductOwnerDeps, 'isSessionBusy'>,
  project: Project,
  now: number,
): Due | { hold: ProductHold } {
  const hold = boardHold(project);
  if (hold) return { hold };
  const runs = listProductRuns(project.id);
  const completed = settledCompletion(deps, project.id, now);
  const scheduled = scheduledAt(project, runs, now);
  if (!completed && !(scheduled !== null && scheduled <= now)) return { hold: 'not_due' };
  const bound = boundedUntil(project, runs);
  if (bound && bound.until > now) return { hold: bound.code };
  return { trigger: completed ? 'epic_completed' : 'schedule' };
}

/** Projects whose repository could not be read when a run was due. */
const noRepository = new Set<string>();
const slotOf = (project: Project): string => `${currentDbHandle().db.name}:${project.id}`;

// --- The plan ---------------------------------------------------------------

export type HandInResult =
  | { ok: true }
  | { ok: false; code: 'not_planning' }
  | { ok: false; code: 'plan_refused'; problems: string[] };

const whatToHandIn = (
  input: ProductCaseInput | { nothing: string; leftOut: LeftOutItem[] },
): input is { nothing: string; leftOut: LeftOutItem[] } => 'nothing' in input;

/**
 * The planning session hands in its case, or the reason to build nothing. What can be
 * stored is, and judged again when the turn ends; the problems let it repair the plan.
 */
export async function handInPlan(
  project: Project,
  sessionId: string | null,
  input: ProductCaseInput | { nothing: string; leftOut: LeftOutItem[] },
): Promise<HandInResult> {
  const before = productPlannedIn(sessionId);
  if (!before || before.project_id !== project.id) return { ok: false, code: 'not_planning' };
  const nothing = whatToHandIn(input);
  const goals = nothing ? null : (await readProjectGoals(project))?.document?.goals;
  // The turn may have ended meanwhile.
  const run = productPlannedIn(sessionId);
  if (!run || run.id !== before.id) return { ok: false, code: 'not_planning' };
  const required = requiredOf(run);
  if (nothing) {
    const problems = uncoveredItems(project.id, null, required, input.leftOut);
    if (problems.length > 0) return { ok: false, code: 'plan_refused', problems };
    patchProductRun(run.id, {
      ...{ nothing_reason: input.nothing, case_json: null, measure_json: null },
      left_out_json: JSON.stringify(input.leftOut),
    });
    return { ok: true };
  }
  const measures: GoalMeasure[] = goals?.measures ?? [];
  const wrong = caseProblems(input, measures);
  if (wrong.length > 0) {
    // Said again should the turn end without a better one.
    patchProductRun(run.id, { problem: wrong.join('\n') });
    return { ok: false, code: 'plan_refused', problems: wrong };
  }
  const found = measures.find((m) => m.id === input.measureId);
  const measure: GoalMeasure | null = found
    ? { id: found.id, name: found.name, source: found.source, unit: found.unit }
    : null;
  const value: ProductCase = {
    ...input,
    measureName: measure?.name ?? null,
    reviews: JSON.parse(run.reviews_json) as EpicReview[],
  };
  patchProductRun(run.id, {
    ...{ case_json: JSON.stringify(value), nothing_reason: null, left_out_json: '[]' },
    measure_json: measure && JSON.stringify(measure),
  });
  const problems = productPlanProblems({
    ...{ projectId: project.id, epicId: epicMadeBy(run), required, leftOut: input.leftOut },
    maxTickets: settingsOf(project).maxTickets,
  });
  return problems.length > 0 ? { ok: false, code: 'plan_refused', problems } : { ok: true };
}

/** A turn of a session is over and no further one is scheduled. */
export function endProductPlanningTurn(turn: PlanningTurn): void {
  const run = productPlannedIn(turn.sessionId);
  const ended = run && planningTurnEnd(turn);
  if (!ended) return;
  patchProductRun(run.id, { ended_json: JSON.stringify(ended) });
  wakeProductOwner();
}

/**
 * The epic the run made, while it exists. What the planning session is linked to says
 * nothing: an agent can link it to an epic somebody else planned.
 */
const epicMadeBy = (run: Pick<ProductRunRow, 'epic_id'>): string | null =>
  run.epic_id && getStmts().getKanbanEpic.get(run.epic_id) ? run.epic_id : null;

/** The board created this epic for a session. Only a planning session's becomes its run's. */
export function noteProductEpic(sessionId: string | null, epicId: string): void {
  const run = productPlannedIn(sessionId);
  if (run && !epicMadeBy(run)) patchProductRun(run.id, { epic_id: epicId });
}

/** Why this session may not create an epic, or null: a run plans one. */
export function productEpicRefusal(sessionId: string | null): string | null {
  const run = productPlannedIn(sessionId);
  const epicId = run && epicMadeBy(run);
  return epicId
    ? `This run already has the epic ${epicId}, and gets only one. Change that one instead.`
    : null;
}

// --- The runner -------------------------------------------------------------

export function createProductOwner(deps: ProductOwnerDeps): { tick: () => Promise<void> } {
  const lastLook = new Map<string, { at: number; sessionId: string | null }>();

  /** Time a planning session had while the Hub was up and work was not held. */
  function countTime(project: Project, run: ProductRunRow): ProductRunRow {
    const key = `${slotOf(project)}:${run.id}`;
    if (automaticWorkStop(project)) {
      lastLook.delete(key);
      return run;
    }
    const at = deps.now();
    const last = lastLook.get(key);
    lastLook.set(key, { at, sessionId: run.session_id });
    const gap = last && last.sessionId === run.session_id ? at - last.at : 0;
    if (gap <= 0 || gap > MAX_GAP_MS) return run;
    patchProductRun(run.id, { active_ms: run.active_ms + gap });
    return { ...run, active_ms: run.active_ms + gap };
  }

  /** Seeds the agent of a project that was made before there was one. */
  function agentOf(project: Project): Agent | null {
    const known = project.agents.length;
    const agent = ensureProductAgent(project, deps);
    if (project.agents.length > known) {
      deps.broadcast({ type: 'projects_updated', reason: 'product-agent-created' });
    }
    return agent;
  }

  const ownerOf = (project: Project): string | null =>
    automaticWorkOwner(project) ?? localAutomationOwner();

  /** The attempt did not give a plan or a start. The last one ends the run. */
  function attemptFailed(project: Project, run: ProductRunRow, problem: string): void {
    const attempts = run.attempts + 1;
    const now = deps.now();
    const why = problem.trim().slice(0, 4000);
    console.warn(`[product-owner] ${project.id}: ${run.state} failed (${attempts}): ${why}`);
    // A start is tried again in the session it has.
    const again = { ...(run.state === 'planning' && { session_id: null, ended_json: null }) };
    patchProductRun(run.id, {
      ...{ ...again, attempts, problem: why, active_ms: 0 },
      retry_at: now + attempts * PRODUCT_RETRY_MS,
      ...(attempts >= PRODUCT_MAX_ATTEMPTS && {
        ...{ state: 'failed' as const, ended_at: now, session_id: run.session_id },
        notice: JSON.stringify({
          key: `product_owner:${run.id}:failed`,
          title: `The product owner of ${project.name} has no usable plan`,
          body: `It tried ${attempts} times. ${why.slice(0, 600)} It looks again when its schedule is up.`,
        }),
      }),
    });
  }

  async function startPlanning(project: Project, run: ProductRunRow): Promise<void> {
    const here = { deps, project };
    const org = currentDbHandle();
    const agent = agentOf(project);
    if (!agent) return;
    const now = deps.now();
    judgeShippedEpics(project, settingsOf(project).measureDays, now);
    // Asked before the inputs, so that they are of one moment with the board.
    const signals = cardsNobodyWorksOn(project.id);
    const goals = (await readProjectGoals(project, { fresh: true }).catch(() => null))?.document;
    const setup = (await deps.readSetupStatus(deps, project, { fresh: true }).catch(() => null))
      ?.filter(
        ({ id, state }) =>
          !onlyPersonCanFix(id) &&
          (state === 'failing' || (state === 'missing' && epicHasToBring(id, project, org))),
      )
      .map(({ id, label }) => ({ id, label }));
    const inputs = await gatherProductInputs({ project, now, deps });
    assertLaunchIsHere(here);
    const current = getProductRun(run.id);
    // Something else began while the inputs were read.
    if (current?.state !== 'planning' || current.session_id || boardHold(project)) return;
    if (automaticWorkRefusal(project, 'product_owner', 'plan')) return;
    const required: RequiredItems = { signals, setup: setup ?? [] };
    const reviews = unreportedReviews(project.id, run.id);
    const epicId = epicMadeBy(run);
    const sessionId = createPlanningSession(deps, {
      ...{ agent, ownerUserId: ownerOf(project), epicId },
      name: `[Product] ${project.name || project.id}: next epic`,
    });
    patchProductRun(run.id, {
      ...{ session_id: sessionId, epic_id: epicId, ended_json: null, active_ms: 0 },
      ...{ case_json: null, measure_json: null, nothing_reason: null, problem: null },
      left_out_json: '[]',
      ...{ required_json: JSON.stringify(required), reviews_json: JSON.stringify(reviews) },
    });
    const content = buildProductPlanPrompt({
      ...{ project, inputs, reviews, required, epicId, lastProblem: run.problem },
      description: getLaunchRun(project.id)?.description ?? '',
      publicUrl: launchPlatform.publicUrl(project.id),
      mustNot: goals?.goals?.mustNot ?? null,
      maxTickets: settingsOf(project).maxTickets,
    });
    startOutside(() =>
      sendPlanningPrompt(deps, {
        ...{ agentId: agent.id, sessionId, content },
        failed: (error) =>
          endProductPlanningTurn({ sessionId, asked: [], willResume: false, error }),
      }),
    );
  }

  /** The planning turn is over: judge what it left. */
  function judge(project: Project, run: ProductRunRow, ended: PlanningEnd): void {
    forgetPlanningIdle(ended.sessionId);
    const epicId = epicMadeBy(run);
    const { maxTickets } = settingsOf(project);
    const written = parsedCase(run);
    const problem = ended.asked
      ? `It asked a person: ${ended.asked}`
      : (ended.error ??
        (run.nothing_reason
          ? null
          : [
              ...(written
                ? []
                : ['No written case was accepted.', run.problem ?? ''].filter(Boolean)),
              ...productPlanProblems({
                ...{ projectId: project.id, epicId, required: requiredOf(run), maxTickets },
                leftOut: written?.leftOut ?? [],
              }),
            ].join('\n') || null));
    if (problem) {
      // A project on hold refuses its agents a new epic, which is no fault of the plan.
      if (!ended.asked && automaticWorkStop(project)) {
        patchProductRun(run.id, { session_id: null, ended_json: null, active_ms: 0 });
        return;
      }
      return attemptFailed(project, run, problem);
    }
    const now = deps.now();
    if (run.nothing_reason) {
      patchProductRun(run.id, {
        ...{ state: 'nothing_to_do', ended_at: now, problem: null, epic_id: null },
      });
      return;
    }
    const stmts = getStmts();
    const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow;
    stmts.updateKanbanEpic.run(
      epic.name,
      describeWithCase(epic.description, written!),
      epic.color,
      epic.autonomous,
      epic.autonomous_interval,
      epic.autonomous_max_concurrent,
      epic.autonomous_model ?? null,
      epic.orchestration_budgets_json ?? null,
      epic.pr_base_branch ?? null,
      epic.labels ?? null,
      epic.id,
    );
    armEpicPhases(epic.id);
    patchProductRun(run.id, {
      ...{ state: 'starting', attempts: 0, retry_at: 0, problem: null, active_ms: 0 },
      required_json: JSON.stringify({ ...requiredOf(run), maxTickets }),
    });
    deps.broadcast({ type: 'kanban_update', projectId: project.id });
  }

  async function plan(project: Project, seen: ProductRunRow): Promise<void> {
    const run = countTime(project, seen);
    const now = deps.now();
    if (run.session_id) {
      const ended = readPlanningEnd(deps, {
        ...{ project, sessionId: run.session_id, activeMs: run.active_ms, now },
        stored: run.ended_json ? (JSON.parse(run.ended_json) as PlanningEnd) : undefined,
      });
      if (ended) return judge(project, run, ended);
      if (run.active_ms < PLANNING_LIMIT_MS) return;
      if (deps.isSessionBusy(run.session_id)) deps.handleCancel?.(run.session_id);
      const { session_id: sessionId } = run;
      return judge(project, run, { sessionId, asked: null, error: 'It took too long.' });
    }
    if (now < run.retry_at || startHold(project, run, now)) return;
    if (automaticWorkRefusal(project, 'product_owner', 'plan')) return;
    await startPlanning(project, run);
  }

  /** The session the epic is started from: the one that planned it, or a new one without it. */
  function epicSession(project: Project, run: ProductRunRow, agent: Agent): string {
    const session = run.session_id
      ? (getStmts().getSession.get(run.session_id) as SessionRow | undefined)
      : undefined;
    if (session && !session.deleted_at && session.session_mode === 'scoping') {
      // It may have looked at another epic while it planned.
      getStmts().updateSessionLinkedEpic.run(run.epic_id, session.id);
      return session.id;
    }
    const id = createPlanningSession(deps, {
      ...{ agent, ownerUserId: ownerOf(project), epicId: run.epic_id },
      name: `[Product] ${project.name || project.id}: next epic`,
    });
    patchProductRun(run.id, { session_id: id });
    return id;
  }

  /** Under the rules any agent's start has. A supervised project's waits for a person. */
  async function start(project: Project, run: ProductRunRow): Promise<void> {
    const epicId = run.epic_id!;
    const now = deps.now();
    const end = (state: 'started' | 'denied' | 'failed', more: Partial<ProductRunRow> = {}) => {
      patchProductRun(run.id, { state, ended_at: now, ...more });
    };
    if (!epicProgress(epicId)) return end('failed', { problem: 'The epic was deleted.' });
    if (epicStart(epicId)) {
      // When it started and its measure then were stored at the start (`recordEpicStart`).
      return end('started', { ended_at: run.epic_started_at ?? now });
    }
    const pending = pendingEpicStartApproval(epicId);
    if (pending && project.autonomy!.level === 'supervised') {
      if (run.state === 'waiting' && run.approval_id === pending) return;
      patchProductRun(run.id, { state: 'waiting', approval_id: pending });
      return;
    }
    // Raised before the level changed. Allowing it later would start the epic again.
    if (pending) cancelApprovalRequest(pending, 'the project no longer asks for it');
    const asked = run.approval_id ? getApprovalRequest(run.approval_id) : null;
    if (asked?.resolution === 'deny') return end('denied');
    if (now < run.retry_at || startHold(project, run, now)) return;
    if (automaticWorkRefusal(project, 'product_owner', 'start')) return;
    // The owner allows fewer tickets than when the plan was accepted.
    const { maxTickets } = settingsOf(project);
    const { maxTickets: accepted = maxTickets } = requiredOf(run);
    const count = getStmts().getKanbanCardsByEpic.all(epicId).length;
    if (maxTickets < accepted && count > maxTickets) {
      patchProductRun(run.id, {
        ...{ state: 'planning', session_id: null, ended_json: null, approval_id: null },
        problem: `The owner lowered the limit to ${maxTickets} tickets, and the epic has ${count}.`,
      });
      return wakeProductOwner();
    }
    const agent = agentOf(project);
    if (!agent) return;
    const sessionId = epicSession(project, run, agent);
    const result = await startOutside(() =>
      deps.startEpic(
        {
          stmts: getStmts(),
          broadcast: deps.broadcast,
          findProject: deps.findProject,
          agentProjectId: (id) => deps.findAgent(id)?.project?.id ?? null,
        },
        { projectId: project.id, epicId, sessionId, ownerUserId: ownerOf(project) ?? '' },
      ),
    );
    assertLaunchIsHere({ deps, project });
    // Found by the next look, which also finds what a person did meanwhile.
    if (result.ok || pendingEpicStartApproval(epicId)) return wakeProductOwner();
    // The gate, an epic that runs or the option turned off: it goes on when that is over.
    if (result.status === 202 || result.status === 403 || boardHold(project, epicId)) return;
    if (automaticWorkStop(project)) return;
    attemptFailed(project, getProductRun(run.id) ?? run, result.error);
  }

  async function begin(project: Project, due: Due): Promise<void> {
    if (automaticWorkRefusal(project, 'product_owner', 'plan')) return;
    const { db } = currentDbHandle();
    const slot = slotOf(project);
    const commit = await deps.defaultBranchCommit(project).catch(() => null);
    assertLaunchIsHere({ deps, project });
    if (!commit) return void noRepository.add(slot);
    noRepository.delete(slot);
    if (openProductRun(project.id) || boardHold(project)) return;
    if (!agentOf(project)) return;
    const run = db.transaction(() => {
      const made = insertProductRun({
        ...{ project_id: project.id, trigger: due.trigger, created_at: deps.now() },
      });
      claimCompletedEpics(project.id, made.id);
      return made;
    })();
    await plan(project, run);
  }

  async function advance(project: Project): Promise<void> {
    const now = deps.now();
    productOwnerSince(project.id, now);
    noteCompletions(project, now);
    const run = openProductRun(project.id);
    if (run) return run.state === 'planning' ? plan(project, run) : start(project, run);
    const next = nextRun(deps, project, now);
    if ('trigger' in next) await begin(project, next);
  }

  /** Into the inbox of the person automatic work runs as. Tried until it is there. */
  async function deliver(project: Project): Promise<void> {
    const run = listProductRuns(project.id, 5).find((r) => r.notice);
    if (!run) return;
    const { key, title, body } = JSON.parse(run.notice!) as Record<
      'key' | 'title' | 'body',
      string
    >;
    const owner = project.autonomy?.ownerUserId;
    const to = owner ? [owner] : deps.projectViewers(project.id);
    const has = new Set(listUserIdsBySourceKey(key));
    const waiting = to.filter((id) => !has.has(id));
    if (waiting.length > 0) {
      const { settled } = await deps.notify({
        ...{ type: PRODUCT_OWNER_EVENT, projectId: project.id, title, message: body },
        ...{ sourceKey: key, notifyUserIds: waiting },
      });
      if (!waiting.every((id) => settled.includes(id))) return;
    }
    patchProductRun(run.id, { notice: null });
  }

  const working = new Set<string>();
  const again = new Set<string>();

  async function look(project: Project): Promise<void> {
    const key = slotOf(project);
    if (working.has(key)) return void again.add(key);
    working.add(key);
    try {
      do {
        again.delete(key);
        await advance(project);
        assertLaunchIsHere({ deps, project });
        await deliver(project);
      } while (again.has(key));
    } catch (err) {
      if (!(err instanceof LaunchInterrupted)) {
        console.error(`[product-owner] ${project.id}:`, err);
      }
    } finally {
      working.delete(key);
    }
  }

  return {
    /** Look at every self-running project once. Never rejects. */
    async tick(): Promise<void> {
      const projects = deps.getProjects().filter((p) => p.autonomy?.enabled);
      await Promise.all(projects.map((project) => stayInOrg(() => look(project))));
    },
  };
}

// --- What others read -------------------------------------------------------

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

function runWire(run: ProductRunRow): ProductRunWire {
  const epic = run.epic_id
    ? (getStmts().getKanbanEpic.get(run.epic_id) as KanbanEpicRow | undefined)
    : undefined;
  return {
    ...{ id: run.id, trigger: run.trigger, state: run.state, sessionId: run.session_id },
    ...{ epicId: run.epic_id, epicName: epic?.name ?? null },
    // While it plans, what was handed in is not accepted yet.
    case: run.state === 'planning' || run.state === 'failed' ? null : parsedCase(run),
    reason: run.nothing_reason && run.state === 'nothing_to_do' ? run.nothing_reason : run.problem,
    leftOut: run.state === 'nothing_to_do' ? (JSON.parse(run.left_out_json) as LeftOutItem[]) : [],
    approvalId:
      run.state === 'waiting' && run.epic_id ? pendingEpicStartApproval(run.epic_id) : null,
    result: run.result_json ? (JSON.parse(run.result_json) as EpicReview) : null,
    ...{ createdAt: iso(run.created_at)!, endedAt: iso(run.ended_at) },
    ...{ epicStartedAt: iso(run.epic_started_at), epicShippedAt: iso(run.epic_shipped_at) },
  };
}

/** Every time it planned, newest first. */
export const readProductRuns = (projectId: string): ProductRunWire[] =>
  listProductRuns(projectId).map(runWire);

/** What the API shows, or null for a project created without the option. */
export function productOwnerWire(
  project: Project,
  opts: { canChange: boolean; isSessionBusy: (sessionId: string) => boolean; now?: number },
): ProductOwnerWire | null {
  if (!project.autonomy) return null;
  const now = opts.now ?? Date.now();
  const runs = listProductRuns(project.id);
  const open = openProductRun(project.id);
  const stop = automaticWorkStop(project);
  const holdNow = (): ProductOwnerWire['hold'] => {
    if (!project.autonomy!.enabled) return null;
    // A session that plans goes on, and a person who is asked is not held by anything.
    if (open && (open.state === 'waiting' || (open.state === 'planning' && open.session_id))) {
      return null;
    }
    if (stop) return { code: 'project_held', text: stop.detail ?? PRODUCT_HOLDS.project_held };
    if (open) {
      const held = startHold(project, open, now);
      return held && { code: held, text: PRODUCT_HOLDS[held] };
    }
    const next = nextRun(opts, project, now);
    const code = 'hold' in next ? next.hold : noRepository.has(slotOf(project)) && 'no_repository';
    return code ? { code, text: PRODUCT_HOLDS[code] } : null;
  };
  const due = completedEpics(project.id).some((e) => !e.run_id)
    ? now
    : scheduledAt(project, runs, now);
  const bound = boundedUntil(project, runs)?.until ?? 0;
  const looks = project.autonomy.enabled && !open && due !== null;
  return {
    ...{ projectId: project.id, settings: settingsOf(project), canChange: opts.canChange },
    hold: holdNow(),
    nextLookAt: looks ? iso(Math.max(due, bound)) : null,
    runs: runs.slice(0, 20).map(runWire),
  };
}
