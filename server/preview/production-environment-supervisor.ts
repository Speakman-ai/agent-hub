/**
 * Keeps the live apps of self-running projects running (`production-environment.ts`).
 *
 * Every few seconds, and when a host reports, each open instance is taken one step
 * further: built, placed, started, watched, moved off a lost machine, or taken
 * down. What to do is read from the database and from what the hosts say runs on
 * them, never from this process. After a Hub restart it goes on where it was, and
 * an app that kept running is found running.
 *
 * It protects what is live, so it does not ask the gate for automatic work: a paused
 * project keeps its app. Putting a new commit live does ask
 * (`startProductionInstance`).
 *
 * A container that ends is started again by the agent on its host, also while the
 * Hub is down (`finalize/runner-agent-production.ts`).
 */
import { rm } from 'fs/promises';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { readDeployYamlAtCommit } from '../deploy/deployment-checkout.js';
import { loadStoredDeployConfig } from '../deploy/deploy-settings-lazy.js';
import type { DeployMigrateConfig } from '../deploy/deploy-migrate.js';
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';
import { loadEnvironmentSecretsForDeploy } from '../deploy/deployment-env-secrets-store.js';
import {
  APP_STATUSES,
  MAX_APP_LOG_CHARS,
  productionImageTag,
  type ProductionAppReport,
  type ProductionAppUsage,
  type ProductionJobResult,
  type ProductionOutputBatch,
} from '../finalize/production-job-wire.js';
import type { RunnerJobWireSpec } from '../finalize/runner-backend-remote.js';
import { reconcileFleetCapacity } from '../finalize/runner-fleet-scaler.js';
import { resolveBundleStore } from '../finalize/runner-backend.js';
import { resolveEnvironmentRunnerClass, resolveRunsOnImage } from '../finalize/runner-images.js';
import {
  appendRunnerJobLog,
  cancelRunnerJob,
  enqueueRunnerJob,
  getRunnerJobStatus,
  readRunnerJobLogs,
  reportRunnerJob,
  runnerJobEndedAt,
  type ClaimedRunnerJob,
  type RunnerJobStatus,
} from '../finalize/runner-queue.js';
import {
  createWorktreeBundle,
  worktreeBundleKey,
  type BundleStore,
  type WorktreeRef,
} from '../finalize/worktree-bundle.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import {
  ProductionPlanError,
  assertProductionPlan,
  type ProductionAppTarget,
} from './production-app-plan.js';
import {
  DATABASE_URL,
  ensureProductionDatabase,
  migrationToRun,
  noteDatabaseInUse,
  productionMigrationOf,
  startPlan,
  waitsForDatabase,
  withBuildPlaceholder,
} from './production-database.js';
import {
  endMigration,
  listOpenMigrations,
  noteMigrationFailure,
  noteMigrationHost,
  releaseMigration,
  reserveMigration,
} from './production-database-store.js';
import { withPlansPlaceholder, withProductionPlans } from '../billing/plan-catalog.js';
import {
  noteAppKeyGiven,
  withStripeKeys,
  withStripePlaceholders,
} from '../billing/stripe-app-env.js';
import { ensureMailSender, withMailCredentials, withMailPlaceholders } from './production-email.js';
import { PRODUCTION_APP_UNHEALTHY_EVENT } from './production-environment-event.js';
import { PRODUCTION_ENVIRONMENT, removeProductionEnvironment } from './production-environment.js';
import {
  getCurrentInstanceId,
  getInstance,
  getInstanceByJob,
  keptLogs,
  listCurrentInstances,
  listOpenInstances,
  listOpenInstancesOn,
  listStoredArchives,
  listUnsentNotices,
  loadPlan,
  patchInstance,
  savePlan,
  saveSkippedSteps,
  type ProductionInstance,
  type ProductionInstancePatch,
} from './production-environment-store.js';
import { nextAppPort, takeAppPort } from './production-domains-store.js';
import { noteAppState, noteRestarts, noteUsage } from './production-health-history.js';
import {
  forgetOutputCursors,
  outputCursor,
  storeOutput as storeAppOutput,
} from './production-output.js';
import {
  getProductionSlot,
  listProductionHosts,
  releaseProductionSlot,
  reserveProductionSlot,
} from './production-host-pool.js';
import {
  productionImageKey,
  resolveProductionImageStore,
  type ProductionImageStore,
} from './production-image-store.js';
import { ENVIRONMENT_RUNS_ON } from './pr-environment-runner.js';
import {
  hostedSecretsOf,
  maskEarlierInstances,
  noteSecretsGiven,
  productionRedactor,
  redactProductionOutput,
  type RedactionDeps,
} from './production-redaction.js';
import { JobOutput, type OutputFrame } from './production-job-output.js';
import { CannotBuildError, checkOutForProduction } from './production-source.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const PRODUCTION_SUPERVISE_MS = 15 * SECOND;
/** Tries that ended without an answer about the app: a lost runner, a lost agent. */
const MAX_ATTEMPTS = 3;
/** Hosts report every 10 seconds. Long enough for their agent, or the Hub, to restart. */
export const HOST_SILENCE_MS = 5 * MINUTE;
/** A report may have been written before the start it does not show had ended. */
const REPORT_LAG_MS = 30 * SECOND;
/** One look at a host can catch it between two states. Longer, and the app is started again. */
const INCOMPLETE_GRACE_MS = 30 * SECOND;
/** An agent whose job was taken away may go on until its next heartbeat. */
const CANCEL_LAG_MS = MINUTE;
/** AWS lists a machine as gone when it begins to end it. Its programs run a little longer. */
const MACHINE_END_MS = 10 * MINUTE;
/** Live for this long, the next failure is news again. */
const RECOVERED_AFTER_MS = 10 * MINUTE;
/** Built versions kept per project, so that one can be started again or gone back to. */
export const KEPT_ARCHIVES = 3;

const LIVE_JOB_STATES = ['queued', 'claimed', 'running'];

/** What a build is made from. */
export interface PreparedBuild {
  sha: string;
  composeFile: string;
  target: ProductionAppTarget;
  worktree: WorktreeRef;
  /** Names of `preview` steps, which production does not run. */
  skippedSteps?: string[];
}

export interface ProductionSupervisorDeps {
  /** In the organization `getActiveOrgId` names. */
  findProject: (id: string) => Project | null;
  /** The notification fan-out. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Told instead of the owner on an install with no sign-in, where none is stored. */
  projectViewers: (projectId: string) => string[];
  images?: () => ProductionImageStore | null;
  bundles?: () => BundleStore | null;
  prepareBuild?: (project: Project, instance: ProductionInstance) => Promise<PreparedBuild>;
  secrets?: (projectId: string) => { env: Record<string, string>; redactValues: string[] };
  orgs?: () => OrgDatabase[];
  scale?: () => void;
  now?: () => number;
  log?: (msg: string) => void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** What a commit runs in production, and what migrates its database first. */
async function productionConfigAt(
  project: Project,
  sha: string,
  sourcePath: string,
): Promise<{ preview: PreviewConfig; migrate: DeployMigrateConfig | null }> {
  const stored = await loadStoredDeployConfig(project.id);
  const at = stored ? null : await readDeployYamlAtCommit({ project, sha, sourcePath });
  const config = stored ?? (at?.kind === 'present' ? parseDeployConfig(at.raw) : null);
  const preview = config?.preview;
  if (!preview) {
    throw new CannotBuildError(
      'The project has no "preview" block in .agent-hub/deploy.yaml, which says what to run.',
    );
  }
  return { preview, migrate: config.environments.get(PRODUCTION_ENVIRONMENT)?.migrate ?? null };
}

/** Check out a commit of the default branch, and ship it to the runners. */
async function prepareBuildFromRepo(
  bundles: BundleStore,
  variables: Record<string, string>,
  project: Project,
  instance: ProductionInstance,
): Promise<PreparedBuild> {
  const { worktreePath, sha } = await checkOutForProduction(project, instance.commitSha);
  try {
    const { preview, migrate } = await productionConfigAt(project, sha, worktreePath);
    // Never the values pull request environments get, which are not production's.
    const missing = preview.secrets.filter((name) => !Object.hasOwn(variables, name));
    if (missing.length) {
      throw new CannotBuildError(
        `The app needs ${missing.join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} to the secrets of the "${PRODUCTION_ENVIRONMENT}" environment.`,
      );
    }
    const worktree = await createWorktreeBundle({
      worktreePath,
      key: worktreeBundleKey(instance.orgId, `production-${instance.id}`, sha),
      store: bundles,
      rev: sha,
    });
    return {
      sha,
      composeFile: preview.compose,
      target: {
        size: instance.size,
        service: preview.service,
        port: preview.port,
        health: preview.health,
        healthTimeoutMs: preview.healthTimeoutMinutes * MINUTE,
        ...(migrate && {
          migrate: {
            service: migrate.service ?? preview.service,
            command: migrate.run,
            timeoutMs: migrate.timeoutMinutes * MINUTE,
          },
        }),
      },
      worktree,
      skippedSteps: preview.steps.map((s) => s.name),
    };
  } finally {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
}

const POOL_REASONS_THAT_PASS = new Set(['production_pool_full']);

export function createProductionSupervisor(deps: ProductionSupervisorDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[production] ${m}`));
  const orgs = deps.orgs ?? openOrgDatabases;
  const images = deps.images ?? resolveProductionImageStore;
  const bundles = deps.bundles ?? resolveBundleStore;
  const scale = deps.scale ?? (() => void reconcileFleetCapacity());
  const secretsOf =
    deps.secrets ?? ((id) => loadEnvironmentSecretsForDeploy(id, PRODUCTION_ENVIRONMENT));
  /** What a build gets. The CI fleet runs code agents wrote, so no database, no mail and no Stripe key. */
  const buildVariables = (
    i: ProductionInstance,
    env = secretsOf(i.projectId).env,
  ): Record<string, string> =>
    withPlansPlaceholder(
      i,
      withStripePlaceholders(
        i,
        withMailPlaceholders(i, withBuildPlaceholder(i.orgId, i.projectId, env)),
      ),
    );
  const prepareBuild =
    deps.prepareBuild ??
    (async (project, instance) => {
      const store = bundles();
      if (!store) throw new Error('This Hub has no bucket for worktrees.');
      return prepareBuildFromRepo(store, buildVariables(instance), project, instance);
    });
  const reportedUnknown = new Set<string>();

  const change = (i: ProductionInstance, patch: ProductionInstancePatch): void =>
    patchInstance(i.id, patch, now());

  /** Run `fn` in the organization of an instance. Null when that one cannot be opened now. */
  function inOrgOf<T>(i: ProductionInstance, fn: () => T): T | null {
    const org = orgs().find((o) => o.orgId === i.orgId);
    return org?.handle ? runInOrg({ orgId: i.orgId, handle: org.handle }, fn) : null;
  }

  const redaction: RedactionDeps = {
    orgs,
    ...(deps.secrets && { currentValues: (id: string) => secretsOf(id).redactValues }),
  };
  /** For everything an app, its build or its host says. */
  const masked = (i: ProductionInstance, text: string): string =>
    redactProductionOutput(i, text, redaction);

  const maskedLogs = (i: ProductionInstance, text: string): string => {
    // Cut off at the limit, a first line may begin in the middle of a secret.
    if (text.length < MAX_APP_LOG_CHARS) return keptLogs(masked(i, text));
    const lineEnd = text.indexOf('\n');
    if (lineEnd < 0) return 'The output is left out: it is one line too long to mask secrets in.';
    return keptLogs(masked(i, text.slice(lineEnd + 1)));
  };

  /** Output of running jobs whose line has not ended. Lost with a restart, and left out then. */
  const outputs = new Map<string, JobOutput>();

  function storeOutput(jobId: string, frames: readonly OutputFrame[]): void {
    const i = frames.length ? getInstanceByJob(jobId) : null;
    if (!i) return;
    try {
      const redact = productionRedactor(i, redaction);
      for (const f of frames) {
        appendRunnerJobLog({ ...f, jobId, data: redact(f.data), now: now() });
      }
    } catch (err) {
      log(`${i.projectId} ${i.id}: output is not stored, as it cannot be masked: ${message(err)}`);
    }
  }

  function endOutput(jobId: string): void {
    const output = outputs.get(jobId);
    outputs.delete(jobId);
    if (output) storeOutput(jobId, output.end());
  }

  function jobLogs(jobId: string): string {
    let text = '';
    for (let after = -1; ; ) {
      const frames = readRunnerJobLogs({ jobId, afterSeq: after });
      if (!frames.length) return text;
      text = keptLogs(text + frames.map((f) => f.data).join(''));
      after = frames[frames.length - 1]!.seq;
    }
  }

  /** Down, and it stays down unless its host or a person changes something. */
  function unhealthy(
    i: ProductionInstance,
    reason: string,
    said: string,
    patch: ProductionInstancePatch = {},
  ): void {
    const detail = masked(i, said);
    if (i.state === 'unhealthy' && i.reason === reason && i.detail === detail) {
      if (Object.keys(patch).length) change(i, patch);
      return;
    }
    log(`${i.projectId} ${i.id}: unhealthy, ${reason}: ${detail}`);
    change(i, {
      state: 'unhealthy',
      reason,
      detail,
      liveSince: null,
      ...(i.noticeKey ? {} : { noticeKey: `production_app:${i.id}:${now()}`, noticeSentAt: null }),
      ...patch,
    });
  }

  const isLive = (job: RunnerJobStatus | null): boolean =>
    job !== null && LIVE_JOB_STATES.includes(job.state);

  /** Asked again after every await: a person can stop the app or delete the project meanwhile. */
  function stillWanted(id: string): boolean {
    const i = getInstance(id);
    return i !== null && i.stopRequestedAt === null && i.endedAt === null && !i.purge;
  }

  // Building

  async function build(i: ProductionInstance): Promise<void> {
    const job = i.buildJobId ? getRunnerJobStatus(i.buildJobId) : null;
    if (job && LIVE_JOB_STATES.includes(job.state)) return;
    if (job?.state === 'failed') return failBuild(i, job.detail ?? 'The build failed.');
    if (job?.state === 'succeeded' && i.hasPlan) return change(i, { state: 'starting' });
    if (i.buildAttempts >= MAX_ATTEMPTS) {
      return failBuild(i, job?.detail ?? i.detail ?? 'The build did not finish.');
    }
    const project = deps.findProject(i.projectId);
    if (!project) return;
    const buildAttempts = i.buildAttempts + 1;
    ensureMailSender(project, i.orgId, now());
    // Before the build, which has to know that there is one. It is made meanwhile.
    const database = ensureProductionDatabase({ project, orgId: i.orgId, now: now() });
    // Built without one, the app would fall back to a database of its compose file, whose
    // data does not last, and nothing could put the real address into that plan later.
    const without = !database.ok && database.reason !== 'production_database_not_set_up';
    if (without && !Object.hasOwn(secretsOf(i.projectId).env, DATABASE_URL)) {
      const detail = `Waiting for a database. ${database.message}`;
      if (i.detail !== detail) change(i, { detail });
      return;
    }
    try {
      const { sha, composeFile, target, worktree, skippedSteps } = await prepareBuild(project, i);
      if (!stillWanted(i.id)) return;
      const image = resolveRunsOnImage(ENVIRONMENT_RUNS_ON) ?? '';
      const runId = `production-${i.id}`;
      const wire: RunnerJobWireSpec = {
        orgId: i.orgId,
        projectId: i.projectId,
        runId,
        jobId: 'production-build',
        matrixKey: '',
        image,
        runsOn: ENVIRONMENT_RUNS_ON,
        composeProjectName: 'production',
        env: {},
        resourceProfile: 'unconstrained',
        minimalEnv: true,
        worktreeRef: worktree,
        kind: 'production_build',
        // The link is made when a runner takes the job, so that it has not expired.
        productionBuild: { instanceId: i.id, composeFile, target, uploadUrl: '' },
        headSha: sha,
      };
      const buildJobId = enqueueRunnerJob({
        orgId: i.orgId,
        projectId: i.projectId,
        runId,
        jobId: wire.jobId,
        matrixKey: '',
        image,
        runnerClass: resolveEnvironmentRunnerClass(),
        kind: 'production_build',
        specJson: JSON.stringify(wire),
        now: now(),
      });
      saveSkippedSteps(i.id, skippedSteps ?? []);
      change(i, { commitSha: sha, buildJobId, buildAttempts, detail: null });
      scale();
    } catch (err) {
      if (!stillWanted(i.id)) return;
      if (err instanceof CannotBuildError) return failBuild(i, err.message);
      const why = masked(i, message(err));
      log(`${i.projectId} ${i.id}: could not prepare the build: ${why}`);
      change(i, { buildAttempts, detail: why.slice(0, 2000) });
    }
  }

  /** It never ran, so there is nothing to take off a host. */
  function failBuild(i: ProductionInstance, detail: string): void {
    unhealthy(i, 'build_failed', detail, {
      endedAt: now(),
      ...(i.buildJobId ? { logs: maskedLogs(i, jobLogs(i.buildJobId)) } : {}),
    });
    releaseProductionSlot({ projectId: i.projectId, orgId: i.orgId, slot: i.slot }, now());
  }

  // Running

  /** What has to happen before this version may start on a machine, or null. */
  function startWaitsFor(i: ProductionInstance, hostInstanceId: string): string | null {
    const plan = loadPlan(i.id);
    if (waitsForDatabase(i.orgId, i.projectId, plan)) {
      return 'Waiting for the database of the app.';
    }
    const about = { orgId: i.orgId, projectId: i.projectId, commitSha: i.commitSha ?? '' };
    const name = migrationToRun({ ...about, plan });
    if (name === null) return null;
    releaseStoppedMigrations();
    // Held from here on, so a version queued for another host meanwhile has to wait.
    return reserveMigration({
      ...{ instanceId: i.id, name, commitSha: about.commitSha, hostInstanceId, startedAt: now() },
    })
      ? null
      : 'Waiting for the migration of another version.';
  }

  const migrationJobIsLive = (instanceId: string): boolean => {
    const jobId = getInstance(instanceId)?.startJobId;
    return !!jobId && isLive(getRunnerJobStatus(jobId));
  };

  /**
   * Give back the right to migrate where nothing can be migrating. A start that is lost
   * or cancelled here says nothing about its machine, which may be cut off from the Hub
   * and not from the database. So once a machine took it, it ends with that machine's
   * word (`recordResult`, `recordReport`) or with the machine.
   */
  function releaseStoppedMigrations(): void {
    const machines = new Set(listProductionHosts().map((h) => h.instanceId));
    for (const m of listOpenMigrations()) {
      if (m.hostInstanceId === null) {
        if (!migrationJobIsLive(m.instanceId)) releaseMigration(m.instanceId, now());
        continue;
      }
      const since = noteMigrationHost(m.instanceId, !machines.has(m.hostInstanceId), now());
      if (since !== null && now() - since >= MACHINE_END_MS) releaseMigration(m.instanceId, now());
    }
  }

  function start(i: ProductionInstance, host: { instanceId: string; runnerClass: string }): void {
    const { runnerClass } = host;
    // Before a migration is held for this start, which then has to go ahead.
    if (nextAppPort() === null) {
      return unhealthy(
        i,
        'production_ports_used_up',
        'Every port for production apps on this Hub is taken. The app starts once another one was stopped.',
        { startJobId: null },
      );
    }
    const detail = startWaitsFor(i, host.instanceId);
    if (detail) {
      if (i.state !== 'starting' || i.detail !== detail) change(i, { state: 'starting', detail });
      return;
    }
    const wire: RunnerJobWireSpec = {
      orgId: i.orgId,
      projectId: i.projectId,
      runId: `production-${i.id}`,
      jobId: 'production-app',
      matrixKey: '',
      image: '',
      composeProjectName: '',
      env: {},
      kind: 'production_app',
    };
    const startJobId = enqueueRunnerJob({
      orgId: i.orgId,
      projectId: i.projectId,
      runId: wire.runId,
      jobId: wire.jobId,
      matrixKey: '',
      image: '',
      runnerClass,
      kind: 'production_app',
      specJson: JSON.stringify(wire),
      now: now(),
    });
    change(i, {
      state: 'starting',
      reason: null,
      detail: null,
      startJobId,
      startAttempts: i.startAttempts + 1,
      reportedStatus: null,
      reportedDetail: null,
      reportedAt: null,
      address: null,
      port: null,
      edgeHost: null,
      edgePort: takeAppPort(),
      checkStatus: null,
      checkError: null,
      silent: 0,
      liveSince: null,
    });
  }

  function follow(i: ProductionInstance, project: Project): void {
    const key = { projectId: i.projectId, orgId: i.orgId, slot: i.slot };
    let host = getProductionSlot(key)?.host ?? null;
    if (!host) {
      const place = reserveProductionSlot({
        project,
        orgId: i.orgId,
        slot: i.slot,
        size: i.size,
        now: now(),
      });
      if (!place.ok) {
        if (i.startJobId) cancelRunnerJob({ jobId: i.startJobId, now: now() });
        const text = POOL_REASONS_THAT_PASS.has(place.reason)
          ? `${place.message} The app starts again once there is room.`
          : place.message;
        return unhealthy(i, place.reason, text, { hostInstanceId: null, startJobId: null });
      }
      host = place.host;
    }
    if (host.instanceId !== i.hostInstanceId) {
      // Never started, or its machine is gone and the pool gave it another one.
      if (i.hostInstanceId) log(`${i.projectId} ${i.id}: moving off ${i.hostInstanceId}`);
      if (i.startJobId) cancelRunnerJob({ jobId: i.startJobId, now: now() });
      const moved = {
        state: 'starting',
        reason: null,
        hostInstanceId: host.instanceId,
        startJobId: null,
        startAttempts: 0,
        reportedStatus: null,
        reportedAt: null,
        address: null,
        port: null,
        edgeHost: null,
        liveSince: null,
      } as const;
      change(i, moved);
      i = { ...i, ...moved };
    }
    if (!host.instanceId || !host.runnerClass || host.state === 'starting') {
      const detail = 'Waiting for a production host to start.';
      if (i.state !== 'starting' || i.detail !== detail) change(i, { state: 'starting', detail });
      return;
    }

    const job = i.startJobId ? getRunnerJobStatus(i.startJobId) : null;
    if (!i.startJobId) {
      if (host.state === 'unreachable') return unreachable(i, host.instanceId);
      return start(i, { instanceId: host.instanceId, runnerClass: host.runnerClass });
    }
    if (job && LIVE_JOB_STATES.includes(job.state)) {
      if (host.state === 'unreachable') unreachable(i, host.instanceId);
      return;
    }
    if (job?.state === 'failed') {
      const logs = ['start_failed', 'migration_failed'].includes(i.reason ?? '')
        ? {}
        : { logs: maskedLogs(i, jobLogs(job.id)) };
      const reason =
        productionMigrationOf(i.id)?.ok === false ? 'migration_failed' : 'start_failed';
      return unhealthy(i, reason, job.detail ?? 'The app did not start.', logs);
    }
    const reported = i.reportedAt !== null ? i.reportedStatus : null;
    // Gone from its host, or the agent went away before it had started everything.
    if (reported === 'missing' || (reported === null && job?.state !== 'succeeded')) {
      if (reported === null && endedAgo(i.startJobId) < REPORT_LAG_MS) return;
      if (i.startAttempts < MAX_ATTEMPTS)
        return start(i, { instanceId: host.instanceId, runnerClass: host.runnerClass });
      return unhealthy(
        i,
        'start_failed',
        `The app is not on its host after ${MAX_ATTEMPTS} starts.${job?.detail ? ` ${job.detail}` : ''}`,
      );
    }
    const silentSince = i.reportedAt ?? now() - endedAgo(i.startJobId);
    if (now() - silentSince >= HOST_SILENCE_MS) return unreachable(i, host.instanceId);
    applyReport(i);
  }

  const endedAgo = (jobId: string): number => now() - (runnerJobEndedAt(jobId) ?? 0);

  const unreachable = (i: ProductionInstance, hostInstanceId: string): void =>
    unhealthy(
      i,
      'production_host_unreachable',
      `Host ${hostInstanceId} is not in contact with the Hub, so nobody knows whether the app runs.`,
    );

  function applyReport(i: ProductionInstance): void {
    switch (i.reportedStatus) {
      case 'running': {
        const recovered =
          i.noticeKey !== null && i.liveSince !== null && now() - i.liveSince >= RECOVERED_AFTER_MS;
        if (i.state === 'live' && !recovered) return;
        if (i.state !== 'live') {
          log(`${i.projectId} ${i.id}: live on ${i.hostInstanceId}`);
          if (getCurrentInstanceId(i.orgId, i.projectId) === i.id) {
            noteDatabaseInUse(i.orgId, i.projectId, i.id, { now: now(), fromItsStart: true });
          }
        }
        return change(i, {
          state: 'live',
          reason: null,
          detail: null,
          liveSince: i.liveSince ?? now(),
          startAttempts: 0,
          ...(recovered ? { noticeKey: null, noticeSentAt: null } : {}),
        });
      }
      case 'starting':
        if (i.state !== 'starting' || i.detail !== i.reportedDetail) {
          change(i, {
            state: 'starting',
            reason: null,
            detail: i.reportedDetail,
            liveSince: null,
          });
        }
        return;
      case 'incomplete':
        if (i.state !== 'starting') {
          change(i, {
            state: 'starting',
            reason: null,
            detail: 'A container of the app is gone from its host. It is started again.',
            liveSince: null,
          });
        }
        return;
      case 'crashed':
        return unhealthy(i, 'keeps_crashing', i.reportedDetail ?? 'A container kept ending.');
      case 'unhealthy':
        return unhealthy(i, 'not_answering', i.reportedDetail ?? 'The app does not answer.');
    }
  }

  /** Whether a report that does not show the whole app means that some of it is gone. */
  function startIsOver(jobId: string): boolean {
    const state = getRunnerJobStatus(jobId)?.state;
    if (state && (LIVE_JOB_STATES.includes(state) || state === 'failed')) return false;
    return endedAgo(jobId) >= REPORT_LAG_MS;
  }

  // Taking down

  function end(i: ProductionInstance): void {
    change(i, { endedAt: now(), address: null, port: null, edgeHost: null });
    forgetOutputCursors(i.id);
    releaseProductionSlot({ projectId: i.projectId, orgId: i.orgId, slot: i.slot }, now());
    log(`${i.projectId} ${i.id}: gone`);
  }

  /** Whether an agent may still be creating something for this job. */
  function mayStillStart(job: RunnerJobStatus | null): boolean {
    if (!job?.claimedBy || job.state === 'failed' || job.state === 'succeeded') return false;
    return LIVE_JOB_STATES.includes(job.state) || endedAgo(job.id) < CANCEL_LAG_MS;
  }

  function takeDown(i: ProductionInstance): void {
    for (const jobId of [i.buildJobId, i.startJobId]) {
      if (jobId) cancelRunnerJob({ jobId, detail: 'the app was stopped', now: now() });
    }
    const slot = getProductionSlot({ projectId: i.projectId, orgId: i.orgId, slot: i.slot });
    const job = i.startJobId ? getRunnerJobStatus(i.startJobId) : null;
    // Nothing was ever started, or it was on a machine that no longer exists.
    if (!i.hostInstanceId || !i.startJobId || slot?.host?.instanceId !== i.hostInstanceId) {
      return end(i);
    }
    // A start no agent took. Earlier ones on this host may have left something.
    if (job && !job.claimedBy && i.startAttempts <= 1 && i.reportedAt === null) return end(i);
    // Otherwise its host says so (`recordReport`).
  }

  // One round

  const working = new Set<string>();

  async function step(id: string): Promise<void> {
    if (working.has(id)) return;
    working.add(id);
    try {
      const i = getInstance(id);
      if (!i || i.endedAt !== null) return;
      if (i.stopRequestedAt !== null) return takeDown(i);
      await inOrgOf(i, async () => {
        if (i.state === 'building') return build(i);
        const project = deps.findProject(i.projectId);
        if (project) follow(i, project);
      });
    } catch (err) {
      log(`${id}: ${message(err)}`);
    } finally {
      working.delete(id);
    }
  }

  async function sendNotices(): Promise<void> {
    for (const i of listUnsentNotices()) {
      // Visitors are not on it, so the app is not down. Its deploy reports what went wrong.
      if (getCurrentInstanceId(i.orgId, i.projectId) !== i.id) {
        patchInstance(i.id, { noticeSentAt: now() }, now());
        continue;
      }
      await inOrgOf(i, async () => {
        const project = deps.findProject(i.projectId);
        if (!project) return;
        const owner = project.autonomy?.ownerUserId;
        const notifyUserIds = owner ? [owner] : deps.projectViewers(i.projectId);
        const { settled } = await deps.notify({
          type: PRODUCTION_APP_UNHEALTHY_EVENT,
          projectId: i.projectId,
          sourceKey: i.noticeKey,
          title: `${project.name || i.projectId}: the production app is down`,
          message: i.detail ?? '',
          notifyUserIds,
        });
        if (notifyUserIds.every((id) => settled.includes(id))) {
          patchInstance(i.id, { noticeSentAt: now() }, now());
        }
      });
    }
  }

  /** Drop the images nobody can start again. */
  async function removeOldArchives(): Promise<void> {
    const inUse = new Set(listOpenInstances().map((i) => i.imageId));
    const kept = new Map<string, number>();
    for (const i of listStoredArchives()) {
      const project = JSON.stringify([i.orgId, i.projectId]);
      // Without a plan nothing can be started from it.
      const useless = i.purge || !i.hasPlan;
      const count = useless ? KEPT_ARCHIVES : (kept.get(project) ?? 0);
      if (inUse.has(i.id) || count < KEPT_ARCHIVES) {
        if (!useless) kept.set(project, count + 1);
        continue;
      }
      const store = images();
      if (!store) return;
      await store.remove(productionImageKey(i.orgId, i.projectId, i.id));
      patchInstance(i.id, { archive: 'removed' }, now());
    }
  }

  /** The apps of an organization that was deleted have nobody to stop them. */
  function stopOrphans(): void {
    const known = new Set(orgs().map((o) => o.orgId));
    for (const i of listOpenInstances()) {
      if (!known.has(i.orgId) && !i.purge) removeProductionEnvironment(i.projectId, i.orgId, now());
    }
  }

  let maskedEarlier = false;

  async function round(): Promise<void> {
    if (!maskedEarlier) {
      maskedEarlier = true;
      maskEarlierInstances(redaction, log);
    }
    for (const jobId of [...outputs.keys()]) {
      if (!isLive(getRunnerJobStatus(jobId))) endOutput(jobId);
    }
    stopOrphans();
    releaseStoppedMigrations();
    await Promise.all(listOpenInstances().map((i) => step(i.id)));
    for (const i of listCurrentInstances()) noteAppState(i, now());
    await sendNotices();
    await removeOldArchives();
  }

  let running: Promise<void> | null = null;
  let again = false;

  /** Never throws. A call during a round runs one more after it. */
  function tick(): Promise<void> {
    if (secondaryHubReason()) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await round().catch((err: unknown) => log(`supervision failed: ${message(err)}`));
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    tick,

    /**
     * What a runner gets for a queued production job: the row holds neither the app's
     * variables nor a link. Null when the job is no longer wanted.
     */
    async fillJob(job: ClaimedRunnerJob): Promise<RunnerJobWireSpec | null> {
      const i = getInstanceByJob(job.id);
      const store = images();
      if (!i || i.stopRequestedAt !== null || i.endedAt !== null) return null;
      if (!store) throw new Error('This Hub has no bucket for the images of production apps.');
      const spec = JSON.parse(job.specJson) as RunnerJobWireSpec;
      const imageKey = productionImageKey(i.orgId, i.projectId, i.imageId);
      if (job.kind === 'production_app') {
        const plan = startPlan({
          ...{ orgId: i.orgId, projectId: i.projectId, instanceId: i.id },
          ...{ commitSha: i.commitSha ?? '', hostInstanceId: i.hostInstanceId! },
          ...{ plan: loadPlan(i.id), now: now() },
        });
        const filled = withProductionPlans(
          i,
          i.id,
          withStripeKeys(i, withMailCredentials(i, plan)),
          now(),
        );
        noteAppKeyGiven(i, i.id, plan, now());
        noteSecretsGiven(i.id, hostedSecretsOf(i));
        const archiveUrl = await store.downloadUrl(imageKey);
        const productionStart = {
          ...{ instanceId: i.id, plan: filled, archiveUrl },
          ...(i.edgePort ? { edgePort: i.edgePort } : {}),
          ...(i.checkUrl ? { checkUrl: i.checkUrl } : {}),
        };
        return { ...spec, productionStart };
      }
      const env = inOrgOf(i, () => {
        const secrets = secretsOf(i.projectId);
        noteSecretsGiven(i.id, secrets.redactValues);
        return buildVariables(i, secrets.env);
      });
      if (!env) throw new Error("The organization's database cannot be opened.");
      const getUrl = (await bundles()?.presignGet?.(spec.worktreeRef!.key)) ?? undefined;
      return {
        ...spec,
        env,
        worktreeRef: { ...spec.worktreeRef!, ...(getUrl ? { getUrl } : {}) },
        productionBuild: { ...spec.productionBuild!, uploadUrl: await store.uploadUrl(imageKey) },
      };
    },

    /** What a job prints. Stored line by line, without the secrets its app was given. */
    recordOutput(jobId: string, frames: readonly OutputFrame[]): void {
      if (!isLive(getRunnerJobStatus(jobId))) return;
      const output = outputs.get(jobId) ?? new JobOutput();
      outputs.set(jobId, output);
      storeOutput(jobId, output.add(frames));
    },

    /** How a job ended, as its runner says. */
    recordResult(jobId: string, result: ProductionJobResult): void {
      endOutput(jobId);
      const i = getInstanceByJob(jobId);
      const mask = (text: string): string => (i ? masked(i, text) : text).slice(0, 2000);
      const finish = (state: 'succeeded' | 'failed' | 'lost', detail: string | null = null) =>
        reportRunnerJob({ jobId, state, detail: detail && mask(detail), now: now() });
      if (i && result.status === 'started') endMigration(i.id, true, null, now());
      if (i && result.status === 'failed') {
        const done = result.migration === 'done';
        if (done) endMigration(i.id, true, null, now());
        // With containers left it may go on. A later report says when they are gone.
        else if (!result.uncleared) {
          if (result.migration) endMigration(i.id, false, mask(result.detail), now());
          else releaseMigration(i.id, now());
        } else if (result.migration) noteMigrationFailure(i.id, mask(result.detail));
      }
      if (result.status === 'failed') finish(result.appFault ? 'failed' : 'lost', result.detail);
      else if (!i || result.status === 'started') finish('succeeded');
      else if (!stillWanted(i.id) || !isLive(getRunnerJobStatus(jobId))) {
        // Stopped, or its project deleted, while the answer was on its way. The plan
        // holds the app's variables, so it is not kept. The images are there to remove.
        finish('lost', 'the app is no longer wanted');
        if (i.archive === 'none' || i.archive === 'removed') {
          patchInstance(i.id, { archive: 'stored' }, now());
        }
      } else {
        try {
          const plan = assertProductionPlan(result.plan);
          const tags = plan.services.map((_, n) => productionImageTag(i.id, n));
          if (plan.size !== i.size || plan.services.some((s) => !tags.includes(s.image))) {
            throw new ProductionPlanError('The build answered with a plan of another app.');
          }
          savePlan(i.id, plan, now());
          patchInstance(i.id, { archive: 'stored' }, now());
          finish('succeeded');
        } catch (err) {
          finish('failed', message(err));
        }
      }
      void tick();
    },

    /**
     * Take note of what runs on a machine. Returns the apps that should not be there:
     * stopped ones, and those that were moved while the machine was away.
     */
    recordReport(
      hostInstanceId: string,
      report: { apps: ProductionAppReport[]; partial: string[] },
    ): string[] {
      const remove: string[] = [];
      const at = now();
      const wanted = (id: string): ProductionInstance | null => {
        const i = getInstance(id);
        if (i && i.endedAt === null && !i.stopRequestedAt && i.hostInstanceId === hostInstanceId) {
          return i;
        }
        // Without a record nobody could start it again, so it is left for a person.
        if (i) remove.push(id);
        else if (!reportedUnknown.has(id)) {
          reportedUnknown.add(id);
          log(`host ${hostInstanceId} runs app ${id}, which this Hub has no record of`);
        }
        return null;
      };
      for (const id of report.partial) {
        const i = wanted(id);
        // A start that failed keeps nothing, so this is what its host could not remove.
        if (i?.startJobId && getRunnerJobStatus(i.startJobId)?.state === 'failed') {
          remove.push(id);
          continue;
        }
        // While it is being started it is not complete yet.
        if (!i?.startJobId || !startIsOver(i.startJobId)) continue;
        if (i.reportedStatus === 'missing') continue;
        if (i.reportedStatus !== 'incomplete') {
          change(i, { reportedStatus: 'incomplete', reportedAt: at });
        } else if (at - (i.reportedAt ?? 0) >= INCOMPLETE_GRACE_MS) {
          change(i, { reportedStatus: 'missing', reportedAt: at });
        }
      }
      for (const app of report.apps) {
        const i = wanted(app.instanceId);
        if (!i || !APP_STATUSES.includes(app.status)) continue;
        if (app.restarted) noteRestarts(i, app.restarted, at);
        change(i, {
          reportedStatus: app.status,
          reportedDetail: app.detail && masked(i, app.detail).slice(0, 2000),
          reportedAt: at,
          address: app.address?.host ?? null,
          port: app.address?.port ?? null,
          // Any other port would be one it was not given.
          edgeHost: app.edge && app.edge.port === i.edgePort ? app.edge.host : null,
          restarts: app.restarts,
          ...(app.restarted && {
            restartedSince: app.restarted.since,
            restartedTotal: app.restarted.total,
          }),
          silent: app.silent ? 1 : 0,
          checkStatus: app.check?.status ?? null,
          checkError: app.check?.error ? masked(i, app.check.error).slice(0, 500) : null,
          ...(app.logs ? { logs: maskedLogs(i, app.logs) } : {}),
        });
      }
      const seen = new Set([...report.partial, ...report.apps.map((a) => a.instanceId)]);
      for (const i of listOpenInstancesOn(hostInstanceId)) {
        if (seen.has(i.id) || !i.startJobId) continue;
        if (i.stopRequestedAt !== null) {
          if (!mayStillStart(getRunnerJobStatus(i.startJobId))) end(i);
        } else if (startIsOver(i.startJobId)) {
          change(i, { reportedStatus: 'missing', reportedAt: at });
        }
      }
      for (const m of listOpenMigrations()) {
        if (m.hostInstanceId !== hostInstanceId || migrationJobIsLive(m.instanceId)) continue;
        // One that was on its way when the start was taken does not show it yet.
        if (at - m.startedAt < REPORT_LAG_MS) continue;
        // A machine that says so is there, whatever AWS lists.
        if (report.partial.includes(m.instanceId)) noteMigrationHost(m.instanceId, false, at);
        else releaseMigration(m.instanceId, now());
      }
      void tick();
      return remove;
    },

    /**
     * New output of an app, for the project's Logs page. Answers with the time of the
     * last line the Hub has. Lines of an app nobody asks about any more are dropped.
     */
    recordAppOutput(hostInstanceId: string, batch: ProductionOutputBatch): string | null {
      const i = getInstance(batch.instanceId);
      const unwanted = batch.lines.at(-1)?.at ?? null;
      if (!i || i.endedAt !== null || i.purge || i.hostInstanceId !== hostInstanceId) {
        return unwanted;
      }
      const project = inOrgOf(i, () => deps.findProject(i.projectId));
      // Its organization cannot be opened now: the host keeps the lines and asks again.
      if (!project) return outputCursor(i.id, batch.service) ?? null;
      // Throws while the secrets cannot be read.
      const mask = batch.lines.length ? productionRedactor(i, redaction) : (line: string) => line;
      return storeAppOutput({ project, instance: i, batch, mask, now: now() });
    },

    recordUsage(hostInstanceId: string, apps: readonly ProductionAppUsage[]): void {
      for (const usage of apps) {
        const i = getInstance(usage.instanceId);
        if (i && i.endedAt === null && !i.purge && i.hostInstanceId === hostInstanceId) {
          noteUsage(i, usage, now());
        }
      }
    },
  };
}

export type ProductionSupervisor = ReturnType<typeof createProductionSupervisor>;
