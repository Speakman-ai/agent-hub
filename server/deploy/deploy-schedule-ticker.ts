/**
 * Node-cron registration + firing for operator
 * configured DEPLOY SCHEDULES (multi-environment management — the scheduling
 * phase). The store + CRUD live in `deployment-schedule-store.ts`; this module
 * owns the running side: it turns each enabled schedule row into a node-cron
 * task and, on tick, enqueues a deployment for the mapped environment.
 *
 * Locked epic decision `deploy-scheduling`:
 *   Schedule = DB row `{environment, ref, cron, timezone, owner_user_id,
 *   enabled}`. Reuses the node-cron + owner + timezone pattern from
 *   crons/heartbeats; runs under the owner identity. Disabled = a retained
 *   temporary pause. Fires `trigger=schedule` (a new value; `deployments.trigger`
 *   has no CHECK so no migration), honoring the per-env concurrency lock.
 *
 * Gating on each tick mirrors the push/merge trigger hook so the two automated
 * enqueue paths never drift:
 *   1. Re-read the row — a schedule flipped off/deleted between the last minute
 *      boundary and this tick must not fire (the registry stops the task, but a
 *      tick can already be in flight when the row changes).
 *   2. `deploy.yaml` must declare the environment AND the operator must not have
 *      paused it ({@link isEnvironmentDeployable}). A schedule for a removed or
 *      disabled environment is retained but never fires (decision
 *      `environments-config`).
 *   3. The per-environment concurrency lock inside {@link triggerDeployment}: a
 *      busy environment rejects with {@link EnvironmentBusyError}, treated as a
 *      normal skip.
 *
 * node-cron runs a task only when its heartbeat lands on the matching second, so
 * an event-loop stall or a restart across the slot loses it, sometimes without a
 * warning. Slots are therefore tracked in the schedule row, not in node-cron: the
 * tick and a reconcile pass (every {@link RECONCILE_INTERVAL_MS} and at boot) both
 * go through {@link handleDueSlot}, which claims the latest due slot in SQLite
 * before firing. The claim is what keeps a slot to one deployment when the two
 * race or the Hub restarts. A slot older than {@link CATCH_UP_GRACE_MS} is
 * recorded as missed instead of deploying at an unexpected time of day.
 *
 * Every failure is logged and swallowed — a bad schedule (missing deploy.yaml,
 * vanished ref, busy env) must never take down the scheduler or crash the tick.
 */
import path from 'path';
import { rm } from 'fs/promises';
import cron, { type ScheduledTask } from 'node-cron';
import type {
  AppConfig,
  BroadcastFn,
  DeploymentEnvironmentScheduleRow,
  Project,
} from '../types.js';
import { defaultTickOptions, estimateIntervalSeconds, wrapCronTick } from '../cron-tick.js';
import {
  triggerDeployment as defaultTriggerDeployment,
  EnvironmentBusyError,
  type DeployOrchestratorDeps,
} from './deploy-orchestrator.js';
import { DeployConfigError, loadDeployConfig, type DeployConfig } from './deploy-config.js';
import { loadEffectiveDeployConfig } from './deploy-settings-store.js';
import { prepareDeploymentCheckout } from './deployment-checkout.js';
import { isEnvironmentDeployable as defaultIsEnvironmentDeployable } from './deployment-env-config-store.js';
import {
  getSchedule as defaultGetSchedule,
  listEnabledSchedules as defaultListEnabledSchedules,
  claimScheduleSlot,
  settleScheduleSlot,
  type DeployScheduleSlotStatus,
} from './deployment-schedule-store.js';
import { buildDeployOrchestratorDeps } from './deploy-trigger-hook.js';
import { latestDueSlot } from './deploy-schedule-slots.js';
import {
  deployScheduleNoticeEvent,
  formatSlot,
  type DeployScheduleNotice,
} from './deploy-schedule-notice.js';
import type { ReleaseDigestRunner } from '../release-digest.js';
import { scheduleHubJob } from '../hub-jobs.js';
import { automaticWorkOwner, automaticWorkRefusal } from '../project-autonomy.js';

/** How late a slot may still start. Older slots are reported, not deployed. */
export const CATCH_UP_GRACE_MS = 15 * 60_000;
export const RECONCILE_INTERVAL_MS = 30_000;
/** The reconcile pass leaves slots this fresh to the cron tick. */
const TICK_HEAD_START_MS = 5_000;
/** A tick can match its second and still start late if the loop then stalls. */
const LATE_TICK_MS = 60_000;
/** Slots closer together than this are one gap in a fast schedule, not two misses. */
const DISTINCT_MISS_MS = 60_000;
/** A schedule failing the same way more often than this notifies once. */
const REPEAT_NOTICE_WINDOW_MS = 60 * 60_000;

/** What came of one attempt. `reason` is set when the owner should hear about it. */
export interface ScheduledDeploymentOutcome {
  status: Exclude<DeployScheduleSlotStatus, 'pending' | 'missed' | 'interrupted'>;
  deploymentId?: string;
  reason?: string;
}

type CheckoutResult = { worktreePath: string; resolvedRef: string };

export interface DeployScheduleTickerDeps {
  broadcast: BroadcastFn;
  config: AppConfig;
  findProject: (id: string) => Project | null | undefined;
  releaseDigestRunner?: ReleaseDigestRunner;
  /** Test seam — defaults to {@link prepareDeploymentCheckout}. */
  prepareCheckout?: (args: { project: Project; ref: string }) => Promise<CheckoutResult>;
  /** Test seam — defaults to {@link loadDeployConfig}. */
  loadConfig?: (deployYamlPath: string) => Promise<DeployConfig>;
  /** Test seam — defaults to {@link defaultTriggerDeployment}. */
  triggerDeployment?: typeof defaultTriggerDeployment;
  /** Test seam — defaults to {@link defaultIsEnvironmentDeployable}. */
  isEnvironmentDeployable?: typeof defaultIsEnvironmentDeployable;
  /** Test seam — defaults to {@link defaultGetSchedule}. */
  getSchedule?: typeof defaultGetSchedule;
  /** Test seam — defaults to {@link defaultListEnabledSchedules}. */
  listEnabledSchedules?: typeof defaultListEnabledSchedules;
  /** Test seam — the node-cron scheduler. Defaults to {@link cron.schedule}. */
  scheduleFn?: typeof cron.schedule;
  /** Orchestrator overrides (runner backend, clock, env, …) for tests. */
  orchestratorDeps?: Partial<DeployOrchestratorDeps>;
  /** Test seam for the wall clock, in epoch ms. */
  now?: () => number;
  /** Override for tests to capture log lines. */
  log?: (msg: string) => void;
}

// Module-level state
/** scheduleId → running node-cron task. Registered at boot + on CRUD change. */
const scheduleTasks = new Map<string, ScheduledTask>();
let reconcileTimer: ReturnType<typeof setInterval> | null = null;

/** Injected deps (set via {@link initDeploySchedules}). */
let tickerDeps: DeployScheduleTickerDeps | null = null;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultLog(msg: string): void {
  console.log(msg);
}

async function cleanupCheckout(checkout: CheckoutResult | null): Promise<void> {
  if (!checkout) return;
  try {
    await rm(checkout.worktreePath, { recursive: true, force: true });
  } catch {
    /* best-effort — a leaked temp dir is preferable to crashing the tick */
  }
}

/**
 * Fire a single schedule: checkout `ref`, confirm the environment is still
 * deployable, and enqueue the deployment under the owner's identity. Never
 * rejects: every failure is logged and returned as the outcome. Exported for tests.
 */
export async function runScheduledDeployment(
  schedule: DeploymentEnvironmentScheduleRow,
  deps: DeployScheduleTickerDeps,
): Promise<ScheduledDeploymentOutcome> {
  const prepareCheckout = deps.prepareCheckout ?? prepareDeploymentCheckout;
  const loadRepoConfig = deps.loadConfig ?? loadDeployConfig;
  // Environments saved in the Deployments settings win over deploy.yaml.
  const loadConfig = (deployYamlPath: string): Promise<DeployConfig> =>
    loadEffectiveDeployConfig(schedule.project_id, () => loadRepoConfig(deployYamlPath));
  const trigger = deps.triggerDeployment ?? defaultTriggerDeployment;
  const isDeployable = deps.isEnvironmentDeployable ?? defaultIsEnvironmentDeployable;
  const getSchedule = deps.getSchedule ?? defaultGetSchedule;
  const log = deps.log ?? defaultLog;

  // Re-read: the task is stopped when a schedule flips off / is deleted, but a
  // tick already dispatched to the macrotask queue can still run against a stale
  // snapshot. The DB row is the source of truth for enabled + ref + owner.
  const current = getSchedule(schedule.project_id, schedule.id);
  if (!current || current.enabled !== 1) return { status: 'cancelled' };

  const project = deps.findProject(current.project_id);
  if (!project) {
    log(`[deploy-schedule] ${current.project_id}/${current.id}: project not found — skipped`);
    return {
      status: 'failed',
      reason: `project ${current.project_id} no longer exists in Agent Hub`,
    };
  }

  const refused = (): boolean =>
    automaticWorkRefusal(project, 'deploy', `schedule ${current.id}`) !== null;
  if (refused()) return { status: 'paused' };

  const orchestratorDeps = buildDeployOrchestratorDeps({
    broadcast: deps.broadcast,
    config: deps.config,
    findProject: deps.findProject,
    prepareCheckout,
    releaseDigestRunner: deps.releaseDigestRunner,
    overrides: deps.orchestratorDeps,
  });

  const label = `${project.id} env "${current.environment_name}" @ ${current.ref}`;
  let checkout: CheckoutResult | null = null;
  try {
    checkout = await prepareCheckout({ project, ref: current.ref });
    const config = await loadConfig(path.join(checkout.worktreePath, '.agent-hub', 'deploy.yaml'));
    const declared = [...config.environments.keys()];
    // environments-config: absent from deploy.yaml OR operator-paused ⇒ skip.
    if (!isDeployable(project.id, current.environment_name, declared)) {
      log(`[deploy-schedule] ${label}: not deployable — skipped`);
      await cleanupCheckout(checkout);
      // Pausing is the operator's own choice; a vanished environment is not.
      return declared.includes(current.environment_name)
        ? { status: 'paused' }
        : {
            status: 'not_configured',
            reason: `the environment is not declared in deploy.yaml at ${current.ref}`,
          };
    }

    // Asked again: the checkout above takes long enough for a pause to land.
    if (refused()) {
      await cleanupCheckout(checkout);
      return { status: 'paused' };
    }

    const deployment = await trigger(
      {
        projectId: project.id,
        environment: current.environment_name,
        ref: checkout.resolvedRef,
        worktreePath: checkout.worktreePath,
        config,
        trigger: 'schedule',
        // Runs under the schedule owner's identity (deploy-scheduling); null =
        // system-owned, matching a push-driven trigger. On a self-running
        // project it is the project's owner.
        triggeredBy: automaticWorkOwner(project) ?? current.owner_user_id,
        meta: { triggeredBySchedule: current.id, cron: current.cron },
        deferRun: true,
        cleanupWorktreeOnTerminal: true,
      },
      orchestratorDeps,
    );
    // Ownership of the worktree transfers to the orchestrator once the row
    // exists; on ANY throw below/above we still own it (cleanup is idempotent).
    checkout = null;
    log(`[deploy-schedule] ${label} → deploy (${deployment.id})`);
    return { status: 'deployed', deploymentId: deployment.id };
  } catch (err) {
    await cleanupCheckout(checkout);
    if (err instanceof EnvironmentBusyError) {
      log(`[deploy-schedule] ${label}: env busy — skipped`);
      return { status: 'busy', reason: 'another deployment was already running there' };
    } else if (err instanceof DeployConfigError && err.reason === 'not_found') {
      // No deploy.yaml at this ref (or the ref vanished) ⇒ nothing to deploy.
      log(`[deploy-schedule] ${label}: no deploy.yaml at ref — skipped`);
      return { status: 'not_configured', reason: `there is no deploy.yaml at ${current.ref}` };
    }
    log(`[deploy-schedule] ${label}: deploy failed: ${errMessage(err)}`);
    return { status: 'failed', reason: errMessage(err).slice(0, 200) };
  }
}

function describeDelay(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** Log a problem with a slot and tell the schedule's owner. Never throws. */
function notifyOwner(
  row: DeploymentEnvironmentScheduleRow,
  deps: DeployScheduleTickerDeps,
  notice: DeployScheduleNotice,
): void {
  const label = `${row.project_id} env "${row.environment_name}" schedule ${row.id}`;
  (deps.log ?? defaultLog)(`[deploy-schedule] ${label}: ${notice.kind}: ${notice.message}`);
  try {
    deps.broadcast(deployScheduleNoticeEvent(row, notice, !deps.findProject(row.project_id)));
  } catch (err) {
    console.error(`[deploy-schedule] ${label}: notification failed:`, errMessage(err));
  }
}

/**
 * Settle the schedule's latest due slot, if it has one nobody claimed: deploy
 * it, or report it missed when it is past the grace window. Exported for tests.
 */
export async function handleDueSlot(
  schedule: DeploymentEnvironmentScheduleRow,
  deps: DeployScheduleTickerDeps,
  source: 'tick' | 'reconcile',
): Promise<void> {
  const row = (deps.getSchedule ?? defaultGetSchedule)(schedule.project_id, schedule.id);
  if (!row || row.enabled !== 1 || row.handled_through_ms === null) return;

  const now = (deps.now ?? Date.now)();
  const horizon = source === 'tick' ? now : now - TICK_HEAD_START_MS;
  const slotMs = latestDueSlot(row.cron, row.timezone, row.handled_through_ms, horizon);
  if (slotMs === null) return;
  // Only the latest slot can run; anything unclaimed before it was missed.
  const earlierMs = latestDueSlot(
    row.cron,
    row.timezone,
    row.handled_through_ms,
    slotMs - DISTINCT_MISS_MS,
  );

  const lateMs = now - slotMs;
  const overdue = lateMs > CATCH_UP_GRACE_MS;

  const target = `${row.environment_name} @ ${row.ref}`;
  const slotTime = formatSlot(slotMs, row.timezone);
  // Nothing would have deployed to a paused environment or project, so nothing was missed.
  const project = deps.findProject(row.project_id);
  const paused =
    !(deps.isEnvironmentDeployable ?? defaultIsEnvironmentDeployable)(
      row.project_id,
      row.environment_name,
      [row.environment_name],
    ) ||
    (!!project && automaticWorkRefusal(project, 'deploy', `schedule ${row.id}`) !== null);
  if (!claimScheduleSlot(row, slotMs, overdue ? 'missed' : 'pending')) return;

  const reportMissed = (missedMs: number, message: string): void => {
    if (paused) {
      (deps.log ?? defaultLog)(
        `[deploy-schedule] ${row.project_id}/${row.id}: slot passed while the environment or project is paused`,
      );
      return;
    }
    notifyOwner(row, deps, { kind: 'missed', slotMs: missedMs, message });
  };

  if (overdue) {
    reportMissed(
      slotMs,
      `${target} was due ${slotTime} and the Hub could not start it in time. ` +
        `It is skipped because it is more than ${CATCH_UP_GRACE_MS / 60_000} minutes late.` +
        (earlierMs === null ? '' : ' Earlier runs were missed too.'),
    );
    return;
  }
  if (earlierMs !== null) {
    reportMissed(
      earlierMs,
      `${target} was due ${formatSlot(earlierMs, row.timezone)} and did not run. ` +
        `The ${slotTime} run replaces it.`,
    );
  }

  let outcome: ScheduledDeploymentOutcome;
  try {
    outcome = await runScheduledDeployment(row, deps);
  } catch (err) {
    outcome = { status: 'failed', reason: errMessage(err).slice(0, 200) };
    console.error(`[deploy-schedule] ${row.project_id}/${row.id} run error:`, errMessage(err));
  }
  settleScheduleSlot(row, slotMs, outcome.status);

  if (outcome.status === 'deployed') {
    if (source === 'reconcile' || lateMs >= LATE_TICK_MS) {
      notifyOwner(row, deps, {
        kind: 'late',
        slotMs,
        message: `${target} was due ${slotTime} and started ${describeDelay(lateMs)} late.`,
        deploymentId: outcome.deploymentId,
      });
    }
    return;
  }
  const repeat =
    row.last_slot_status === outcome.status &&
    row.last_slot_ms !== null &&
    slotMs - row.last_slot_ms < REPEAT_NOTICE_WINDOW_MS;
  if (outcome.reason && !repeat) {
    notifyOwner(row, deps, {
      kind: 'not_started',
      slotMs,
      message: `${target}, due ${slotTime}, did not start: ${outcome.reason}`,
    });
  }
}

/**
 * Settle every enabled schedule's due slot. Independent of node-cron, whose
 * missed-execution hook stays silent for a task's first slot after a restart.
 * Resolves once every started deployment is enqueued. Exported for tests.
 */
export async function reconcileDeploySchedules(deps: DeployScheduleTickerDeps): Promise<void> {
  const listEnabled = deps.listEnabledSchedules ?? defaultListEnabledSchedules;
  await Promise.all(
    listEnabled().map((row) =>
      handleDueSlot(row, deps, 'reconcile').catch((err: unknown) => {
        console.error(
          `[deploy-schedule] reconcile error for ${row.project_id}/${row.id}:`,
          errMessage(err),
        );
      }),
    ),
  );
}

function runReconcile(deps: DeployScheduleTickerDeps): void {
  reconcileDeploySchedules(deps).catch((err: unknown) => {
    console.error('[deploy-schedule] reconcile error:', errMessage(err));
  });
}

/**
 * A slot still pending at boot was claimed by a Hub that stopped before the
 * deployment was enqueued. It is not retried, since it may have got that far.
 */
function reportInterruptedSlots(
  rows: DeploymentEnvironmentScheduleRow[],
  deps: DeployScheduleTickerDeps,
): void {
  for (const row of rows) {
    if (row.last_slot_status !== 'pending' || row.last_slot_ms === null) continue;
    if (!settleScheduleSlot(row, row.last_slot_ms, 'interrupted')) continue;
    notifyOwner(row, deps, {
      kind: 'not_started',
      slotMs: row.last_slot_ms,
      message:
        `${row.environment_name} @ ${row.ref}, due ${formatSlot(row.last_slot_ms, row.timezone)}, ` +
        'was interrupted by a Hub restart and will not be retried. Check Deployments before starting it again.',
    });
  }
}

function stopReconcile(): void {
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
}

/** Stop and drop the running task for a schedule (if any). */
function stopTask(scheduleId: string): void {
  const existing = scheduleTasks.get(scheduleId);
  if (existing) {
    existing.stop();
    scheduleTasks.delete(scheduleId);
  }
}

/**
 * (Re)register a node-cron task for a schedule row. A disabled row stops any
 * running task and registers nothing (a retained pause). Called at boot for
 * every enabled schedule and by the CRUD routes after a create/update.
 */
function registerSchedule(
  row: DeploymentEnvironmentScheduleRow,
  deps: DeployScheduleTickerDeps,
): void {
  stopTask(row.id);
  if (row.enabled !== 1) return;

  const scheduleFn = deps.scheduleFn ?? ((...args) => scheduleHubJob('deploy-schedules', ...args));
  const name = `deploy-schedule:${row.project_id}:${row.id}`;
  const task = scheduleFn(
    row.cron,
    wrapCronTick(
      () =>
        handleDueSlot(row, deps, 'tick').catch((err: unknown) => {
          console.error(`[deploy-schedule] ${name} tick error:`, errMessage(err));
        }),
      name,
    ),
    defaultTickOptions({
      intervalSeconds: estimateIntervalSeconds(row.cron),
      timezone: row.timezone ?? undefined,
      name,
    }),
  );
  scheduleTasks.set(row.id, task);
}

/**
 * Register every enabled schedule at boot and stash deps so the CRUD routes can
 * refresh individual registrations without re-plumbing the orchestrator wiring.
 * Then settles slots that came due while the Hub was down and keeps reconciling.
 * Idempotent: clears any existing tasks first, so a re-init re-syncs cleanly.
 */
export function initDeploySchedules(deps: DeployScheduleTickerDeps): void {
  tickerDeps = deps;
  for (const id of [...scheduleTasks.keys()]) stopTask(id);

  const listEnabled = deps.listEnabledSchedules ?? defaultListEnabledSchedules;
  const rows = listEnabled();
  let count = 0;
  for (const row of rows) {
    try {
      registerSchedule(row, deps);
      count += 1;
    } catch (err) {
      console.error(
        `[deploy-schedule] failed to register ${row.project_id}/${row.id}:`,
        errMessage(err),
      );
    }
  }
  if (count > 0) console.log(`[deploy-schedule] registered ${count} enabled schedule(s) on boot`);

  stopReconcile();
  reportInterruptedSlots(rows, deps);
  runReconcile(deps);
  reconcileTimer = setInterval(() => runReconcile(deps), RECONCILE_INTERVAL_MS);
  reconcileTimer.unref();
}

/**
 * Re-sync one schedule's node-cron registration from the DB row. Called by the
 * CRUD routes after a create or update so a new/edited/paused schedule takes
 * effect immediately without a restart. No-op before {@link initDeploySchedules}
 * (e.g. in unit tests that never boot the scheduler).
 */
export function refreshScheduleRegistration(projectId: string, scheduleId: string): void {
  if (!tickerDeps) return;
  const getSchedule = tickerDeps.getSchedule ?? defaultGetSchedule;
  const row = getSchedule(projectId, scheduleId);
  if (!row) {
    stopTask(scheduleId);
    return;
  }
  try {
    registerSchedule(row, tickerDeps);
  } catch (err) {
    console.error(
      `[deploy-schedule] failed to refresh ${projectId}/${scheduleId}:`,
      errMessage(err),
    );
  }
}

/** Stop and drop a schedule's task — called by the CRUD delete route. */
export function unregisterSchedule(scheduleId: string): void {
  stopTask(scheduleId);
}

/** Test/shutdown helper: stop every registered task and clear injected deps. */
export function stopAllDeploySchedules(): void {
  for (const id of [...scheduleTasks.keys()]) stopTask(id);
  stopReconcile();
  tickerDeps = null;
}

/** Test introspection: ids of schedules with a live node-cron task. */
export function getRegisteredScheduleIds(): string[] {
  return [...scheduleTasks.keys()];
}
