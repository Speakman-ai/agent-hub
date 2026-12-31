/**
 * Start a QA run end to end: check the environment it tests, queue the run,
 * open a fresh hidden QA session seeded with the in-scope cases, and mark the
 * run running. The session is archived when the run ends
 * (`qa-run-session-archive.ts`).
 *
 * If the session cannot be started the run is cancelled, so it never blocks
 * the plan as a phantom active run. Lifecycle refusals (`not_approved`,
 * `run_active`, `nothing_to_rerun`, ...) are thrown as `QaStatusError`.
 *
 * `relaunchQaRunSession` gives a run whose engine failed a fresh session for the
 * cases that have no result yet. The run, its results and its environment stay.
 */
import { randomUUID } from 'crypto';
import { currentDbHandle, getDb, withDbHandle, type DbHandle } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { findProjectQaAgent } from './qa-agent-prompt.js';
import { listQaEnvironments } from './qa-environments.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import {
  bindQaEnvironmentRun,
  qaEnvironmentGoneReason,
  unbindQaEnvironmentRun,
} from './qa-run-preview-target.js';
import { startQaRunCredentials } from './qa-run-credentials.js';
import { buildQaRunSeed, SECOND_ATTEMPT_NOTE } from './qa-run-kickoff.js';
import { pickQaRetryEngine } from './qa-run-retry-engine.js';
import { cancelQaRun, markQaRunRunning, qaRunCaseIds, startQaRun } from './qa-status.js';
import { abandonUnseededSession, kickoffSeededTurn } from './seeded-session-kickoff.js';
import { setSessionOwner } from './session-ownership.js';
import type {
  Agent,
  Project,
  QaPlanRow,
  QaRunRow,
  QaRunScope,
  RouteDeps,
  SessionRow,
} from './types.js';

export type QaRunLaunchDeps = Pick<
  RouteDeps,
  'findProject' | 'broadcast' | 'handleChat' | 'config'
>;

export type QaRunLaunchResult =
  | { ok: true; plan: QaPlanRow; run: QaRunRow; sessionId: string; agentId: string }
  | {
      ok: false;
      status: 404 | 409 | 502 | 503;
      code:
        | 'no_project'
        | 'no_qa_agent'
        | 'chat_unavailable'
        | 'environment_unavailable'
        | 'org_changed'
        | 'spawn_failed';
      error: string;
      runId?: string;
    };

type EnvironmentCheck = { ok: true; headSha: string } | Extract<QaRunLaunchResult, { ok: false }>;

/** Whether the environment exists, belongs to the project and is ready. */
async function checkEnvironment(
  environmentId: string,
  projectId: string,
): Promise<EnvironmentCheck> {
  const refuse = (error: string): EnvironmentCheck => ({
    ok: false,
    status: 409,
    code: 'environment_unavailable',
    error,
  });
  const service = finalizeQaEnvironments();
  // Asks the runner, so a stack that died since it became ready is noticed.
  const env = await service.status(environmentId);
  if (!env || env.projectId !== projectId) {
    return refuse(`This project has no Finalize QA environment ${environmentId}.`);
  }
  const gone = qaEnvironmentGoneReason(service, env.id);
  if (gone) return refuse(gone);
  return { ok: true, headSha: env.headSha };
}

/** What a fresh session for the run needs again. */
interface LaunchedRun {
  deps: QaRunLaunchDeps;
  org: DbHandle;
  project: Project;
  agent: Agent;
  ownerUserId: string | null;
  seedNote?: string;
  caseNotes?: ReadonlyMap<string, string>;
}

/** By run id, for as long as somebody watches the run. */
const launchedRuns = new Map<string, LaunchedRun>();

export function forgetQaRunLaunch(runId: string): void {
  launchedRuns.delete(runId);
}

/**
 * Open a hidden QA session for the cases of `run` that have no result yet, make it
 * the run's session and send it its first message. Resolves once that is accepted.
 */
async function openQaSession(
  { deps, org, project, agent, ownerUserId, seedNote, caseNotes }: LaunchedRun,
  at: { run: QaRunRow; sessionId: string; engine: string; model: string; note?: string },
): Promise<void> {
  const { stmts: s } = org;
  const { run, sessionId } = at;
  const plan = s.getQaPlan.get(run.plan_id)!;
  const judged = new Set(s.listQaResultsByRun.all(run.id).map((r) => r.case_id));
  const byId = new Map(s.listQaCasesByPlan.all(plan.id).map((c) => [c.id, c]));
  const cases = qaRunCaseIds(run).flatMap((id) => (judged.has(id) ? [] : (byId.get(id) ?? [])));
  // In the same step as the seed, which gives the agent the usernames.
  startQaRunCredentials(run.id, project.id);
  const notes = new Set([seedNote, at.note].map((n) => n?.trim()).filter(Boolean));
  const seed = buildQaRunSeed({
    project,
    plan,
    run,
    cases,
    headSha: run.head_sha!,
    environments: listQaEnvironments(project.id),
    note: [...notes].join('\n\n'),
    caseNotes,
  });
  // QA sessions never get a worktree: they are read-only on code.
  s.createSession.run(
    sessionId,
    agent.id,
    `[QA run #${run.iteration}] ${plan.title}`.slice(0, 100),
    at.engine,
    at.model,
    0,
    0,
    1,
  );
  // Hidden before anything broadcasts about it: the broadcast filter caches
  // hidden-ness on first sight. The run is read on the QA page, not in chat.
  s.markSessionHidden.run(sessionId);
  setSessionOwner(sessionId, ownerUserId);
  s.updateSessionMode.run('qa', sessionId);
  moveQaRunToSession(org, run.id, sessionId);
  bindQaEnvironmentRun(run.id, sessionId, org);
  markQaRunRunning(run.id);
  await kickoffSeededTurn({
    handleChat: deps.handleChat!,
    agentId: agent.id,
    sessionId,
    content: seed,
    // A cancel that lands before the seed persists drops the turn.
    acceptTurn: () => s.getQaRun.get(run.id)?.status === 'running',
  });
}

/**
 * Make `sessionId` the run's session. The screenshots of the results go along: they
 * are read as artifacts of the run's session, and only that one is kept.
 */
function moveQaRunToSession(org: DbHandle, runId: string, sessionId: string): void {
  org.db.transaction(() => {
    const from = org.stmts.getQaRun.get(runId)?.session_id;
    org.stmts.setQaRunSession.run(sessionId, runId);
    if (!from) return;
    org.db.prepare('UPDATE artifacts SET session_id = ? WHERE session_id = ?').run(sessionId, from);
  })();
}

export type QaRelaunchResult =
  | { ok: true; sessionId: string }
  /** `environment_gone`: `reason` says why, and no other try can help. */
  | { ok: false; code: 'environment_gone' | 'run_over' | 'failed'; reason: string };

/**
 * Go on with a run whose agent's engine failed: a fresh session, in the same
 * environment, for the cases without a result. When it cannot be started the run
 * keeps the session it had. Call it in the active organization.
 */
export async function relaunchQaRunSession(
  runId: string,
  failure: { error: string; lastRetry: boolean },
): Promise<QaRelaunchResult> {
  const launched = launchedRuns.get(runId);
  const refuse = (code: 'environment_gone' | 'run_over' | 'failed', reason: string) =>
    ({ ok: false, code, reason }) as const;
  if (!launched) return refuse('failed', failure.error);
  const { deps, org, project, agent, ownerUserId } = launched;
  const { stmts: s } = org;
  const environmentId = s.getQaRun.get(runId)?.finalize_environment_id ?? '';
  const pending = withDbHandle(org, () => checkEnvironment(environmentId, project.id));
  const environment = await pending;
  if (!environment.ok) return refuse('environment_gone', environment.error);

  const failedId = s.getQaRun.get(runId)?.session_id;
  const failed = failedId ? (s.getSession.get(failedId) as SessionRow | undefined) : undefined;
  if (!failed) return refuse('failed', failure.error);
  const engine = await pickQaRetryEngine({
    config: deps.config,
    agent,
    ownerUserId,
    failed,
    ...failure,
  });
  // The chat turn runs in the active org, as at launch.
  if (getDb() !== org.db) {
    return refuse('failed', 'The active organization changed while QA was starting again.');
  }
  const run = s.getQaRun.get(runId);
  if (run?.status !== 'running') return refuse('run_over', 'The QA run is over.');

  const sessionId = randomUUID();
  try {
    await openQaSession(launched, { run, sessionId, ...engine, note: SECOND_ATTEMPT_NOTE });
  } catch (e) {
    console.error(`[qa] a fresh session for run ${runId} failed to start:`, e);
    if (s.getQaRun.get(runId)?.session_id === sessionId) moveQaRunToSession(org, runId, failed.id);
    abandonUnseededSession(s, sessionId);
    unbindQaEnvironmentRun(runId, sessionId);
    bindQaEnvironmentRun(runId, failed.id, org);
    return refuse(
      'failed',
      `A fresh QA session could not be started: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  console.warn(
    `[qa] run=${runId}: went on in session ${sessionId} (${engine.engine}) after the engine failed in ${failed.id}`,
  );
  s.softDeleteSession.run(failed.id);
  deps.broadcast({ type: 'session_deleted', sessionId: failed.id });
  return { ok: true, sessionId };
}

export async function launchQaRun(
  deps: QaRunLaunchDeps,
  plan: QaPlanRow,
  opts: {
    scope?: QaRunScope;
    /** With scope `failed_only`: only these of the cases that did not pass. */
    caseIds?: readonly string[];
    startedBy: string | null;
    ownerUserId: string | null;
    /** Extra instructions for the seed (see `buildQaRunSeed`). */
    seedNote?: string;
    /** Extra lines under a case in the seed, by case id. */
    caseNotes?: ReadonlyMap<string, string>;
    /**
     * The environment to test: ready, and of the plan's project. No route may
     * take it from a request.
     */
    environmentId: string;
    /** Cases the agent is given first, ahead of the others in plan order. */
    firstCaseIds?: readonly string[];
    /**
     * Called synchronously once the run row exists, before its agent is
     * dispatched, so a caller can link the run before any result, turn end,
     * or finish for it can arrive.
     */
    onRunCreated?: (run: QaRunRow) => void;
  },
): Promise<QaRunLaunchResult> {
  const project = deps.findProject(plan.project_id);
  if (!project) {
    return { ok: false, status: 404, code: 'no_project', error: 'Project not found' };
  }
  const agent = findProjectQaAgent(project);
  if (!agent) {
    return {
      ok: false,
      status: 409,
      code: 'no_qa_agent',
      error: 'This project has no QA agent. Add an agent with the qa role first.',
    };
  }
  if (!deps.handleChat) {
    return {
      ok: false,
      status: 503,
      code: 'chat_unavailable',
      error: 'Chat is unavailable on this server',
    };
  }

  // Everything below belongs to the org the launch began in.
  const org = currentDbHandle();
  const s = org.stmts;
  const environment = await checkEnvironment(opts.environmentId, project.id);
  if (!environment.ok) return environment;
  const { headSha } = environment;
  // The chat turn below runs in the active org, so a launch whose org changed
  // while the runner answered cannot continue. Nothing has been written yet.
  if (getDb() !== org.db) {
    return {
      ok: false,
      status: 409,
      code: 'org_changed',
      error: 'The active organization changed while the QA run was starting.',
    };
  }

  const started = startQaRun(plan.id, {
    scope: opts.scope,
    caseIds: opts.caseIds,
    firstCaseIds: opts.firstCaseIds,
    startedBy: opts.startedBy,
  });
  s.setQaRunFinalizeEnvironment.run(opts.environmentId, headSha, started.run.id);
  const run = s.getQaRun.get(started.run.id)!;
  opts.onRunCreated?.(run);
  const launched: LaunchedRun = {
    deps,
    org,
    project,
    agent,
    ownerUserId: opts.ownerUserId,
    seedNote: opts.seedNote,
    caseNotes: opts.caseNotes,
  };
  const sessionId = randomUUID();
  try {
    const engine = resolveAgentSpawnEngineAndModel(deps.config, agent, opts.ownerUserId);
    launchedRuns.set(run.id, launched);
    await openQaSession(launched, { run, sessionId, ...engine });
  } catch (e) {
    console.error('[qa] run session failed to start:', e);
    s.setQaRunSession.run(null, run.id);
    abandonUnseededSession(s, sessionId);
    unbindQaEnvironmentRun(run.id, sessionId);
    forgetQaRunLaunch(run.id);
    const current = s.getQaRun.get(run.id);
    if (current && (current.status === 'queued' || current.status === 'running')) {
      withDbHandle(org, () => cancelQaRun(run.id));
    }
    deps.broadcast({
      type: 'qa_update',
      projectId: plan.project_id,
      planId: plan.id,
      action: 'run_cancelled',
      runId: run.id,
    });
    return {
      ok: false,
      status: 502,
      code: 'spawn_failed',
      error: `Failed to start the QA run session: ${e instanceof Error ? e.message : String(e)}`,
      runId: run.id,
    };
  }
  deps.broadcast({
    type: 'qa_update',
    projectId: plan.project_id,
    planId: plan.id,
    action: 'run_started',
    runId: run.id,
  });
  return {
    ok: true,
    plan: s.getQaPlan.get(plan.id)!,
    run: s.getQaRun.get(run.id)!,
    sessionId,
    agentId: agent.id,
  };
}
