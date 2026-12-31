/**
 * Control-plane HTTP API for the pull-based runner fleet.
 *
 *   POST /api/runners/register                 fleet token -> {agentId, token}
 *   POST /api/runners/claim                     long-poll for a job (agent token)
 *   POST /api/runners/jobs/:jobId/poll          long-poll for the next directive (+ heartbeat)
 *   POST /api/runners/jobs/:jobId/logs          stream stdout/stderr frames
 *   POST /api/runners/jobs/:jobId/step-result   report a step's exit code
 *   POST /api/runners/jobs/:jobId/finish        agent torn down
 *   POST /api/runners/environments/cleaned      leftovers of dead agents were removed
 *   POST /api/runners/jobs/:jobId/production-result  a production app was built or started, or not
 *   POST /api/runners/production/report         what runs on a production host -> what should not
 *   POST /api/runners/production/output         what an app printed -> the last line the Hub has
 *   POST /api/runners/production/usage          what the apps use of their size
 *   POST /api/runners/jobs/:jobId/environment   PR environment ready (host:port), failed, or lost,
 *                                               with its boot timings; a ready one may get an upload
 *                                               URL for its image layers back
 *
 * Claim/poll are HTTP long-polls (held server-side, no busy client loop). A
 * job's stream endpoints are accepted ONLY from the agent that claimed it.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import {
  appendRunnerJobLog,
  claimRunnerJob,
  claimedRunnerJobAttempts,
  getRunnerJobStatus,
  heartbeatRunnerJob,
  probeRunnerJobLoss,
  requeueReturnedRunnerJob,
  markRunnerJobRunning,
  markRunnerJobCleanupConfirmed,
  markRunnerJobSpotInterruption,
  reportRunnerJob,
  setRunnerEnvironmentEndpoint,
} from './runner-queue.js';
import { getJobChannel, removeJobChannel } from './runner-job-channel.js';
import { runnerJobRedactor } from './runner-job-redaction.js';
import {
  detailIsReturnedBeforeStart,
  requeuedNote,
  resolveMaxReturnsBeforeStart,
  returnedTooOftenDetail,
} from './runner-job-return.js';
import {
  armHubTaskProtection,
  clearHubTaskProtection,
  loadHubTaskProtectionConfig,
} from './hub-task-protection.js';
import { isAppPort, isPrivateHostAddress } from '../preview/production-app-ports.js';
import { parseProductionResources } from '../preview/production-app-size.js';
import type { JobResourceSummary } from './job-resource-sampler.js';
import {
  authenticateFleetToken,
  bearerToken,
  isRunnerFleetEnabled,
  signAgentToken,
  verifyAgentToken,
  type AgentTokenPayload,
} from './runner-auth.js';
import {
  MACOS_RUNNER_CLASS,
  isProductionHostClass,
  isValidProductionHostClass,
} from './runner-images.js';
import {
  DEV_SERVER_ENVIRONMENT_CAPABILITY,
  ENVIRONMENT_CAPABILITY,
  PRODUCTION_BUILD_CAPABILITY,
  parseAgentCapabilities,
} from './runner-fleet-constants.js';
import { spotReclaimDetail, spotRequeueOnNoticeEnabled } from './spot-interruption.js';
import { parseAgentBringupTimings } from './job-startup.js';
import { newEnvironmentBoot, parseEnvironmentBoot } from './environment-boot.js';
import type {
  ProductionAppReport,
  ProductionAppUsage,
  ProductionJobResult,
  ProductionOutputBatch,
} from './production-job-wire.js';
import { parseUsage } from '../preview/production-health-history.js';
import { parseOutputBatch } from '../preview/production-output.js';
import type { OutputFrame } from '../preview/production-job-output.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';
import type { ClaimedRunnerJob } from './runner-queue.js';
import type { EnvironmentBootEvent } from './environment-boot-metrics.js';

interface RunnerReq extends Request {
  agent?: AgentTokenPayload;
}

/** Resolved per-job context + the reported summary, handed to the Hub sink. */
export interface JobResourcesEvent {
  jobId: string;
  orgId: string;
  projectId: string;
  runId: string;
  /** The CI job name (runner_jobs.job_id), e.g. `e2e`. */
  jobName: string;
  matrixKey: string;
  summary: JobResourceSummary;
}

/** The Hub's side of production apps (`preview/production-environment-supervisor.ts`). */
export interface ProductionRunnerHooks {
  fillJob(job: ClaimedRunnerJob): Promise<RunnerJobWireSpec | null>;
  recordResult(jobId: string, result: ProductionJobResult): void;
  /** Stores the output of a production job, without the secrets in it. */
  recordOutput(jobId: string, frames: OutputFrame[]): void;
  recordReport(
    hostInstanceId: string,
    report: { apps: ProductionAppReport[]; partial: string[] },
  ): string[];
  /** The time of the last line the Hub has now. */
  recordAppOutput(hostInstanceId: string, batch: ProductionOutputBatch): string | null;
  recordUsage(hostInstanceId: string, apps: readonly ProductionAppUsage[]): void;
}

export interface RunnerRoutesOptions {
  /** Without it no production job is handed out. */
  production?: ProductionRunnerHooks;
  claimWaitMs?: number;
  pollWaitMs?: number;
  leaseMs?: number;
  /**
   * Called when an agent reports a job's resource summary on finish. The mount
   * site wires this to the metrics emitter + Hub log + WS broadcast. Best-effort
   * — invoked inside a try/catch so it can never fail the finish handshake.
   */
  onJobResources?: (event: JobResourcesEvent) => void;
  /** Called once per environment that came up or failed to. Must not throw. */
  onEnvironmentBoot?: (event: EnvironmentBootEvent) => void;
  /** Upload URL for a project's image layers; null when there is none. Must not reject. */
  layerCacheSaveUrl?: (orgId: string, projectId: string) => Promise<string | null>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Validate the untrusted `resourceSummary` an agent POSTs on finish. Returns a
 * clean {@link JobResourceSummary} or null (malformed → simply not recorded).
 */
export function parseResourceSummary(raw: unknown): JobResourceSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const peakMemBytes = num(r.peakMemBytes);
  const memTotalBytes = num(r.memTotalBytes);
  if (peakMemBytes === null || peakMemBytes < 0 || memTotalBytes === null || memTotalBytes <= 0) {
    return null;
  }
  return {
    peakMemBytes,
    memTotalBytes,
    peakCpuPercent: r.peakCpuPercent === null ? null : num(r.peakCpuPercent),
    avgCpuPercent: r.avgCpuPercent === null ? null : num(r.avgCpuPercent),
    samples: num(r.samples) ?? 0,
    durationMs: num(r.durationMs) ?? 0,
  };
}

const isText = (v: unknown): v is string => typeof v === 'string';

function parseProductionResult(raw: unknown): ProductionJobResult | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.status === 'started') return { status: 'started' };
  // The plan itself is checked by whoever stores it.
  if (r.status === 'built') return raw as ProductionJobResult;
  if (r.status !== 'failed') return null;
  return {
    status: 'failed',
    detail: isText(r.detail) ? r.detail : 'The runner gave no reason.',
    appFault: r.appFault === true,
    ...(r.migration === 'done' || r.migration === 'failed' ? { migration: r.migration } : {}),
    ...(r.uncleared === true ? { uncleared: true as const } : {}),
  };
}

function parseProductionReport(
  raw: unknown,
): { apps: ProductionAppReport[]; partial: string[] } | null {
  const { apps, partial } = (raw ?? {}) as { apps?: unknown; partial?: unknown };
  if (!Array.isArray(apps) || !Array.isArray(partial)) return null;
  return {
    partial: partial.filter(isText),
    apps: apps.flatMap((a: Record<string, unknown>): ProductionAppReport[] => {
      if (!isText(a?.instanceId) || !isText(a.status)) return [];
      const edge = a.edge as { host?: unknown; port?: unknown } | null | undefined;
      const to = a.address as { host?: unknown; port?: unknown } | null | undefined;
      const restarted = a.restarted as { since?: unknown; total?: unknown } | undefined;
      const check = a.check as { status?: unknown; error?: unknown } | null | undefined;
      const address =
        to && isText(to.host) && /^[0-9.]{7,15}$/.test(to.host) && Number.isInteger(to.port)
          ? { host: to.host, port: to.port as number }
          : null;
      return [
        {
          instanceId: a.instanceId,
          status: a.status as ProductionAppReport['status'],
          detail: isText(a.detail) ? a.detail : null,
          address,
          edge:
            isPrivateHostAddress(edge?.host) && isAppPort(edge?.port)
              ? { host: edge!.host as string, port: edge!.port as number }
              : null,
          restarts: Number.isInteger(a.restarts) ? (a.restarts as number) : 0,
          ...(Number.isInteger(restarted?.since) && Number.isInteger(restarted?.total)
            ? {
                restarted: {
                  since: restarted!.since as number,
                  total: Math.max(0, restarted!.total as number),
                },
              }
            : {}),
          ...(a.silent === true ? { silent: true as const } : {}),
          ...(check
            ? {
                check: {
                  status: Number.isInteger(check.status) ? (check.status as number) : null,
                  error: isText(check.error) ? check.error : null,
                },
              }
            : {}),
          ...(isText(a.logs) ? { logs: a.logs } : {}),
        },
      ];
    }),
  };
}

/**
 * Express 4 does not catch a rejected async handler, and Node treats an
 * unhandled rejection as fatal, so one throw (e.g. SQLITE_BUSY on orgs.db)
 * would take down the whole Hub. Answer the request instead: 503 for a busy
 * database so the agent retries, 500 otherwise.
 */
export function guardAsyncRoute<Req extends Request>(
  label: string,
  handler: (req: Req, res: Response) => Promise<void>,
): (req: Req, res: Response) => void {
  return (req, res) => {
    handler(req, res).catch((err: unknown) => {
      const code = (err as { code?: unknown })?.code;
      const busy = typeof code === 'string' && code.startsWith('SQLITE_BUSY');
      console.error(`[runner-routes] ${label} failed:`, err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res
        .status(busy ? 503 : 500)
        .json({ error: busy ? 'database busy, retry' : `${label} failed` });
    });
  };
}

export default function createRunnerRoutes(opts: RunnerRoutesOptions = {}): Router {
  const router = Router();
  const claimWaitMs = opts.claimWaitMs ?? 25_000;
  const pollWaitMs = opts.pollWaitMs ?? 25_000;
  // Lease must comfortably exceed the agent's heartbeat interval (~30s) AND
  // tolerate brief gaps. The agent heartbeats continuously (background timer +
  // on every log post), so the reaper only fires for a genuinely dead agent —
  // never mid-step. Was 120s, which reaped live agents during long e2e steps /
  // slow DinD startup, dropping depth to 0 and letting the scaler kill them.
  const leaseMs = opts.leaseMs ?? 300_000;

  function requireAgent(req: RunnerReq, res: Response, next: NextFunction): void {
    const payload = verifyAgentToken(bearerToken(req.headers.authorization));
    if (!payload) {
      res.status(401).json({ error: 'invalid or expired agent token' });
      return;
    }
    req.agent = payload;
    next();
  }

  /** A job's stream is only accessible to the agent that claimed it. */
  function authorizeJob(agent: AgentTokenPayload, jobId: string, res: Response): boolean {
    const row = getOrgsDb().prepare('SELECT claimed_by FROM runner_jobs WHERE id=?').get(jobId) as
      | { claimed_by: string | null }
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'unknown job' });
      return false;
    }
    if (row.claimed_by !== agent.agentId) {
      res.status(403).json({ error: 'job is not claimed by this agent' });
      return false;
    }
    return true;
  }

  /**
   * A job this agent claimed comes back before any step reached it (a stopping
   * agent returned it, or its claim connection closed before the reply). Put
   * it back in the queue while under the return bound and free the agent.
   * Returns null when requeued, else the detail for the lost-job path: the
   * bound message once it is used up, or '' when the job no longer qualifies
   * (a step was delivered, not kind `job`, channel gone).
   */
  function handBackBeforeStart(jobId: string, agentId: string): string | null {
    const channel = getJobChannel(jobId);
    const claims = claimedRunnerJobAttempts(jobId, agentId);
    if (claims === null || !channel?.canRequeue) return '';
    const max = resolveMaxReturnsBeforeStart();
    if (claims > max) return returnedTooOftenDetail(claims);
    if (!requeueReturnedRunnerJob({ jobId, agentId })) return '';
    channel.requeue(requeuedNote(claims, max));
    markAgentIdle(agentId);
    void clearHubTaskProtection(agentTaskArn(agentId), taskProtectionCfg);
    return null;
  }

  /** Mark the job lost, fail its channel and free the agent. */
  function failLostJob(jobId: string, agentId: string, detail: string): void {
    // A loss after the agent saw a Spot interruption notice is a reclaim, not a
    // crash, whatever the agent's own error text says.
    const spot = probeRunnerJobLoss(jobId, Date.now())?.spotInterrupted === true;
    const message = `runner agent lost — ${detail}`;
    getJobChannel(jobId)?.fail(new Error(spot ? spotReclaimDetail(message) : message));
    reportRunnerJob({ jobId, state: 'lost', detail, now: Date.now() });
    removeJobChannel(jobId);
    markAgentIdle(agentId);
    void clearHubTaskProtection(agentTaskArn(agentId), taskProtectionCfg);
  }

  function markAgentIdle(agentId: string): void {
    getOrgsDb()
      .prepare(
        "UPDATE runner_agents SET state='idle', current_job_id=NULL, last_seen_at=? WHERE id=?",
      )
      .run(Date.now(), agentId);
  }

  function touchAgent(agentId: string): void {
    getOrgsDb()
      .prepare('UPDATE runner_agents SET last_seen_at=? WHERE id=?')
      .run(Date.now(), agentId);
  }

  // Hub-driven ECS task scale-in protection. The Hub owns the queue lease, so it
  // arms/clears protection in lockstep with claim/heartbeat/terminal — far more
  // reliable than the agent's best-effort self-protect (which silently drops
  // under load and leaves long shards exposed to a dynamic scale-in). Off-ECS /
  // unknown cluster → every call is a no-op. Config is fixed for the process.
  const taskProtectionCfg = loadHubTaskProtectionConfig();
  const agentTaskArn = (agentId: string): string | null =>
    (
      getOrgsDb().prepare('SELECT ecs_task_arn FROM runner_agents WHERE id=?').get(agentId) as
        | { ecs_task_arn?: string | null }
        | undefined
    )?.ecs_task_arn ?? null;

  /** What the agent is sent for a job. Null when it is not to run, and then it has ended. */
  async function specFor(job: ClaimedRunnerJob): Promise<unknown> {
    if (job.kind !== 'production_app' && job.kind !== 'production_build') {
      return JSON.parse(job.specJson);
    }
    const end = (state: 'cancelled' | 'lost', detail: string): null => {
      reportRunnerJob({ jobId: job.id, state, detail, now: Date.now() });
      return null;
    };
    try {
      const spec = await opts.production?.fillJob(job);
      return spec ?? end('cancelled', 'the app is no longer wanted');
    } catch (err) {
      console.error(`[runner-routes] production job ${job.id} cannot be handed out:`, err);
      return end('lost', err instanceof Error ? err.message : String(err));
    }
  }

  router.post('/api/runners/register', (req: Request, res: Response) => {
    if (!isRunnerFleetEnabled()) {
      res.status(404).json({ error: 'runner fleet not enabled' });
      return;
    }
    const { fleetToken, orgScope, ecsTaskArn, runnerClass, capabilities, hostCapacity } =
      (req.body ?? {}) as {
        fleetToken?: string;
        orgScope?: string;
        ecsTaskArn?: string;
        runnerClass?: string;
        capabilities?: unknown;
        hostCapacity?: unknown;
      };
    const auth = authenticateFleetToken(fleetToken);
    if (!auth.ok) {
      res.status(401).json({ error: 'invalid fleet token' });
      return;
    }
    // The runner class partitions the queue (Linux DinD `default` vs native
    // `macos`). Baked into the agent token so it can't be spoofed per-claim.
    const runnerClassValid =
      runnerClass && /^[a-z0-9_-]+$/.test(runnerClass) ? runnerClass : 'default';

    // A production host faces the public, so its credential must not open the CI
    // queue, and no CI runner may pass for a production host.
    if (
      auth.productionPool
        ? !isValidProductionHostClass(runnerClassValid)
        : isProductionHostClass(runnerClassValid)
    ) {
      res.status(403).json({
        error: 'the production pool token registers production hosts, and only it does',
      });
      return;
    }

    const capacity = auth.productionPool ? parseProductionResources(hostCapacity) : null;
    if (auth.productionPool && !capacity) {
      res.status(400).json({ error: 'a production host must report its capacity' });
      return;
    }

    // Native (same-UID, no-sandbox) runners are SINGLE-TENANT only. Job code on
    // the Mac runs as the agent user and can read whatever registration
    // credential the runner holds, so that credential must be narrowly scoped:
    // require an ORG-SCOPED token and pin the agent to that org. This makes a
    // leaked native token non-escalating (it can only register agents for the
    // org the runner already serves) and guarantees a native agent never claims
    // another tenant's jobs. A `shared` native agent is refused outright.
    const isNativeClass = runnerClassValid === MACOS_RUNNER_CLASS;
    let scope: string;
    if (isNativeClass) {
      if (!auth.forcedOrgScope) {
        res.status(403).json({
          error:
            'native runner class requires an org-scoped fleet token ' +
            '(FINALIZE_RUNNER_ORG_FLEET_TOKENS); the shared global token cannot register ' +
            'a native single-tenant runner',
        });
        return;
      }
      scope = auth.forcedOrgScope;
    } else {
      // Org-scoped token is always pinned to its org; the global token may
      // register the requested scope (including `shared`) for the container fleet.
      scope =
        auth.forcedOrgScope ??
        (orgScope && /^[A-Za-z0-9_-]+$/.test(orgScope) ? orgScope : 'shared');
    }
    // The agent reports its own ECS task ARN (from the ECS metadata endpoint) so
    // the Hub can protect that exact task on claim. Validate it loosely; off-ECS
    // agents send nothing and the Hub-side protection no-ops.
    const taskArn =
      typeof ecsTaskArn === 'string' && /^arn:aws:ecs:[\w-]+:\d+:task\//.test(ecsTaskArn)
        ? ecsTaskArn
        : null;
    const agentId = randomUUID();
    const now = Date.now();
    getOrgsDb()
      .prepare(
        `INSERT INTO runner_agents (id, org_scope, state, ecs_task_arn, runner_class, host_capacity, registered_at, last_seen_at)
         VALUES (?, ?, 'idle', ?, ?, ?, ?, ?)`,
      )
      .run(
        agentId,
        scope,
        taskArn,
        runnerClassValid,
        capacity && JSON.stringify(capacity),
        now,
        now,
      );
    res.json({
      agentId,
      token: signAgentToken({
        agentId,
        orgScope: scope,
        runnerClass: runnerClassValid,
        capabilities: parseAgentCapabilities(capabilities),
      }),
    });
  });

  router.post(
    '/api/runners/claim',
    requireAgent,
    guardAsyncRoute('claim', async (req: RunnerReq, res: Response) => {
      const agent = req.agent!;
      const orgId = agent.orgScope === 'shared' ? null : agent.orgScope;
      touchAgent(agent.agentId);
      // A task killed mid long-poll (scale-in, Spot) closes the connection.
      // Stop claiming for it, and put back a job claimed just before the close
      // was seen, instead of leaving it leased to a dead agent until reaped.
      let agentGone = false;
      res.on('close', () => {
        if (!res.writableEnded) agentGone = true;
      });
      const deadline = Date.now() + claimWaitMs;
      for (;;) {
        if (agentGone) return;
        const job = claimRunnerJob({
          agentId: agent.agentId,
          orgId,
          runnerClass: agent.runnerClass ?? 'default',
          canRunEnvironments: agent.capabilities?.includes(ENVIRONMENT_CAPABILITY) ?? false,
          canRunDevServerEnvironments:
            agent.capabilities?.includes(DEV_SERVER_ENVIRONMENT_CAPABILITY) ?? false,
          canBuildProductionApps:
            agent.capabilities?.includes(PRODUCTION_BUILD_CAPABILITY) === true && !!opts.production,
          leaseMs,
          now: Date.now(),
        });
        if (job) {
          const spec = await specFor(job);
          if (!spec) continue;
          getOrgsDb()
            .prepare(
              "UPDATE runner_agents SET state='busy', current_job_id=?, last_seen_at=? WHERE id=?",
            )
            .run(job.id, Date.now(), agent.agentId);
          // Arm scale-in protection BEFORE handing the job to the agent (force past
          // the throttle). AWAIT it — not fire-and-forget — so the task is actually
          // confirmed protected (or skipped off-ECS) before it becomes visible to
          // the agent; otherwise a concurrent dynamic scale-in could pick this
          // newly-busy task in the window before UpdateTaskProtection returns. The
          // call never throws (off-ECS / unknown ARN → instant 'skipped'; an ECS
          // failure → 'error', which the per-heartbeat re-arm then retries), so
          // awaiting it can't break the claim handshake.
          await armHubTaskProtection(agentTaskArn(agent.agentId), taskProtectionCfg, {
            force: true,
          });
          if (agentGone) {
            const lostDetail = handBackBeforeStart(job.id, agent.agentId);
            if (lostDetail !== null) {
              // The agent never received it, so it created nothing.
              markRunnerJobCleanupConfirmed(job.id, Date.now());
              failLostJob(
                job.id,
                agent.agentId,
                lostDetail || 'runner agent disconnected before it received the claimed job',
              );
            }
            return;
          }
          // Attach as soon as a live agent owns the job — do NOT wait for the first
          // directive poll. The agent still materializes the worktree + starts DinD
          // *after* claim; if acquire only resolved on that first poll, a hung
          // bring-up kept heartbeats alive while Hub steps sat `queued` forever
          // (electron shard stranded while siblings passed; fleet scaled to 1).
          // Claim-time attach lets the Hub mark steps running and queue `run_step`
          // directives; the agent drains them once bring-up finishes.
          getJobChannel(job.id)?.attach();
          res.json({
            jobId: job.id,
            spec,
            secretsRef: job.secretsRef,
            leaseExpiresAt: job.leaseExpiresAt,
          });
          return;
        }
        if (Date.now() >= deadline || res.writableEnded) {
          res.status(204).end();
          return;
        }
        await sleep(Math.min(500, deadline - Date.now()));
      }
    }),
  );

  router.post(
    '/api/runners/jobs/:jobId/poll',
    requireAgent,
    guardAsyncRoute('poll', async (req: RunnerReq, res: Response) => {
      const jobId = req.params.jobId as string;
      if (!authorizeJob(req.agent!, jobId, res)) return;
      const channel = getJobChannel(jobId);
      if (!channel) {
        res.status(410).json({ error: 'job channel gone (Hub restarted?)' });
        return;
      }
      heartbeatRunnerJob({ jobId, agentId: req.agent!.agentId, leaseMs, now: Date.now() });
      const directive = await channel.nextDirective(pollWaitMs);
      if (directive?.type === 'run_step') markRunnerJobRunning(jobId, Date.now());
      res.json(directive ?? { type: 'idle' });
    }),
  );

  router.post('/api/runners/jobs/:jobId/logs', requireAgent, (req: RunnerReq, res: Response) => {
    const jobId = req.params.jobId as string;
    if (!authorizeJob(req.agent!, jobId, res)) return;
    const channel = getJobChannel(jobId);
    const frames = (
      (req.body?.frames ?? []) as Array<{
        seq: number;
        stepIndex: number;
        stream: 'stdout' | 'stderr';
        data: string;
      }>
    ).filter((f) => f && (f.stream === 'stdout' || f.stream === 'stderr'));
    const now = Date.now();
    // Log activity is liveness — extend the lease so a chatty step never gets reaped.
    heartbeatRunnerJob({ jobId, agentId: req.agent!.agentId, leaseMs, now });
    const kind = getRunnerJobStatus(jobId)?.kind;
    if (kind === 'production_app' || kind === 'production_build') {
      // They hold the app's secrets, so nothing of them is stored as it came.
      const usable = frames.filter((f) => Number.isInteger(f.seq) && isText(f.data));
      opts.production?.recordOutput(jobId, usable);
      res.status(204).end();
      return;
    }
    const redact = runnerJobRedactor(jobId);
    for (const f of frames) {
      const data = isText(f.data) ? redact(f.data) : f.data;
      appendRunnerJobLog({
        jobId,
        seq: f.seq,
        stepIndex: f.stepIndex,
        stream: f.stream,
        data,
        now,
      });
      channel?.onLog(f.stepIndex, f.stream, data);
    }
    res.status(204).end();
  });

  // Dedicated lightweight heartbeat: the agent pings this on a background timer
  // for the whole job (through worktree materialize, DinD startup, and long
  // silent steps), so a live job keeps its lease even when it isn't polling or
  // emitting logs.
  router.post(
    '/api/runners/jobs/:jobId/heartbeat',
    requireAgent,
    (req: RunnerReq, res: Response) => {
      const jobId = req.params.jobId as string;
      if (!authorizeJob(req.agent!, jobId, res)) return;
      // Contact, even when the answer is 410: a stopped desktop's runner keeps
      // heartbeating while it removes the container and saves the home, and
      // the time since its last contact is evidence for a Spot reclaim.
      touchAgent(req.agent!.agentId);
      const now = Date.now();
      const live = heartbeatRunnerJob({ jobId, agentId: req.agent!.agentId, leaseMs, now });
      const spotReported =
        (req.body as { spotInterruption?: unknown } | undefined)?.spotInterruption === true;
      const firstSpotReport =
        spotReported && markRunnerJobSpotInterruption({ jobId, agentId: req.agent!.agentId, now });
      // The agent probes IMDS and sets `spotInterruption: true` once EC2 posts
      // the 2-minute reclaim notice. The instance is certain to die, so on the
      // FIRST report (the stamp is sticky and only lands once) give up on this
      // agent now instead of waiting ~2 minutes for the kill plus a lease
      // expiry: mark the queue row lost and fail the in-process channel with the
      // spot_reclaimed marker. step-runner settles the in-flight step as a
      // `spot_reclaimed` spawn-error and the per-instance infra retry re-queues
      // the shard on a fresh agent. This also keeps the doomed agent's
      // `context canceled` step result from ever being classified, since the
      // channel is already closed when it arrives. Scoped to the claiming agent
      // + a live state, so a stale or spoofed report can't touch other jobs.
      // FINALIZE_SPOT_REQUEUE_ON_NOTICE=0 keeps the stamp but skips the requeue.
      if (firstSpotReport && spotRequeueOnNoticeEnabled()) {
        reportRunnerJob({
          jobId,
          state: 'lost',
          detail: 'spot interruption notice; requeued before the instance was reclaimed',
          now,
        });
        getJobChannel(jobId)?.fail(
          new Error(
            spotReclaimDetail(
              'EC2 Spot interruption notice received; requeuing on a fresh runner before the instance is reclaimed',
            ),
          ),
        );
        void clearHubTaskProtection(agentTaskArn(req.agent!.agentId), taskProtectionCfg);
        res.status(410).json({ error: 'job requeued after spot interruption notice' });
        return;
      }
      // The row is terminal (requeued on a spot notice, reaped, cancelled):
      // whatever this agent is still running is a duplicate whose result the
      // Hub ignores. 410 tells the agent to kill the step now rather than run
      // it to completion (or until the instance dies) beside its replacement.
      // Older agents ignore the heartbeat status, so this is backward compatible.
      if (!live) {
        res.status(410).json({ error: 'job is no longer live' });
        return;
      }
      // Re-arm scale-in protection off the SAME heartbeat that keeps the lease
      // alive (throttled). This is the crux: a long shard keeps heartbeating, so
      // the Hub keeps protection fresh — it can't silently lapse the way the
      // agent's best-effort local self-protect does under load. If heartbeats
      // ever stop, the lease expires and the reaper clears protection: consistent.
      void armHubTaskProtection(agentTaskArn(req.agent!.agentId), taskProtectionCfg, {
        now: () => now,
      });
      res.status(204).end();
    },
  );

  router.post(
    '/api/runners/jobs/:jobId/step-result',
    requireAgent,
    (req: RunnerReq, res: Response) => {
      const jobId = req.params.jobId as string;
      if (!authorizeJob(req.agent!, jobId, res)) return;
      const { stepIndex, exitCode } = (req.body ?? {}) as {
        stepIndex?: number;
        exitCode?: number;
      };
      if (typeof stepIndex !== 'number') {
        res.status(400).json({ error: 'stepIndex (number) required' });
        return;
      }
      getJobChannel(jobId)?.onStepResult(stepIndex, typeof exitCode === 'number' ? exitCode : null);
      res.status(204).end();
    },
  );

  // Bring-up phase timings, sent once by the agent right before its first poll.
  // Best-effort telemetry: a malformed body is ignored, never an error the agent
  // has to handle.
  router.post('/api/runners/jobs/:jobId/bringup', requireAgent, (req: RunnerReq, res: Response) => {
    const jobId = req.params.jobId as string;
    if (!authorizeJob(req.agent!, jobId, res)) return;
    const timings = parseAgentBringupTimings((req.body ?? {}).timings);
    if (timings) getJobChannel(jobId)?.onBringup(timings);
    res.status(204).end();
  });

  router.post('/api/runners/jobs/:jobId/finish', requireAgent, (req: RunnerReq, res: Response) => {
    const jobId = req.params.jobId as string;
    if (!authorizeJob(req.agent!, jobId, res)) return;
    getJobChannel(jobId)?.onFinish();
    if ((req.body as { cleanupConfirmed?: unknown } | undefined)?.cleanupConfirmed === true) {
      markRunnerJobCleanupConfirmed(jobId, Date.now());
    }
    // An environment (or desktop) is only torn down after the Hub ends its
    // row. One that finishes while still live went down on its own: record it
    // as lost so the Hub requeues it instead of routing to a dead upstream.
    getOrgsDb()
      .prepare(
        `UPDATE runner_jobs SET state='lost', detail='environment runner exited', ended_at=?
          WHERE id=? AND kind IN ('environment','desktop') AND state IN ('claimed','running')`,
      )
      .run(Date.now(), jobId);
    // Per-job resource summary (best-effort — never fail the finish handshake).
    if (opts.onJobResources) {
      try {
        const summary = parseResourceSummary((req.body ?? {}).resourceSummary);
        if (summary) {
          const row = getOrgsDb()
            .prepare(
              'SELECT org_id, project_id, run_id, job_id, matrix_key FROM runner_jobs WHERE id=?',
            )
            .get(jobId) as
            | {
                org_id: string;
                project_id: string;
                run_id: string;
                job_id: string;
                matrix_key: string;
              }
            | undefined;
          if (row) {
            opts.onJobResources({
              jobId,
              orgId: row.org_id,
              projectId: row.project_id,
              runId: row.run_id,
              jobName: row.job_id,
              matrixKey: row.matrix_key,
              summary,
            });
          }
        }
      } catch (err) {
        console.warn(
          `[finalize-job-resources] failed to record summary for job ${jobId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    getOrgsDb()
      .prepare(
        "UPDATE runner_agents SET state='idle', current_job_id=NULL, last_seen_at=? WHERE id=?",
      )
      .run(Date.now(), req.agent!.agentId);
    // Job done → release the task so deploys / dynamic scale-in can reclaim this
    // now-idle agent. Fire-and-forget.
    void clearHubTaskProtection(agentTaskArn(req.agent!.agentId), taskProtectionCfg);
    res.status(204).end();
  });

  /** Null for a job of another kind. */
  function environmentJob(jobId: string) {
    const row = getOrgsDb()
      .prepare(
        `SELECT org_id AS orgId, project_id AS projectId, job_id AS label, endpoint,
                enqueued_at AS enqueuedAt, claimed_at AS claimedAt,
                state IN ('claimed','running') AS live,
                json_type(spec_json, '$.environment.layerCache') = 'object' AS layerCache
           FROM runner_jobs WHERE id = ? AND kind = 'environment'`,
      )
      .get(jobId) as
      | {
          orgId: string;
          projectId: string;
          label: string;
          endpoint: string | null;
          enqueuedAt: number;
          claimedAt: number | null;
          live: number;
          layerCache: number | null;
        }
      | undefined;
    return row ?? null;
  }

  // A PR environment job reports its outcome here instead of per-step
  // results: ready with the host:port the Hub routes to, or failed. 410 when
  // the row is no longer live (stopped or rebuilt meanwhile), which tells the
  // agent to tear the stack down.
  router.post(
    '/api/runners/jobs/:jobId/environment',
    requireAgent,
    guardAsyncRoute<RunnerReq>('environment report', async (req, res) => {
      const jobId = req.params.jobId as string;
      if (!authorizeJob(req.agent!, jobId, res)) return;
      const body = (req.body ?? {}) as {
        status?: unknown;
        host?: unknown;
        port?: unknown;
        detail?: unknown;
        boot?: unknown;
      };
      const now = Date.now();
      const job = environmentJob(jobId);
      const booted = (outcome: 'ready' | 'failed' | 'lost'): void => {
        // A repeated report (its answer got lost) finds an endpoint or an ended row.
        if (!job || job.endpoint || !job.live) return;
        const boot = parseEnvironmentBoot(body.boot) ?? newEnvironmentBoot();
        if (job.claimedAt !== null) {
          boot.phases.queue = Math.max(0, job.claimedAt - job.enqueuedAt);
        }
        opts.onEnvironmentBoot?.({
          orgId: job.orgId,
          projectId: job.projectId,
          label: job.label,
          backend: 'remote',
          outcome,
          boot,
        });
      };
      if (body.status === 'ready') {
        const host = typeof body.host === 'string' ? body.host.trim() : '';
        const port = typeof body.port === 'number' ? body.port : NaN;
        if (
          !/^[A-Za-z0-9.:-]{1,255}$/.test(host) ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535
        ) {
          res.status(400).json({ error: 'host (string) and port (1-65535) required' });
          return;
        }
        const ok = setRunnerEnvironmentEndpoint({
          jobId,
          agentId: req.agent!.agentId,
          endpoint: { host, port },
          now,
        });
        if (!ok) {
          res.status(410).json({ error: 'environment job is no longer live' });
          return;
        }
        booted('ready');
        // Signed now rather than when the job was queued, so it has not expired.
        const saveUrl = job?.layerCache
          ? await opts.layerCacheSaveUrl?.(job.orgId, job.projectId)
          : null;
        if (saveUrl) res.status(200).json({ layerCacheSaveUrl: saveUrl });
        else res.status(204).end();
        return;
      }
      if (body.status === 'failed' || body.status === 'lost') {
        const detail =
          typeof body.detail === 'string' && body.detail.trim()
            ? runnerJobRedactor(jobId)(body.detail).slice(0, 2000)
            : body.status === 'lost'
              ? 'environment stopped running'
              : 'environment failed to start';
        // `lost` (the stack died after it was ready) makes the Hub requeue it;
        // `failed` (bring-up failed) does not.
        reportRunnerJob({ jobId, state: body.status, detail, now });
        // Without timings a loss says nothing about the boot.
        if (body.status === 'failed' || parseEnvironmentBoot(body.boot)) booted(body.status);
        res.status(204).end();
        return;
      }
      res.status(400).json({ error: "status must be 'ready', 'failed' or 'lost'" });
    }),
  );

  router.post(
    '/api/runners/jobs/:jobId/production-result',
    requireAgent,
    (req: RunnerReq, res: Response) => {
      const jobId = req.params.jobId as string;
      if (!authorizeJob(req.agent!, jobId, res)) return;
      const result = parseProductionResult(req.body);
      if (!result || !opts.production) {
        res.status(400).json({ error: 'not a production result' });
        return;
      }
      opts.production.recordResult(jobId, result);
      markAgentIdle(req.agent!.agentId);
      void clearHubTaskProtection(agentTaskArn(req.agent!.agentId), taskProtectionCfg);
      res.status(204).end();
    },
  );

  // A production host says every few seconds what runs on it, and is told what
  // should not. Only its own token names the host.
  router.post('/api/runners/production/report', requireAgent, (req: RunnerReq, res: Response) => {
    const runnerClass = req.agent!.runnerClass ?? '';
    if (!isValidProductionHostClass(runnerClass) || !opts.production) {
      res.status(403).json({ error: 'only production hosts report apps' });
      return;
    }
    const report = parseProductionReport(req.body);
    if (!report) {
      res.status(400).json({ error: 'apps and partial (arrays) required' });
      return;
    }
    touchAgent(req.agent!.agentId);
    const host = runnerClass.slice('production-'.length);
    res.json({ remove: opts.production.recordReport(host, report) });
  });

  /** What a production host read of its apps. It names no host: its token does. */
  const observed = <T>(
    what: 'output' | 'usage',
    parse: (body: unknown) => T | null,
    record: (production: ProductionRunnerHooks, host: string, value: T) => object,
  ): void => {
    router.post(
      `/api/runners/production/${what}`,
      requireAgent,
      (req: RunnerReq, res: Response) => {
        const runnerClass = req.agent!.runnerClass ?? '';
        if (!isValidProductionHostClass(runnerClass) || !opts.production) {
          res.status(403).json({ error: 'only production hosts report apps' });
          return;
        }
        const value = parse(req.body);
        if (value === null) {
          res.status(400).json({ error: `not the ${what} of an app` });
          return;
        }
        try {
          res.json(record(opts.production, runnerClass.slice('production-'.length), value));
        } catch (err) {
          // The host keeps what it has and sends it again.
          console.error(`[runner-routes] ${what} of a production app not stored:`, err);
          res.status(503).json({ error: 'not stored, retry' });
        }
      },
    );
  };
  observed('output', parseOutputBatch, (production, host, batch) => ({
    after: production.recordAppOutput(host, batch),
  }));
  observed('usage', parseUsage, (production, host, apps) => {
    production.recordUsage(host, apps);
    return {};
  });

  // An agent that is killed cannot confirm its teardown. The next agent on the
  // host removes what it left and reports the jobs here, under its own id, so
  // this is not limited to the claiming agent. It only accepts environment jobs
  // the agent's scope covers, and all it can do is end them.
  router.post(
    '/api/runners/environments/cleaned',
    requireAgent,
    (req: RunnerReq, res: Response) => {
      const jobIds = (req.body as { jobIds?: unknown } | undefined)?.jobIds;
      if (!Array.isArray(jobIds) || jobIds.length > 1000) {
        res.status(400).json({ error: 'jobIds (array of up to 1000 ids) required' });
        return;
      }
      const { agentId, orgScope } = req.agent!;
      touchAgent(agentId);
      const now = Date.now();
      for (const jobId of jobIds) {
        if (typeof jobId !== 'string') continue;
        const row = getOrgsDb()
          .prepare('SELECT kind, org_id, claimed_by FROM runner_jobs WHERE id = ?')
          .get(jobId) as { kind: string; org_id: string; claimed_by: string | null } | undefined;
        if (row?.kind !== 'environment' || !row.claimed_by) continue;
        if (orgScope !== 'shared' && row.org_id !== orgScope) continue;
        reportRunnerJob({
          jobId,
          state: 'lost',
          detail: 'the runner agent died; its environment was removed by the next one',
          now,
        });
        markRunnerJobCleanupConfirmed(jobId, now);
      }
      res.status(204).end();
    },
  );

  // Desktops no longer exist, but a runner that is still holding one keeps its
  // container and home volume until the Hub answers about the home. Refusing the
  // upload (410) or answering `discard` makes it delete both and finish.
  router.all(
    [
      '/api/runners/jobs/:jobId/desktop-home',
      '/api/runners/jobs/:jobId/desktop-home-rejected',
      '/api/runners/jobs/:jobId/desktop-home-decision',
    ],
    requireAgent,
    (req: RunnerReq, res: Response) => {
      if (!authorizeJob(req.agent!, req.params.jobId as string, res)) return;
      touchAgent(req.agent!.agentId);
      req.resume();
      if (req.path.endsWith('-decision')) res.json({ decision: 'discard' });
      else res.status(410).json({ error: 'desktops were removed; discard this home' });
    },
  );

  // The agent could not run the claimed job to completion (a throw out of
  // runAgentJob — bring-up failure before/around the first step). Fail the channel
  // so the backend's acquire/step wait unblocks NOW (→ infra_error → retry on a
  // fresh agent) and mark the queue row terminal, instead of leaving the shard
  // orphaned until the lease reaper notices the missing heartbeat. Idempotent and
  // safe if the channel is already gone (Hub restart) or the row already terminal.
  // Exception: a job a stopping agent hands back before any step reached it goes
  // back in the queue for another runner (up to a bound; see runner-job-return.ts).
  router.post('/api/runners/jobs/:jobId/error', requireAgent, (req: RunnerReq, res: Response) => {
    const jobId = req.params.jobId as string;
    if (!authorizeJob(req.agent!, jobId, res)) return;
    const agentId = req.agent!.agentId;
    const body = req.body as { detail?: unknown; returnedBeforeStart?: unknown } | undefined;
    const detailRaw = body?.detail;
    let detail =
      typeof detailRaw === 'string' && detailRaw.trim()
        ? runnerJobRedactor(jobId)(detailRaw).slice(0, 2000)
        : 'runner agent reported a job error';
    // A stopping agent handing back a job it never started. Agents without the
    // structured flag send only the detail text.
    const returned = body?.returnedBeforeStart === true || detailIsReturnedBeforeStart(detail);
    if (returned) {
      const lostDetail = handBackBeforeStart(jobId, agentId);
      if (lostDetail === null) {
        res.status(204).end();
        return;
      }
      if (lostDetail) detail = lostDetail;
    }
    failLostJob(jobId, agentId, detail);
    res.status(204).end();
  });

  return router;
}
