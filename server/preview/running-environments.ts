/**
 * What the "Running environments" admin page shows: every QA, PR and production
 * environment of one organization that exists or may still exist, and what the sweep
 * (environment-reaper.ts) did lately.
 *
 * QA and PR environments are read from that organization's database. The sweep's log covers
 * all organizations, so entries of the others are left out, and entries nobody
 * can be named for are listed without their details. A project the viewer has no
 * access to is listed as hidden: an admin can see and stop its environment, but
 * not read its name, branch or errors.
 */
import type {
  EnvironmentProjectRef,
  EnvironmentSweepWire,
  RunningEnvironmentWire,
} from '../../shared/utils/runningEnvironments.js';
import type { DbHandle } from '../db.js';
import { resolveRunnerBackendKind } from '../finalize/runner-backend.js';
import { getRunnerJobStatus } from '../finalize/runner-queue.js';
import { resolveQaEnvironmentLimits } from '../finalize/qa-environment-slots.js';
import { createQaEnvironmentStore, type QaEnvironment } from '../finalize/qa-environment-store.js';
import { canViewProject, type VisibilityCaller } from '../project-visibility.js';
import type { Project } from '../types.js';
import {
  listEnvironmentCleanups,
  type EnvironmentCleanupRecord,
} from './environment-cleanup-log.js';
import { isCleanupStuck } from './environment-cleanup-stuck.js';
import { listOpenInstances, type ProductionInstance } from './production-environment-store.js';
import { isLive, resolvePrEnvironmentLimits } from './pr-environment-limits.js';
import { createPrEnvironmentStore, type PrEnvironmentRow } from './pr-environments.js';

const DAY_MS = 24 * 60 * 60_000;
/** The log keeps 500 rows; the page lists the latest of this org. */
const SWEEP_ENTRIES = 50;
const SWEEP_LOG_ROWS = 500;

export interface RunningEnvironmentsContext {
  org: DbHandle;
  orgId: string;
  /** Every organization of this Hub. An entry of any other id counts as unknown. */
  orgIds: ReadonlySet<string>;
  findProject: (id: string) => Project | null;
  caller: VisibilityCaller;
  now: number;
}

/** PR environments that exist, or may still. A failed or stopped one is gone once cleaned up. */
export function listRunningPrEnvironments(org: DbHandle): PrEnvironmentRow[] {
  return createPrEnvironmentStore(org.db)
    .listUnsettled()
    .filter((row) => isLive(row) || row.cleanup_pending === 1);
}

const shortSha = (sha: string) => sha.slice(0, 7);

function projectRef(ctx: RunningEnvironmentsContext, id: string): EnvironmentProjectRef {
  const project = ctx.findProject(id);
  // Whether a removed project was private is no longer known.
  if (!project) return ctx.caller.localBypass ? { state: 'gone', id } : { state: 'hidden' };
  if (!canViewProject(project, ctx.caller)) return { state: 'hidden' };
  return { state: 'known', id, name: project.name || id };
}

/** The fleet machine that took the job, null for a queued one or one on this host. */
function fleetMachine(ref: string | null): { fleet: boolean; runner: string | null } {
  const job = ref ? getRunnerJobStatus(ref) : null;
  // No ref yet: it will go wherever new ones go.
  const fleet = ref ? job !== null : resolveRunnerBackendKind() === 'remote';
  return { fleet, runner: job?.claimedBy ?? null };
}

function fromQa(ctx: RunningEnvironmentsContext, env: QaEnvironment): RunningEnvironmentWire {
  const project = projectRef(ctx, env.projectId);
  const visible = project.state !== 'hidden';
  const session =
    visible && env.sessionId
      ? (ctx.org.db
          .prepare(
            'SELECT id, agent_id AS agentId FROM sessions WHERE id = ? AND deleted_at IS NULL',
          )
          .get(env.sessionId) as { id: string; agentId: string } | undefined)
      : undefined;
  return {
    kind: 'qa',
    id: env.id,
    project,
    purpose: env.ownerKind === 'readiness_check' ? 'readiness' : 'finalize',
    runId: visible && env.ownerKind === 'finalize_run' ? env.runId : null,
    session: session ?? null,
    prNumber: null,
    commit: visible ? shortSha(env.headSha) : null,
    runsOn: env.runnerKind === 'remote' ? 'fleet' : 'hub',
    runner: env.runnerKind === 'remote' ? fleetMachine(env.runnerRef).runner : null,
    status: env.status,
    waitingReason: env.waitingReason,
    createdAt: env.createdAt,
    deadlineAt:
      env.waitingReason === null
        ? env.deadlineAt
        : env.createdAt + resolveQaEnvironmentLimits().waitMs,
    cleanup:
      env.cleanup === 'pending'
        ? cleanupWire(ctx, visible, {
            attempts: env.cleanupAttempts,
            since: env.cleanupSince ?? env.createdAt,
            nextAt: env.cleanupNextAt,
            error: env.cleanupError,
          })
        : null,
    canStop: true,
  };
}

function fromPr(ctx: RunningEnvironmentsContext, row: PrEnvironmentRow): RunningEnvironmentWire {
  const project = projectRef(ctx, row.project_id);
  const visible = project.state !== 'hidden';
  const stored = ctx.findProject(row.project_id);
  const { maxLifetimeDays } = resolvePrEnvironmentLimits(stored);
  const machine = fleetMachine(row.runner_ref);
  return {
    kind: 'pr',
    id: row.id,
    project,
    purpose: null,
    runId: null,
    session: null,
    prNumber: visible ? row.pr_number : null,
    commit: visible ? shortSha(row.head_sha) : null,
    runsOn: machine.fleet ? 'fleet' : 'hub',
    runner: machine.runner,
    status: row.status,
    waitingReason: null,
    createdAt: row.created_at,
    deadlineAt:
      maxLifetimeDays > 0 ? (row.renewed_at ?? row.created_at) + maxLifetimeDays * DAY_MS : null,
    cleanup:
      row.cleanup_pending === 1
        ? cleanupWire(ctx, visible, {
            attempts: row.cleanup_attempts,
            since: row.cleanup_since ?? row.updated_at,
            nextAt: null,
            error: row.cleanup_error,
          })
        : null,
    // The PR service needs the project to tear one down.
    canStop: stored !== null,
  };
}

/** The live app of a self-running project. It has no time limit, and nothing here ends it but a person. */
function fromProduction(
  ctx: RunningEnvironmentsContext,
  i: ProductionInstance,
): RunningEnvironmentWire {
  const project = projectRef(ctx, i.projectId);
  const visible = project.state !== 'hidden';
  const stopping = i.stopRequestedAt !== null;
  return {
    kind: 'production',
    id: i.id,
    project,
    purpose: null,
    runId: null,
    session: null,
    prNumber: null,
    commit: visible && i.commitSha ? shortSha(i.commitSha) : null,
    runsOn: 'production_host',
    runner: i.hostInstanceId,
    status: i.state,
    waitingReason: visible ? i.detail : null,
    createdAt: i.createdAt,
    deadlineAt: null,
    cleanup: stopping
      ? cleanupWire(ctx, visible, {
          attempts: 0,
          since: i.stopRequestedAt!,
          nextAt: null,
          error: null,
        })
      : null,
    canStop: !stopping,
  };
}

function cleanupWire(
  ctx: RunningEnvironmentsContext,
  visible: boolean,
  cleanup: Omit<NonNullable<RunningEnvironmentWire['cleanup']>, 'stuck'>,
): RunningEnvironmentWire['cleanup'] {
  return {
    ...cleanup,
    error: visible ? cleanup.error : null,
    stuck: isCleanupStuck(cleanup, ctx.now),
  };
}

export function readRunningEnvironments(ctx: RunningEnvironmentsContext): RunningEnvironmentWire[] {
  const all = [
    ...createQaEnvironmentStore(ctx.org.db)
      .listOwed()
      .map((env) => fromQa(ctx, env)),
    ...listRunningPrEnvironments(ctx.org).map((row) => fromPr(ctx, row)),
    ...listOpenInstances()
      .filter((i) => i.orgId === ctx.orgId)
      .map((i) => fromProduction(ctx, i)),
  ];
  // What needs attention first, then the newest.
  const rank = (e: RunningEnvironmentWire) => (e.cleanup?.stuck ? 0 : e.cleanup ? 1 : 2);
  return all.sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt);
}

/**
 * The environment a sweep entry was, if its organization has a record of it. An
 * older build of a pull request has none: its row moved on to a newer ref. With
 * no `projectId` nobody can say who may read the entry's error or ref.
 */
export function findSweptEnvironment(
  db: DbHandle['db'],
  ref: string,
): Pick<NonNullable<EnvironmentSweepWire['owner']>, 'kind' | 'prNumber' | 'commit'> & {
  projectId: string | null;
} {
  const qa = db
    .prepare('SELECT project_id, head_sha FROM finalize_qa_environments WHERE runner_ref = ?')
    .get(ref) as { project_id: string; head_sha: string } | undefined;
  if (qa) {
    return {
      kind: 'qa',
      projectId: qa.project_id,
      prNumber: null,
      commit: shortSha(qa.head_sha),
    };
  }
  const pr = db
    .prepare(
      `SELECT project_id, pr_number FROM pr_environments
        WHERE runner_ref = @ref OR json_extract(cleanup_target, '$.runnerRef') = @ref`,
    )
    .get({ ref }) as { project_id: string; pr_number: number } | undefined;
  if (pr) {
    // The row moves on to newer commits, so its commit may not be this one's.
    return { kind: 'pr', projectId: pr.project_id, prNumber: pr.pr_number, commit: null };
  }
  return { kind: null, projectId: null, prNumber: null, commit: null };
}

function fromSweep(
  ctx: RunningEnvironmentsContext,
  record: EnvironmentCleanupRecord,
): EnvironmentSweepWire {
  const { outcome, kind, reason, attempts, lastAt: at } = record;
  const entry = { outcome, kind, reason, attempts, at };
  if (record.orgId !== ctx.orgId) return { ...entry, owner: null, error: null };
  const { projectId, ...env } = findSweptEnvironment(ctx.org.db, record.ref);
  const project = projectId === null ? null : projectRef(ctx, projectId);
  const readable = project ? project.state !== 'hidden' : ctx.caller.localBypass === true;
  if (!readable) {
    return {
      ...entry,
      error: null,
      owner: { kind: env.kind, project, prNumber: null, commit: null, ref: null },
    };
  }
  return { ...entry, error: record.detail, owner: { ...env, project, ref: record.ref } };
}

export function readEnvironmentSweep(ctx: RunningEnvironmentsContext): {
  removed24h: number;
  removed7d: number;
  entries: EnvironmentSweepWire[];
} {
  const records = listEnvironmentCleanups(SWEEP_LOG_ROWS).filter(
    ({ orgId }) => orgId === ctx.orgId || orgId === null || !ctx.orgIds.has(orgId),
  );
  const removedSince = (ms: number) =>
    records.filter((r) => r.outcome === 'removed' && r.lastAt > ctx.now - ms).length;
  const recent = records.filter((r) => r.outcome !== 'removed' || r.lastAt > ctx.now - 7 * DAY_MS);
  return {
    removed24h: removedSince(DAY_MS),
    removed7d: removedSince(7 * DAY_MS),
    entries: [
      ...recent.filter((r) => r.outcome === 'failed'),
      ...recent.filter((r) => r.outcome !== 'failed'),
    ]
      .slice(0, SWEEP_ENTRIES)
      .map((r) => fromSweep(ctx, r)),
  };
}
