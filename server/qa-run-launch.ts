/**
 * Start a QA run end to end: check the environment it tests, queue the run,
 * open a fresh hidden QA session seeded with the in-scope cases, and mark the
 * run running. The session is archived when the run ends
 * (`qa-run-session-archive.ts`).
 *
 * If the session cannot be started the run is cancelled, so it never blocks
 * the plan as a phantom active run. Lifecycle refusals (`not_approved`,
 * `run_active`, `nothing_to_rerun`, ...) are thrown as `QaStatusError`.
 */
import { randomUUID } from 'crypto';
import { currentDbHandle, getDb, getStmts, withDbHandle } from './db.js';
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
import { buildQaRunSeed } from './qa-run-kickoff.js';
import { cancelQaRun, markQaRunRunning, qaRunCaseIds, startQaRun } from './qa-status.js';
import { abandonUnseededSession, kickoffSeededTurn } from './seeded-session-kickoff.js';
import { setSessionOwner } from './session-ownership.js';
import type { QaPlanRow, QaRunRow, QaRunScope, RouteDeps } from './types.js';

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
  const byId = new Map(s.listQaCasesByPlan.all(plan.id).map((c) => [c.id, c]));
  const cases = qaRunCaseIds(run).flatMap((id) => byId.get(id) ?? []);
  // In the same step as the seed, which gives the agent the usernames.
  startQaRunCredentials(run.id, project.id);
  const seed = buildQaRunSeed({
    project,
    plan: started.plan,
    run,
    cases,
    headSha,
    environments: listQaEnvironments(project.id),
    note: opts.seedNote,
    caseNotes: opts.caseNotes,
  });
  const sessionId = randomUUID();
  try {
    const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, opts.ownerUserId);
    // QA sessions never get a worktree: they are read-only on code.
    s.createSession.run(
      sessionId,
      agent.id,
      `[QA run #${run.iteration}] ${plan.title}`.slice(0, 100),
      engine,
      model,
      0,
      0,
      1,
    );
    // Hidden before anything broadcasts about it: the broadcast filter caches
    // hidden-ness on first sight. The run is read on the QA page, not in chat.
    s.markSessionHidden.run(sessionId);
    setSessionOwner(sessionId, opts.ownerUserId);
    s.updateSessionMode.run('qa', sessionId);
    s.setQaRunSession.run(sessionId, run.id);
    bindQaEnvironmentRun(run.id, sessionId, org);
    markQaRunRunning(run.id);
    await kickoffSeededTurn({
      handleChat: deps.handleChat,
      agentId: agent.id,
      sessionId,
      content: seed,
      // A cancel that lands before the seed persists drops the turn.
      acceptTurn: () => s.getQaRun.get(run.id)?.status === 'running',
    });
  } catch (e) {
    console.error('[qa] run session failed to start:', e);
    s.setQaRunSession.run(null, run.id);
    abandonUnseededSession(s, sessionId);
    unbindQaEnvironmentRun(run.id, sessionId);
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
