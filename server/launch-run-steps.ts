/**
 * The steps of a launch up to the finished epic. What puts the app live is in
 * `launch-run-live.ts`.
 *
 * The order differs from what a person would write down first. A setup needs an app: a
 * test command, something that starts. So the epic begins with a phase that ends in an
 * app that runs, the setups follow once it is merged, and only then the rest is built
 * (`launchHoldsEpic`). A setup that finds something missing is tried again after the next
 * phase, and fails only when no phase is left that could bring it.
 */
import { cancelApprovalRequest } from './approval-requests.js';
import { getApprovalRequest } from './approvals-store.js';
import { AGENT_EPIC_ALREADY_RUNNING, PERSON_REQUIRED } from './agent-epic-start.js';
import { getStmts } from './db.js';
import {
  epicPlanApproved,
  epicStart,
  pendingEpicStartApproval,
  PLAN_APPROVAL_REQUIRED,
} from './epic-plan-approval.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { epicGone, epicProgress, epicWait } from './launch-run-epic.js';
import { assertLaunchIsHere, startOutside } from './launch-run-org.js';
import type { LaunchPlanContext } from './launch-plan-items.js';
import {
  armLaunchPhases,
  createLaunchSession,
  launchPlanProblem,
  plannedEpic,
  startLaunchPlanning,
  type PlanStepData,
} from './launch-run-plan.js';
import { getLaunchStep, patchLaunchRun, patchLaunchStep } from './launch-run-store.js';
import {
  act,
  done,
  fail,
  wait,
  type LaunchStep,
  type Outcome,
  type StepContext,
} from './launch-run-types.js';
import { isAgentHubHosted } from './native-pr/host.js';
import {
  automaticWorkRefusal,
  automaticWorkRefusalDetail,
  automaticWorkStop,
} from './project-autonomy.js';
import { readProjectGoals } from './project-goals.js';
import { ensureLeadDevAgent } from './provisioning/lead-dev-agent.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import { getOrCreateBoard } from './routes/board.js';
import type { Project, SessionRow } from './types.js';
import { readSetupRecords } from './unattended-setup.js';
import { PROJECT_PAUSED } from '../shared/utils/projectAutonomy.js';
import {
  SETUP_AGENT_STOP_REASONS,
  SETUP_HUB_STOP_REASONS,
  SETUP_START_REFUSALS,
  type SetupKind,
} from '../shared/utils/setupRecord.js';

const MINUTE = 60_000;
/** Creating the repository takes seconds, and importing a large one a few minutes. */
export const REPOSITORY_LIMIT_MS = 15 * MINUTE;
export const PLANNING_LIMIT_MS = 2 * 60 * MINUTE;
/** An idle session is given this long to be resumed (error retries, boot recovery). */
export const PLANNING_IDLE_MS = 5 * MINUTE;

const parse = <T>(data: string): T => JSON.parse(data) as T;
const setupStopText: Record<string, string> = {
  ...SETUP_AGENT_STOP_REASONS,
  ...SETUP_HUB_STOP_REASONS,
};

/** The gate refused, or a function that asks it as well said so. */
export function held(project: Project, reason: string): Outcome {
  if (reason !== PROJECT_PAUSED) {
    return wait('held', { detail: automaticWorkRefusalDetail(project, reason) ?? reason });
  }
  const why = project.autonomy?.pausedReason;
  return wait('held', {
    detail: why ? `The project is paused: ${why}` : 'The project is paused.',
  });
}

// --- Plan -------------------------------------------------------------------

/** Since when each planning session has had nothing going on, also in `active_ms`. */
const idleSince = new Map<string, { at: number; active: number }>();

const planContext = ({ project, run, deps }: StepContext): LaunchPlanContext => ({
  project,
  description: run.description,
  publicUrl: deps.platform.publicUrl(project.id),
});

/** How the turn of the planning session ended, or null while it goes on. */
function planningEnd(ctx: StepContext, sessionId: string): PlanStepData['ended'] | null {
  const { ended } = parse<PlanStepData>(ctx.step.data);
  if (ended?.sessionId === sessionId) return ended;
  const { deps, now, step } = ctx;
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
  const since = idleSince.get(sessionId) ?? { at: now, active: step.active_ms };
  idleSince.set(sessionId, since);
  // On hold it is given up without being counted (`judgePlan`), so that a new one can begin.
  const idle = automaticWorkStop(ctx.project) ? now - since.at : step.active_ms - since.active;
  return idle < PLANNING_IDLE_MS ? null : over(null, session.last_turn_error ?? null);
}

/** Judge the plan by the board. */
function judgePlan(ctx: StepContext, ended: NonNullable<PlanStepData['ended']>): Outcome {
  const { sessionId, asked, error } = ended;
  idleSince.delete(sessionId);
  const epicId = plannedEpic(ctx.run);
  // Kept also when the attempt failed: the next one goes on with it.
  if (epicId !== ctx.run.epic_id) patchLaunchRun(ctx.project.id, { epic_id: epicId });
  const problem = asked || error ? null : launchPlanProblem(planContext(ctx), epicId);
  if (asked || error || problem) {
    const why = (asked ? `It asked a person: ${asked}` : (error ?? problem))!;
    const data: PlanStepData = { ended, problem: why };
    patchLaunchStep(ctx.project.id, 'plan', { data: JSON.stringify(data) });
    // A project on hold refuses its agents a new epic, which is no fault of the plan.
    const stop = asked ? null : automaticWorkStop(ctx.project);
    if (stop) {
      patchLaunchStep(ctx.project.id, 'plan', { counted: sessionId, active_ms: 0 });
      return held(ctx.project, stop.reason);
    }
    if (asked) return fail('plan_asked', sessionId, asked);
    return fail(error ? 'plan_session_failed' : 'plan_incomplete', sessionId, error ?? problem);
  }
  armLaunchPhases(epicId!);
  return done({ sessionId });
}

async function startPlanning(ctx: StepContext): Promise<Outcome> {
  const { deps, project, run, step, ownerUserId } = ctx;
  const goals = (await readProjectGoals(project, { fresh: true }).catch(() => null))?.document;
  const lastProblem = parse<PlanStepData>(step.data).problem ?? null;
  const agent = await ensureLeadDevAgent(project, deps, () => assertLaunchIsHere(ctx));
  assertLaunchIsHere(ctx);
  const epicId = plannedEpic(run);
  const sessionId = createLaunchSession(deps, { project, agent, ownerUserId, epicId });
  // First, so that a turn that ends at once finds its launch.
  patchLaunchStep(project.id, 'plan', { session_id: sessionId, data: '{}', active_ms: 0 });
  const about = planContext(ctx);
  startOutside(() =>
    startLaunchPlanning(deps, {
      ...about,
      ...{ agent, sessionId, epicId, lastProblem },
      goals: goals?.raw || null,
    }),
  );
  return wait('planning', { links: { sessionId } });
}

const plan: LaunchStep = {
  async look(ctx) {
    const { deps, project, step } = ctx;
    const { session_id: sessionId } = step;
    if (sessionId && step.counted !== sessionId) {
      const ended = planningEnd(ctx, sessionId);
      if (ended) return judgePlan(ctx, ended);
      const giveUp = () => {
        if (deps.isSessionBusy(sessionId)) deps.handleCancel?.(sessionId);
        return judgePlan(ctx, { sessionId, asked: null, error: 'It took too long.' });
      };
      return wait('planning', {
        links: { sessionId },
        limit: { ms: PLANNING_LIMIT_MS, then: giveUp },
      });
    }
    const ships = !!project.cwd && (!!project.githubRepo || isAgentHubHosted(project));
    if (!ships || !(await defaultBranchCommit(project))) {
      const none = () => fail('no_repository', `none:${step.started_at}`, null, { final: true });
      return wait('creating_repository', { limit: { ms: REPOSITORY_LIMIT_MS, then: none } });
    }
    return act(() => startPlanning(ctx));
  },
};

// --- Approve and start ------------------------------------------------------

/** The session the epic is started from: the one that planned it, or a new one without it. */
async function epicSession(ctx: StepContext): Promise<string> {
  const { project, run, deps, ownerUserId } = ctx;
  const { session_id: planned } = getLaunchStep(project.id, 'plan');
  const session = planned
    ? (getStmts().getSession.get(planned) as SessionRow | undefined)
    : undefined;
  if (session && !session.deleted_at && session.session_mode === 'scoping') return session.id;
  const agent = await ensureLeadDevAgent(project, deps, () => assertLaunchIsHere(ctx));
  assertLaunchIsHere(ctx);
  const id = createLaunchSession(deps, { project, agent, ownerUserId, epicId: run.epic_id });
  patchLaunchStep(project.id, 'plan', { session_id: id });
  return id;
}

/** Ask for the start under the rules an agent's own start has. It may wait for a person. */
async function startEpic(ctx: StepContext): Promise<Outcome> {
  const { deps, project, run, ownerUserId, now } = ctx;
  const epicId = run.epic_id!;
  const stmts = getStmts();
  const sessionId = await epicSession(ctx);
  assertLaunchIsHere(ctx);
  const result = await startOutside(() =>
    deps.startEpic(
      {
        stmts,
        broadcast: deps.broadcast,
        findProject: deps.findProject,
        agentProjectId: (id) => deps.findAgent(id)?.project?.id ?? null,
      },
      { projectId: project.id, epicId, sessionId, ownerUserId: ownerUserId ?? '' },
    ),
  );
  const approvalId = pendingEpicStartApproval(epicId);
  if (approvalId) {
    patchLaunchStep(project.id, 'approve_plan', { data: JSON.stringify({ approvalId }) });
    return wait('plan_approval', { links: { sessionId } });
  }
  if (result.ok) return done({ sessionId });
  if (result.code === PLAN_APPROVAL_REQUIRED) return wait('plan_approval');
  if (result.code === AGENT_EPIC_ALREADY_RUNNING) {
    return wait('other_epic_running', { detail: result.error });
  }
  if (result.code === PERSON_REQUIRED) return wait('autonomy_off');
  const refused = automaticWorkRefusal(project, 'epic', 'launch');
  if (refused && result.code === refused) return held(project, refused);
  return fail('epic_not_started', `start:${now}`, result.error, { links: { sessionId } });
}

const approvePlan: LaunchStep = {
  look(ctx) {
    const { project, run, step } = ctx;
    const epicId = run.epic_id;
    if (!epicId || !epicProgress(epicId)) return epicGone(epicId);
    const pending = pendingEpicStartApproval(epicId);
    if (epicPlanApproved(epicId)) return done();
    if (project.autonomy!.level === 'self_running') {
      // It was raised before the level changed. Allowing it later would start the epic again.
      if (pending) cancelApprovalRequest(pending, 'the project no longer asks for it');
      return done(undefined, true);
    }
    const { session_id: sessionId } = getLaunchStep(project.id, 'plan');
    if (pending) return wait('plan_approval', { links: { sessionId } });
    const { approvalId } = parse<{ approvalId?: string }>(step.data);
    const asked = approvalId && step.counted !== approvalId ? getApprovalRequest(approvalId) : null;
    if (asked?.resolution === 'deny') {
      return fail('plan_denied', asked.id, null, { final: true, links: { sessionId } });
    }
    // Started by an allowed request it would count as approved by now.
    if (asked?.status === 'allowed') {
      return fail('epic_not_started', asked.id, null, { links: { sessionId } });
    }
    // Never asked, or nobody answered: the request ended with its day or with a restart.
    return act(() => startEpic(ctx));
  },
};

const startEpicStep: LaunchStep = {
  look(ctx) {
    const { epic_id: epicId } = ctx.run;
    const progress = epicProgress(epicId);
    if (!epicId || !progress) return epicGone(epicId);
    const { manager_session_id: manager } = progress.epic;
    if (epicStart(epicId)) return done({ sessionId: manager });
    if (progress.open.length === 0) return done();
    return act(() => startEpic(ctx));
  },
};

// --- Build ------------------------------------------------------------------

const firstPhase: LaunchStep = {
  look({ run }) {
    const progress = epicProgress(run.epic_id);
    if (!progress) return epicGone(run.epic_id);
    return progress.phasesOver >= 1 ? done() : epicWait(progress);
  },
};

const build: LaunchStep = {
  look({ run }) {
    const progress = epicProgress(run.epic_id);
    if (!progress) return epicGone(run.epic_id);
    if (progress.open.length > 0) return epicWait(progress);
    if (progress.done === 0) {
      return fail('epic_cancelled', `cancelled:${run.epic_id}`, null, { final: true });
    }
    return progress.running ? wait('epic_finishing') : done();
  },
};

// --- Setups -----------------------------------------------------------------

/** What only the app can bring, so another phase may. */
const APP_LACKS = new Set<string>([
  'no_code',
  'no_test_command',
  'no_start_command',
  'finalize_not_set_up',
  'dev_server_not_set_up',
]);

/** Try again after the next phase, when there is one. */
function afterNextPhase(ctx: StepContext, evidence: string, detail: string): Outcome | null {
  const progress = epicProgress(ctx.run.epic_id);
  if (!progress || progress.open.length === 0) return null;
  patchLaunchStep(ctx.project.id, ctx.step.step, { counted: evidence });
  // The rest of the epic goes on until then (`launchHoldsEpic`).
  patchLaunchRun(ctx.project.id, { setup_after_phases: progress.phasesOver + 1 });
  return wait('setup_needs_more', { detail });
}

async function startSetup(ctx: StepContext, kind: SetupKind): Promise<Outcome> {
  const { deps, project, now, ownerUserId } = ctx;
  const started = await startOutside(() =>
    deps.startSetup(deps, { project, kind, fallbackOwnerUserId: ownerUserId }),
  );
  assertLaunchIsHere(ctx);
  if (started.ok) return wait('setup_running', { links: { sessionId: started.sessionId } });
  const { code, error } = started;
  if (code === 'setup_in_progress') return wait('setup_running', { detail: error });
  if (!(code in SETUP_START_REFUSALS)) return held(project, code);
  const evidence = `refused:${now}`;
  return (
    (APP_LACKS.has(code) && afterNextPhase(ctx, evidence, error)) ||
    fail('setup_not_started', evidence, error)
  );
}

function setup(kind: SetupKind, rowId: string): LaunchStep {
  return {
    async look(ctx) {
      const { deps, project, run, step } = ctx;
      const progress = epicProgress(run.epic_id);
      if (!progress) return epicGone(run.epic_id);
      const record = readSetupRecords(deps, project)[kind];
      const links = { sessionId: record?.sessionId ?? null };
      if (record?.status === 'running' || record?.status === 'finalizing') {
        return wait('setup_running', { links });
      }
      if (record?.finalize.status === 'passed' && !record.finalize.mergedAt) {
        return wait('setup_merging', { links });
      }
      const rows = await deps.readSetupStatus(deps, project, { fresh: true });
      const row = rows?.find((r) => r.id === rowId);
      // One that fails although it is set up is for the agents that build, not for a setup.
      const isSetUp = !!row && row.state !== 'missing' && (row.state !== 'failing' || !row.start);
      if (isSetUp) return done(links);
      const own =
        record && Date.parse(record.startedAt) >= step.started_at! ? record.sessionId : null;
      if (own && step.counted !== own) {
        if (record!.status === 'complete') {
          return fail('setup_not_effective', own, row?.reason ?? null, { links });
        }
        const why = [record!.reason && setupStopText[record!.reason], record!.detail]
          .filter(Boolean)
          .join(' ');
        const later = APP_LACKS.has(record!.reason ?? '') && afterNextPhase(ctx, own, why);
        return later || fail('setup_stopped', own, why, { links });
      }
      if (progress.open.length > 0 && progress.phasesOver < run.setup_after_phases) {
        const stalled = epicWait(progress);
        return stalled.kind === 'wait' && stalled.code !== 'epic_building'
          ? stalled
          : wait('setup_needs_more', { detail: step.detail });
      }
      return act(() => startSetup(ctx, kind));
    },
  };
}

/** The board exists before the first step, so that pages show it at once. */
export const ensureLaunchBoard = (projectId: string): void =>
  void getOrCreateBoard(getStmts(), projectId);

export const EPIC_STEPS = {
  plan,
  approve_plan: approvePlan,
  start_epic: startEpicStep,
  first_phase: firstPhase,
  setup_checks: setup('finalize', 'finalize_checks'),
  setup_dev_server: setup('dev_server', 'dev_server'),
  setup_qa: setup('qa', 'qa_readiness'),
  build,
};

/** Test seam. */
export function __resetLaunchPlanning(): void {
  idleSince.clear();
}
