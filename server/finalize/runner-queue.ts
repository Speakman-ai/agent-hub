/**
 * Control-plane queue ops for the multi-tenant runner fleet.
 *
 * Backed by the shared `orgs.db` (see runner-queue-schema.ts). The remote
 * RunnerBackend enqueues a job here; a pull-based agent claims it, streams steps
 * back, and reports the result, which the backend mirrors into the per-org
 * `agent-hub.db` run state.
 *
 * EXCEPTION: the append-only `runner_job_logs` spool (append/prune/stats helpers
 * below) lives in its own `runner-logs.db`, not orgs.db — it is a hot-write
 * flood table whose checkpoints stalled orgs.db (spec hot-write-isolation). Those
 * helpers use `getRunnerJobLogsDb()`; everything else here uses `getOrgsDb()`.
 *
 * CONCURRENCY: claim is an atomic conditional `UPDATE ... WHERE state='queued'
 * ... RETURNING`. This is race-free ONLY because better-sqlite3 serializes
 * writers within one process. If the control plane is ever sharded across
 * processes/hosts, this assumption breaks — revisit with a real lock/queue.
 */
import { randomUUID } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import { getRunnerJobLogsDb, RUNNER_JOB_LOGS_CHECKPOINT_LABEL } from './runner-logs-db.js';
import { isWalUnderPressureLabel } from '../db-checkpoint.js';
import type { RunnerJobKind, RunnerJobState } from './runner-queue-schema.js';
import { isProductionHostClass } from './runner-images.js';

export interface EnqueueRunnerJobInput {
  orgId: string;
  projectId: string;
  runId: string;
  jobId: string;
  matrixKey: string;
  image: string;
  /** Serialized JobClaimSpec WITHOUT secrets (worktreeRef, env, steps, …). */
  specJson: string;
  secretsRef?: string | null;
  runnerClass?: string;
  /** 'shared' (any agent) or a specific org_id for a dedicated pool. */
  orgScope?: string;
  priority?: number;
  /** Defaults to `job`. */
  kind?: RunnerJobKind;
  /**
   * Row id to use instead of a fresh one, for callers that record the id
   * before the job exists (write-ahead ownership).
   */
  id?: string;
  now: number;
}

export interface ClaimedRunnerJob {
  id: string;
  kind: RunnerJobKind;
  orgId: string;
  projectId: string;
  runId: string;
  jobId: string;
  matrixKey: string;
  image: string;
  specJson: string;
  secretsRef: string | null;
  attempt: number;
  leaseExpiresAt: number;
}

interface RunnerJobRow {
  id: string;
  org_id: string;
  project_id: string;
  run_id: string;
  job_id: string;
  matrix_key: string;
  image: string;
  spec_json: string;
  secrets_ref: string | null;
  attempt: number;
  lease_expires_at: number;
  kind: RunnerJobKind | null;
  state: RunnerJobState;
}

/** Insert a queued job. Returns the queue job id. */
export function enqueueRunnerJob(input: EnqueueRunnerJobInput): string {
  const forProductionHost = isProductionHostClass(input.runnerClass ?? 'default');
  if (forProductionHost !== (input.kind === 'production_app')) {
    throw new Error('Production app work runs on production hosts, and nothing else does.');
  }
  const id = input.id ?? randomUUID();
  getOrgsDb()
    .prepare(
      `INSERT INTO runner_jobs
         (id, org_id, project_id, run_id, job_id, matrix_key, state, image,
          runner_class, org_scope, priority, spec_json, secrets_ref, attempt, enqueued_at, kind)
       VALUES
         (@id, @orgId, @projectId, @runId, @jobId, @matrixKey, 'queued', @image,
          @runnerClass, @orgScope, @priority, @specJson, @secretsRef, 0, @now, @kind)`,
    )
    .run({
      id,
      orgId: input.orgId,
      projectId: input.projectId,
      runId: input.runId,
      jobId: input.jobId,
      matrixKey: input.matrixKey,
      image: input.image,
      runnerClass: input.runnerClass ?? 'default',
      orgScope: input.orgScope ?? 'shared',
      priority: input.priority ?? 0,
      specJson: input.specJson,
      secretsRef: input.secretsRef ?? null,
      kind: input.kind ?? 'job',
      now: input.now,
    });
  return id;
}

/** Host and port a ready environment job serves on (reachable from the Hub). */
export interface RunnerEnvironmentEndpoint {
  host: string;
  port: number;
}

/** Durable view of one queue row, for watchers that outlive a Hub process. */
export interface RunnerJobStatus {
  id: string;
  kind: RunnerJobKind;
  state: RunnerJobState;
  endpoint: RunnerEnvironmentEndpoint | null;
  detail: string | null;
  claimedBy: string | null;
  enqueuedAt: number;
  runnerClass: string;
}

function parseEndpoint(raw: string | null): RunnerEnvironmentEndpoint | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<RunnerEnvironmentEndpoint>;
    return typeof v.host === 'string' && typeof v.port === 'number'
      ? { host: v.host, port: v.port }
      : null;
  } catch {
    return null;
  }
}

/** Read one queue row, or null when it does not exist. */
export function getRunnerJobStatus(jobId: string): RunnerJobStatus | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT id, kind, state, endpoint, detail, claimed_by, enqueued_at, runner_class
         FROM runner_jobs WHERE id=?`,
    )
    .get(jobId) as
    | {
        id: string;
        kind: RunnerJobKind | null;
        state: RunnerJobState;
        endpoint: string | null;
        detail: string | null;
        claimed_by: string | null;
        enqueued_at: number;
        runner_class: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind ?? 'job',
    state: row.state,
    endpoint: parseEndpoint(row.endpoint),
    detail: row.detail,
    claimedBy: row.claimed_by,
    enqueuedAt: row.enqueued_at,
    runnerClass: row.runner_class ?? 'default',
  };
}

/** When a job ended, or null while it has not, or is not known. */
export function runnerJobEndedAt(jobId: string): number | null {
  return (getOrgsDb().prepare('SELECT ended_at FROM runner_jobs WHERE id = ?').pluck().get(jobId) ??
    null) as number | null;
}

/**
 * Record the endpoint of a healthy environment (or desktop) job. Only the claiming agent of
 * a live `environment` row may set it. Returns false otherwise (the row was
 * stopped meanwhile, or the caller does not own it).
 */
export function setRunnerEnvironmentEndpoint(args: {
  jobId: string;
  agentId: string;
  endpoint: RunnerEnvironmentEndpoint;
  now: number;
}): boolean {
  const res = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET endpoint=@endpoint, state='running', heartbeat_at=@now
        WHERE id=@jobId AND claimed_by=@agentId AND kind IN ('environment','desktop')
          AND state IN ('claimed','running')`,
    )
    .run({
      jobId: args.jobId,
      agentId: args.agentId,
      endpoint: JSON.stringify(args.endpoint),
      now: args.now,
    });
  return res.changes === 1;
}

/**
 * Cancel one non-terminal row. For an environment job this is the stop
 * signal: the agent's next heartbeat gets 410 and it tears the stack down.
 * Idempotent; returns true only when this call moved the row.
 */
export function cancelRunnerJob(args: { jobId: string; detail?: string; now: number }): boolean {
  const res = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs SET state='cancelled', detail=@detail, ended_at=@now
        WHERE id=@jobId AND state IN ('queued','claimed','running')`,
    )
    .run({ jobId: args.jobId, detail: args.detail ?? 'cancelled', now: args.now });
  return res.changes === 1;
}

/**
 * What is known about whether an environment job left anything on its runner,
 * or null for a job that does not exist. `claimedBy` null means it never
 * reached one.
 */
export interface RunnerJobCleanupEvidence {
  claimedBy: string | null;
  /** The agent checked that container, volume and checkout are gone. */
  confirmedAt: number | null;
  spotInterruptionAt: number | null;
  agentState: string | null;
  agentLastSeenAt: number | null;
}

export function runnerJobCleanupEvidence(jobId: string): RunnerJobCleanupEvidence | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT j.claimed_by AS claimedBy, j.cleanup_confirmed_at AS confirmedAt,
              j.spot_interruption_at AS spotInterruptionAt,
              a.state AS agentState, a.last_seen_at AS agentLastSeenAt
         FROM runner_jobs j LEFT JOIN runner_agents a ON a.id = j.claimed_by
        WHERE j.id = ?`,
    )
    .get(jobId) as RunnerJobCleanupEvidence | undefined;
  return row ?? null;
}

export interface OpenEnvironmentJob {
  id: string;
  orgId: string;
  runId: string;
  enqueuedAt: number;
  /** Null until a runner took it. */
  claimedAt: number | null;
  /** The limit its spec gives the runner, null when it carries none. */
  maxLifetimeMs: number | null;
}

/** Environment jobs that wait for a runner or hold one, in every org. */
export function listOpenEnvironmentJobs(): OpenEnvironmentJob[] {
  return getOrgsDb()
    .prepare(
      `SELECT id, org_id AS orgId, run_id AS runId, enqueued_at AS enqueuedAt,
              claimed_at AS claimedAt,
              json_extract(spec_json, '$.environment.maxLifetimeMs') AS maxLifetimeMs
         FROM runner_jobs
        WHERE kind = 'environment' AND state IN ('queued','claimed','running')`,
    )
    .all() as OpenEnvironmentJob[];
}

/** Record that nothing of an environment job is left on its runner. */
export function markRunnerJobCleanupConfirmed(jobId: string, now: number): void {
  getOrgsDb()
    .prepare(
      `UPDATE runner_jobs SET cleanup_confirmed_at = ?
        WHERE id = ? AND kind = 'environment' AND cleanup_confirmed_at IS NULL`,
    )
    .run(now, jobId);
}

/** The newest log frame's text for a job, or null when it has none. */
export function latestRunnerJobLog(jobId: string): string | null {
  const row = getRunnerJobLogsDb()
    .prepare(`SELECT data FROM runner_job_logs WHERE job_id=? ORDER BY seq DESC LIMIT 1`)
    .get(jobId) as { data: string } | undefined;
  return row?.data ?? null;
}

/** Log frames of one job after `afterSeq`, oldest first. */
export function readRunnerJobLogs(args: {
  jobId: string;
  afterSeq: number;
  limit?: number;
}): Array<{ seq: number; stepIndex: number; stream: 'stdout' | 'stderr'; data: string }> {
  return getRunnerJobLogsDb()
    .prepare(
      `SELECT seq, step_index AS stepIndex, stream, data FROM runner_job_logs
        WHERE job_id=@jobId AND seq > @afterSeq ORDER BY seq ASC LIMIT @limit`,
    )
    .all({ jobId: args.jobId, afterSeq: args.afterSeq, limit: args.limit ?? 500 }) as Array<{
    seq: number;
    stepIndex: number;
    stream: 'stdout' | 'stderr';
    data: string;
  }>;
}

/**
 * Atomically claim the next queued job for an agent. `orgId` restricts a
 * dedicated agent to its org; pass null for a shared-pool agent (claims any).
 * Returns null when the queue is empty for this agent.
 */
export function claimRunnerJob(args: {
  agentId: string;
  runnerClass?: string;
  orgId?: string | null;
  /** False for agents that did not declare the environment capability. */
  canRunEnvironments?: boolean;
  /** False for agents that can boot compose environments only. */
  canRunDevServerEnvironments?: boolean;
  /** Only agents that declared it get builds of production apps. */
  canBuildProductionApps?: boolean;
  leaseMs: number;
  now: number;
}): ClaimedRunnerJob | null {
  const orgFilter = args.orgId ? 'AND org_id = @orgId' : '';
  const kindFilter = [
    args.canRunEnvironments === false ? "AND kind != 'environment'" : '',
    args.canRunDevServerEnvironments === false
      ? `AND CASE WHEN kind = 'environment'
               THEN json_extract(spec_json, '$.environment.kind') IS NOT 'dev_server'
               ELSE 1 END`
      : '',
    args.canBuildProductionApps ? '' : "AND kind != 'production_build'",
    // No runner takes desktop jobs; one left in the queue is never handed out.
    "AND kind != 'desktop'",
    isProductionHostClass(args.runnerClass ?? 'default')
      ? "AND kind = 'production_app'"
      : "AND kind != 'production_app'",
  ].join(' ');
  const row = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET state='claimed', claimed_by=@agentId, claimed_at=@now,
              lease_expires_at=@now + @leaseMs, heartbeat_at=@now, attempt=attempt+1
        WHERE id = (
          SELECT id FROM runner_jobs
           WHERE state='queued' AND runner_class=@runnerClass ${orgFilter} ${kindFilter}
           ORDER BY priority DESC, enqueued_at ASC
           LIMIT 1
        ) AND state='queued'
        RETURNING id, org_id, project_id, run_id, job_id, matrix_key, image,
                  spec_json, secrets_ref, attempt, lease_expires_at, kind`,
    )
    .get({
      agentId: args.agentId,
      runnerClass: args.runnerClass ?? 'default',
      orgId: args.orgId ?? null,
      leaseMs: args.leaseMs,
      now: args.now,
    }) as RunnerJobRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind ?? 'job',
    orgId: row.org_id,
    projectId: row.project_id,
    runId: row.run_id,
    jobId: row.job_id,
    matrixKey: row.matrix_key,
    image: row.image,
    specJson: row.spec_json,
    secretsRef: row.secrets_ref,
    attempt: row.attempt,
    leaseExpiresAt: row.lease_expires_at,
  };
}

/**
 * Put a job the agent claimed but never started back in the queue. Only a
 * `claimed` row of kind `job` held by this agent qualifies; `running` means a
 * step reached the agent. Returns the number of claims so far (each earlier one
 * also ended in a return, since that is the only way back to `queued`), or null
 * when the row did not qualify.
 */
export function requeueReturnedRunnerJob(args: {
  jobId: string;
  agentId: string;
}): { returns: number } | null {
  const row = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET state='queued', claimed_by=NULL, claimed_at=NULL,
              lease_expires_at=NULL, heartbeat_at=NULL
        WHERE id=@jobId AND claimed_by=@agentId AND state='claimed' AND kind='job'
        RETURNING attempt`,
    )
    .get(args) as { attempt: number } | undefined;
  return row ? { returns: row.attempt } : null;
}

/** Claims taken on a live job so far, or null when it is not `claimed` by this agent. */
export function claimedRunnerJobAttempts(jobId: string, agentId: string): number | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT attempt FROM runner_jobs
        WHERE id=? AND claimed_by=? AND state='claimed' AND kind='job'`,
    )
    .get(jobId, agentId) as { attempt: number } | undefined;
  return row ? row.attempt : null;
}

/** Mark a claimed job as actively running (first step started). */
export function markRunnerJobRunning(jobId: string, now: number): void {
  getOrgsDb()
    .prepare(`UPDATE runner_jobs SET state='running', heartbeat_at=@now WHERE id=@jobId`)
    .run({ jobId, now });
}

/**
 * Record that the agent owning this job observed an EC2 Spot interruption notice
 * (IMDS `spot/instance-action`). Stamps `spot_interruption_at` once (sticky —
 * never cleared) so that when the lease later expires (instance gone), the reaper
 * can classify the lost job as a known reclaim rather than a generic agent crash.
 *
 * Scoped to the claiming agent + a live (claimed/running) state so a stale or
 * spoofed report can't mark someone else's job. Returns true if the row was
 * stamped (idempotent: re-reporting on an already-stamped job is a no-op that
 * still returns false because `changes` is 0).
 */
export function markRunnerJobSpotInterruption(args: {
  jobId: string;
  agentId: string;
  now: number;
}): boolean {
  const res = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET spot_interruption_at=@now
        WHERE id=@jobId AND claimed_by=@agentId AND state IN ('claimed','running')
          AND spot_interruption_at IS NULL`,
    )
    .run({ jobId: args.jobId, agentId: args.agentId, now: args.now });
  return res.changes === 1;
}

/** Renew a job's lease; returns false if the job is gone or already terminal. */
export function heartbeatRunnerJob(args: {
  jobId: string;
  agentId: string;
  leaseMs: number;
  now: number;
}): boolean {
  const res = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET heartbeat_at=@now, lease_expires_at=@now + @leaseMs
        WHERE id=@jobId AND claimed_by=@agentId AND state IN ('claimed','running')`,
    )
    .run({ jobId: args.jobId, agentId: args.agentId, leaseMs: args.leaseMs, now: args.now });
  return res.changes === 1;
}

/** Record the first terminal outcome for a live or queued job. Terminal rows are immutable. */
export function reportRunnerJob(args: {
  jobId: string;
  state: 'succeeded' | 'failed' | 'cancelled' | 'lost';
  exitCode?: number | null;
  detail?: string | null;
  now: number;
}): void {
  getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET state=@state, exit_code=@exitCode, detail=@detail, ended_at=@now
        WHERE id=@jobId AND state IN ('queued','claimed','running')`,
    )
    .run({
      jobId: args.jobId,
      state: args.state,
      exitCode: args.exitCode ?? null,
      detail: args.detail ?? null,
      now: args.now,
    });
}

/**
 * Cancel every non-terminal queue row for a run in one statement — the Stop
 * Finalize path. A `queued` row flips `cancelled` before any agent claims it (so
 * it is never picked up); a `claimed`/`running` row flips `cancelled` so the
 * fleet stops treating it as live work and the agent tears down on its next poll
 * (the channel is removed in the same cancel pass → `410 gone`). Terminal rows
 * are immutable and left untouched. Returns the ids that were actually
 * transitioned so the caller can unblock their in-process channels.
 */
export function cancelRunnerJobsForRun(args: {
  runId: string;
  now: number;
  detail?: string | null;
}): string[] {
  const rows = getOrgsDb()
    .prepare(
      `UPDATE runner_jobs
          SET state='cancelled', detail=@detail, ended_at=@now
        WHERE run_id=@runId AND state IN ('queued','claimed','running')
        RETURNING id`,
    )
    .all({ runId: args.runId, now: args.now, detail: args.detail ?? 'finalize run cancelled' }) as {
    id: string;
  }[];
  return rows.map((r) => r.id);
}

/** Append one log frame to the durable spool (idempotent on (job_id, seq)). */
export function appendRunnerJobLog(args: {
  jobId: string;
  seq: number;
  stepIndex: number;
  stream: 'stdout' | 'stderr';
  data: string;
  now: number;
}): void {
  // WAL-pressure backpressure: if runner-logs.db has grown past its hard limit and
  // cannot be checkpointed, shed this frame instead of appending to (and further
  // growing) the WAL. Frames are transient CI stdout, aggressively reaped and never
  // read post-run, so dropping under an emergency is a documented clean cutover.
  if (isWalUnderPressureLabel(RUNNER_JOB_LOGS_CHECKPOINT_LABEL)) return;
  getRunnerJobLogsDb()
    .prepare(
      `INSERT OR IGNORE INTO runner_job_logs (job_id, seq, step_index, stream, data, at)
       VALUES (@jobId, @seq, @stepIndex, @stream, @data, @now)`,
    )
    .run({
      jobId: args.jobId,
      seq: args.seq,
      stepIndex: args.stepIndex,
      stream: args.stream,
      data: args.data,
      now: args.now,
    });
}

/**
 * Default per-statement DELETE size and per-call batch cap for runner_job_logs
 * prune. Each DELETE is a synchronous better-sqlite3 statement on the main
 * thread; 2_000 × 25 = 50k rows/tick is enough to outrun ~1M frames/day at a
 * 5-minute cadence while staying a short event-loop slice. A first-run
 * multi-million-row backlog drains across later ticks instead of one stall.
 * The reaper may pass tighter/looser values from env; these are the fallbacks
 * for direct callers.
 */
export const RUNNER_JOB_LOG_PRUNE_BATCH_SIZE = 2_000;
export const RUNNER_JOB_LOG_PRUNE_MAX_BATCHES = 25;

function clampPruneBatch(
  batchSize: number | undefined,
  maxBatches: number | undefined,
): {
  batchSize: number;
  maxBatches: number;
} {
  const batch =
    typeof batchSize === 'number' && Number.isFinite(batchSize) && batchSize > 0
      ? Math.floor(batchSize)
      : RUNNER_JOB_LOG_PRUNE_BATCH_SIZE;
  const batches =
    typeof maxBatches === 'number' && Number.isFinite(maxBatches) && maxBatches > 0
      ? Math.floor(maxBatches)
      : RUNNER_JOB_LOG_PRUNE_MAX_BATCHES;
  return { batchSize: batch, maxBatches: batches };
}

/**
 * Prune `runner_job_logs` frames older than `cutoff` (epoch ms), in bounded
 * batches so a single tick can never block the synchronous better-sqlite3 event
 * loop. A naive `DELETE ... WHERE at < cutoff` over a multi-million-row backlog
 * is one giant synchronous statement that stalls the loop (the slow page loads).
 * Instead we delete in `batchSize` chunks (via a rowid subquery:
 * better-sqlite3's bundled SQLite isn't built with `DELETE ... LIMIT`) and stop
 * after `maxBatches` chunks so a huge first-run backlog drains across several
 * ticks rather than one stall.
 *
 * Returns the number of rows deleted this call.
 */
export function pruneRunnerJobLogs(args: {
  cutoff: number;
  batchSize?: number;
  maxBatches?: number;
}): number {
  const { batchSize, maxBatches } = clampPruneBatch(args.batchSize, args.maxBatches);
  const db = getRunnerJobLogsDb();
  const stmt = db.prepare(
    `DELETE FROM runner_job_logs
       WHERE rowid IN (
         SELECT rowid FROM runner_job_logs WHERE at < @cutoff LIMIT @batchSize
       )`,
  );
  let deleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const res = stmt.run({ cutoff: args.cutoff, batchSize });
    deleted += res.changes;
    if (res.changes < batchSize) break;
  }
  return deleted;
}

/** Row count + payload bytes currently sitting in `runner_job_logs`. */
export function runnerJobLogStats(): { rows: number; payloadBytes: number } {
  const row = getRunnerJobLogsDb()
    .prepare(
      `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(data)), 0) AS payloadBytes
         FROM runner_job_logs`,
    )
    .get() as { rows: number; payloadBytes: number };
  return row;
}

/**
 * Size-based prune: delete the oldest frames until the table is at most
 * `keepRows` rows, in the same bounded batches as {@link pruneRunnerJobLogs}.
 * Used when a burst inside the age TTL would still grow the spool without
 * bound (the 1.5 GB orgs.db incident was a flood, not just old rows).
 *
 * Returns the number of rows deleted this call. No-op when already at or
 * under `keepRows`.
 */
export function pruneOldestRunnerJobLogs(args: {
  keepRows: number;
  batchSize?: number;
  maxBatches?: number;
  /** Hard cap on rows deleted this call (shared tick budget). */
  maxDeletes?: number;
}): number {
  const keepRows = Math.max(0, Math.floor(args.keepRows));
  const { batchSize, maxBatches } = clampPruneBatch(args.batchSize, args.maxBatches);
  const db = getRunnerJobLogsDb();
  const current = (db.prepare('SELECT COUNT(*) AS n FROM runner_job_logs').get() as { n: number })
    .n;
  let excess = current - keepRows;
  if (excess <= 0) return 0;

  const budget =
    typeof args.maxDeletes === 'number' && Number.isFinite(args.maxDeletes) && args.maxDeletes >= 0
      ? Math.floor(args.maxDeletes)
      : batchSize * maxBatches;
  if (budget <= 0) return 0;

  const stmt = db.prepare(
    `DELETE FROM runner_job_logs
       WHERE rowid IN (
         SELECT rowid FROM runner_job_logs ORDER BY at ASC LIMIT @n
       )`,
  );
  let deleted = 0;
  for (let i = 0; i < maxBatches && excess > 0 && deleted < budget; i++) {
    const n = Math.min(batchSize, excess, budget - deleted);
    const res = stmt.run({ n });
    deleted += res.changes;
    excess -= res.changes;
    if (res.changes < n) break;
  }
  return deleted;
}

/**
 * Restricts a depth/inflight count to the runner classes one fleet pool serves.
 * `include` counts only those classes; `exclude` counts everything else. Omit
 * both for the aggregate across classes.
 */
export interface RunnerClassFilter {
  include?: readonly string[];
  exclude?: readonly string[];
}

function countRunnerJobs(
  states: readonly string[],
  orgId: string | undefined,
  filter: RunnerClassFilter | undefined,
  kinds?: readonly RunnerJobKind[],
): number {
  const clauses = [
    `state IN (${states.map((st) => `'${st}'`).join(',')})`,
    // Production hosts are no fleet: their work must not start CI machines.
    "kind != 'production_app'",
  ];
  if (kinds?.length) clauses.push(`kind IN (${kinds.map((k) => `'${k}'`).join(',')})`);
  const params: Record<string, unknown> = {};
  if (orgId) {
    clauses.push('org_id=@orgId');
    params.orgId = orgId;
  }
  const classList = (key: 'inc' | 'exc', classes: readonly string[]): string =>
    classes
      .map((c, i) => {
        params[`${key}${i}`] = c;
        return `@${key}${i}`;
      })
      .join(',');
  if (filter?.include) {
    if (!filter.include.length) return 0;
    clauses.push(`runner_class IN (${classList('inc', filter.include)})`);
  }
  if (filter?.exclude?.length) {
    clauses.push(`runner_class NOT IN (${classList('exc', filter.exclude)})`);
  }
  const row = getOrgsDb()
    .prepare(`SELECT COUNT(*) AS n FROM runner_jobs WHERE ${clauses.join(' AND ')}`)
    .get(params) as { n: number };
  return row.n;
}

/**
 * In-flight depth (queued + claimed + running) — the autoscaler signal.
 * Pass orgId for a per-tenant metric; omit for the aggregate. Pass a class
 * filter to size one fleet pool (e.g. only the on-demand class).
 */
export function runnerQueueDepth(orgId?: string, filter?: RunnerClassFilter): number {
  return countRunnerJobs(['queued', 'claimed', 'running'], orgId, filter);
}

/**
 * In-flight count (claimed + running only) — jobs that currently OWN an agent
 * and would LOSE work if that agent were terminated. Distinct from queued work,
 * which has no agent yet and only drives scale-UP. The dynamic scale-down path
 * uses this as the floor it must never shrink below; `runnerQueueDepth()` (which
 * also counts `queued`) still drives scale-up so a backlog isn't starved.
 * Pass orgId for a per-tenant metric; omit for the aggregate.
 */
export function runnerInflightCount(orgId?: string, filter?: RunnerClassFilter): number {
  return countRunnerJobs(['claimed', 'running'], orgId, filter);
}

/**
 * Highest runner_jobs rowid so far (0 when empty). Rows inserted later always
 * get a larger rowid, so this marks "everything enqueued before now".
 */
export function runnerJobWatermark(): number {
  const row = getOrgsDb().prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM runner_jobs').get() as {
    n: number;
  };
  return row.n;
}

/**
 * Distinct shards (job_id + matrix_key) of one runner class that a run has
 * enqueued after `sinceRowid`, in any state. Retry rows of a shard count once,
 * and a finished shard keeps counting, so the fleet prewarm's demand falls
 * exactly as shards first reach the queue.
 */
export function runnerShardsEnqueuedSince(args: {
  runId: string;
  runnerClass: string;
  sinceRowid: number;
  orgId?: string;
}): number {
  // With the org known the lookup rides idx_runner_jobs_run (org_id, run_id).
  const orgClause = args.orgId ? 'org_id=@orgId AND ' : '';
  const row = getOrgsDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT DISTINCT job_id, matrix_key FROM runner_jobs
          WHERE ${orgClause}run_id=@runId AND runner_class=@runnerClass AND rowid > @since
       )`,
    )
    .get({
      runId: args.runId,
      runnerClass: args.runnerClass,
      since: args.sinceRowid,
      ...(args.orgId ? { orgId: args.orgId } : {}),
    }) as { n: number };
  return row.n;
}

/**
 * Environment and desktop jobs that currently hold an agent (claimed +
 * running). Each pins its agent until the Hub stops it, so the scaler treats
 * them as standing capacity rather than a backlog that will drain.
 */
export function runnerLiveEnvironmentCount(orgId?: string, filter?: RunnerClassFilter): number {
  return countRunnerJobs(['claimed', 'running'], orgId, filter, ['environment', 'desktop']);
}

/**
 * Point-in-time loss evidence for a leased job, read by the step-runner when a
 * remote step hits its hard timeout without ever reporting termination. The
 * step-runner uses this to decide whether the "timeout" is a genuine step
 * overrun on a live runner (CI-class, parked) or the runner dying underneath
 * the step (infra-class, retried on a fresh agent).
 */
export interface RunnerJobLossProbe {
  state: RunnerJobState;
  /** The reaper (or an error report) already marked the job terminal-lost. */
  lost: boolean;
  /** Still claimed/running but the lease deadline has passed (reaper tick pending). */
  leaseExpired: boolean;
  /** The agent reported an EC2 Spot interruption notice (sticky stamp). */
  spotInterrupted: boolean;
  /** Last heartbeat (epoch ms), or null if the agent never heartbeat. */
  heartbeatAt: number | null;
  /** The persisted queue-row detail, when any. */
  detail: string | null;
}

/**
 * Read the loss evidence for one queue job. Returns null when the row is gone
 * (nothing to conclude — callers fall back to their default classification).
 * Read; safe on the step-settlement hot path.
 */
export function probeRunnerJobLoss(jobId: string, now: number): RunnerJobLossProbe | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT state, attempt, lease_expires_at, heartbeat_at, spot_interruption_at, detail
         FROM runner_jobs WHERE id=?`,
    )
    .get(jobId) as
    | {
        state: RunnerJobState;
        attempt: number;
        lease_expires_at: number | null;
        heartbeat_at: number | null;
        spot_interruption_at: number | null;
        detail: string | null;
      }
    | undefined;
  if (!row) return null;
  const live = row.state === 'claimed' || row.state === 'running';
  return {
    state: row.state,
    // `queued` after a claim means a stopping runner handed it back and no
    // runner has taken it since: whatever the step waited for never started.
    lost: row.state === 'lost' || (row.state === 'queued' && row.attempt > 0),
    leaseExpired: live && row.lease_expires_at != null && row.lease_expires_at < now,
    spotInterrupted: row.spot_interruption_at != null,
    heartbeatAt: row.heartbeat_at ?? null,
    detail: row.detail ?? null,
  };
}

/** A job marked `lost` by the reaper, plus whether it was a known Spot reclaim. */
export interface ReapedRunnerJob {
  id: string;
  /**
   * True iff the agent reported an EC2 Spot interruption notice before the lease
   * expired (`spot_interruption_at` was set). The fleet scaler uses this to fail
   * the in-process channel with a `spot_reclaimed` marker so step-runner picks
   * the generous reclaim retry cap instead of `container_unavailable`.
   */
  spotReclaimed: boolean;
  /**
   * The reaped agent's ECS task ARN (runner_agents.ecs_task_arn), or null if the
   * agent is off-ECS / unknown. The fleet scaler clears Hub task protection on
   * this task so a stuck-but-alive worker doesn't stay protected for the full Hub
   * lease, blocking scale-in / deploy reclaim.
   */
  ecsTaskArn: string | null;
  /** Queue class of the reaped job, so the scaler credits the retry to the right pool. */
  runnerClass: string;
}

/**
 * Mark claimed/running jobs whose lease has expired as `lost` (the reaper). The
 * orchestrator's own retry logic decides what to do — we do NOT auto-requeue.
 * Returns the affected jobs, each flagged with whether the agent had reported a
 * Spot interruption notice (so the loss is a known reclaim, not a crash). The
 * persisted `detail` mirrors that distinction for post-hoc inspection.
 */
export function reapExpiredRunnerLeases(now: number): ReapedRunnerJob[] {
  const db = getOrgsDb();
  const rows = db
    .prepare(
      `UPDATE runner_jobs
          SET state='lost', ended_at=@now,
              detail = CASE
                WHEN spot_interruption_at IS NOT NULL
                  THEN 'lease expired after spot interruption notice'
                ELSE 'lease expired'
              END
        WHERE state IN ('claimed','running') AND lease_expires_at IS NOT NULL
          AND lease_expires_at < @now
        RETURNING id, spot_interruption_at, claimed_by, runner_class`,
    )
    .all({ now }) as Array<{
    id: string;
    spot_interruption_at: number | null;
    claimed_by: string | null;
    runner_class: string | null;
  }>;
  if (!rows.length) return [];
  // Resolve each reaped agent's ECS task ARN (cached per agent) so the caller can
  // clear Hub task protection on the stuck task. Separate lookup because RETURNING
  // can't join runner_agents.
  const getArn = db.prepare('SELECT ecs_task_arn FROM runner_agents WHERE id=?');
  const arnByAgent = new Map<string, string | null>();
  return rows.map((r) => {
    let ecsTaskArn: string | null = null;
    if (r.claimed_by) {
      if (!arnByAgent.has(r.claimed_by)) {
        const a = getArn.get(r.claimed_by) as { ecs_task_arn?: string | null } | undefined;
        arnByAgent.set(r.claimed_by, a?.ecs_task_arn ?? null);
      }
      ecsTaskArn = arnByAgent.get(r.claimed_by) ?? null;
    }
    return {
      id: r.id,
      spotReclaimed: r.spot_interruption_at != null,
      ecsTaskArn,
      runnerClass: r.runner_class ?? 'default',
    };
  });
}
