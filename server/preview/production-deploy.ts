/**
 * Puts a new version of a production app live without a break, and back when it fails
 * (`docs/deployment/production-deploy.md`).
 *
 * A deploy is a normal deployment of the environment `production`, so approvals, the
 * always-ask list, the lock and the Deployments page work as for any other. What is
 * different is carried out here, one step at a time:
 *
 *   1. The version is built and started beside the one that runs, its migration first.
 *   2. Once its host finds it healthy, the edge sends visitors to it.
 *   3. The one before keeps running for the watch window. `deploy-health-watch.ts` asks
 *      how the new one is. Verified: the old one is stopped. Unhealthy: the watch starts
 *      an `auto_rollback`, whose only step is to move the traffic back.
 *
 * Every step reads from the database where it is and can be repeated, so a restart goes
 * on there. The one instance visitors are meant to get is `current_instance_id`, and
 * nothing here stops that one. A version the edge may still send visitors to is stopped
 * only after the edge confirmed that it does not (`stopProductionInstance`).
 *
 * Everything that moves an app's visitors is a step here, and `look` takes the steps of
 * one project one after another. So a deploy and its own switch back never wait for the
 * edge at the same time. Should another switch come in between, the later one stands.
 *
 * Hosts report, people stop things and commits arrive while a step waits for git, the
 * edge or the network. So nothing read before an `await` is acted on after it: what a
 * decision depends on is read again in the same turn that acts on it.
 *
 * Starting a deploy asks the gate for automatic work. Finishing one, watching it and
 * switching back do not: they protect the live app, also while the project is paused.
 */
import { execGit } from '../git-exec.js';
import { getActiveOrgId } from '../orgs.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import { automaticWorkOwner, automaticWorkRefusal } from '../project-autonomy.js';
import { secondaryHubReason } from '../second-hub.js';
import type { BroadcastFn, DeploymentRow, Project } from '../types.js';
import type { DeployHealthConfig } from '../deploy/deploy-health.js';
import { secondsText } from '../../shared/utils/deployHealth.js';
import { checksDeployHealth, getHealthCheck } from '../deploy/deploy-health-store.js';
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import { parseDeployConfig, type DeployConfig } from '../deploy/deploy-config.js';
import { loadStoredDeployConfig } from '../deploy/deploy-settings-lazy.js';
import { projectWorkspace, readDeployYamlAtCommit } from '../deploy/deployment-checkout.js';
import {
  cancelDeployment,
  completeDeployment,
  deploymentEnvironmentConfig,
  emitDeploymentUpdate,
  failDeployment,
  triggerDeployment,
  type DeployOrchestratorDeps,
} from '../deploy/deploy-orchestrator.js';
import {
  createDeployment,
  getDeployment,
  getDeploymentEnvironment,
  listDeploymentSteps,
  releaseEnvironmentLock,
  updateDeploymentStatus,
  updateDeploymentStepStatus,
  type DeploymentStepStatus,
} from '../deploy/deployment-store.js';
import { collectReleaseRangeLinks, type ReleaseRangeLinks } from '../deploy/release-range.js';
import { productionMigrationOf } from './production-database.js';
import { publicUrlOf } from './production-domains.js';
import {
  edgeReportedSince,
  moveProductionTraffic,
  type MoveTrafficResult,
} from './production-edge.js';
import { edgeMaySendTo } from './production-edge-routes.js';
import { edgeSetup } from './production-edge-settings.js';
import {
  PRODUCTION_ENVIRONMENT,
  listProductionInstances,
  startProductionInstance,
  stopProductionInstance,
  takeDownProductionInstance,
} from './production-environment.js';
import {
  getCurrentInstanceId,
  getInstance,
  loadPlan,
  type ProductionInstance,
} from './production-environment-store.js';
import {
  FAILING_SECONDS,
  HOST_CHECK,
  RELEASE_STEPS,
  WATCH_WINDOW_SECONDS,
  isLiveCommit,
  reportIsFresh,
  verifiedDeploymentOf,
} from './production-release.js';
import {
  countQueueFailure,
  getQueuedDeploy,
  getRelease,
  insertRelease,
  listOpenReleases,
  listQueuedDeploys,
  patchRelease,
  unqueueDeploy,
  type ProductionRelease,
  type QueuedDeploy,
} from './production-release-store.js';
import {
  MIGRATION_NOT_UNDONE,
  type ProductionMigrationState,
} from '../../shared/utils/productionDeploy.js';
import { randomUUID } from 'crypto';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const PRODUCTION_DEPLOY_MS = 5 * SECOND;
/** Requests that are open when visitors leave a version may take this long to finish. */
export const DRAIN_MS = 30 * SECOND;
/** Builds, a migration of up to an hour, and a new machine for the pool. */
export const DEPLOY_LIMIT_MS = 3 * 60 * MINUTE;
/** For the version before the last one to leave its host, and make room. */
const PLACE_LIMIT_MS = 15 * MINUTE;
export const SWITCH_BACK_LIMIT_MS = 5 * MINUTE;
/** A silent host may only have a Hub behind it that was restarted. */
const UNREACHABLE_GRACE_MS = MINUTE;
/**
 * The next deploy waits this much longer than the window of a switch back: for the last
 * look, and for a failure at the end of the window to show and pause the project.
 */
export const SWITCH_BACK_SETTLE_MS = MINUTE;
const MAX_QUEUE_FAILURES = 3;
const STEP_OUTPUT_CHARS = 4000;

/**
 * A version that stops answering is switched back within this time: 10 s until its host
 * reports it, 10 s until the next look, 30 s of failing, and up to 30 s for the edge to
 * confirm. The rest is for polls that take long.
 */
export const SWITCH_BACK_WITHIN_MS = 2 * MINUTE;

export interface ProductionDeploysDeps {
  /** In the organization `getActiveOrgId` names. */
  findProject: (id: string) => Project | null | undefined;
  orchestrator: DeployOrchestratorDeps;
  moveTraffic?: (instanceId: string) => Promise<MoveTrafficResult>;
  /** The deploy config a commit has. */
  configAt?: (project: Project, sha: string) => Promise<DeployConfig>;
  countCommits?: (project: Project, from: string, to: string) => Promise<number | null>;
  orgs?: () => OrgDatabase[];
  now?: () => number;
  log?: (message: string) => void;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const short = (sha: string): string => sha.slice(0, 12);

async function configFromRepo(project: Project, sha: string): Promise<DeployConfig> {
  const stored = await loadStoredDeployConfig(project.id);
  if (stored) return stored;
  const at = await readDeployYamlAtCommit({ project, sha });
  if (at.kind === 'present') return parseDeployConfig(at.raw);
  throw new DeployConfigError('not_found', `Commit ${short(sha)} has no .agent-hub/deploy.yaml.`);
}

async function countFromRepo(project: Project, from: string, to: string): Promise<number | null> {
  const cwd = projectWorkspace(project);
  if (!cwd) return null;
  const { stdout } = await execGit(['rev-list', '--count', `${from}..${to}`], {
    cwd,
    timeout: MINUTE,
  });
  return Number.parseInt(stdout, 10);
}

/** On its host, and wanted there. */
const runs = (i: ProductionInstance | null): i is ProductionInstance =>
  i !== null && i.endedAt === null && i.stopRequestedAt === null && !i.purge;

function migrationOf(instanceId: string): ProductionMigrationState {
  const migration = productionMigrationOf(instanceId);
  if (!migration) return 'none';
  if (migration.ok === null) return 'unknown';
  return migration.ok ? 'done' : 'failed';
}

export function createProductionDeploys(deps: ProductionDeploysDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[production-deploy] ${m}`));
  const orchestrator: DeployOrchestratorDeps = { ...deps.orchestrator, now };
  const move = deps.moveTraffic ?? moveProductionTraffic;
  const configAt = deps.configAt ?? configFromRepo;
  const countCommits = deps.countCommits ?? countFromRepo;

  const currentId = (projectId: string) => getCurrentInstanceId(getActiveOrgId(), projectId);

  /** Send visitors to a version. A Hub without an edge gives no app a public address. */
  async function sendVisitorsTo(instanceId: string): Promise<MoveTrafficResult> {
    const moved = await move(instanceId);
    return !moved.ok && moved.reason === 'edge_not_set_up' && edgeSetup().state === 'off'
      ? { ok: true }
      : moved;
  }

  /**
   * Whether visitors may get this version, by what its host said last. Ask with an
   * instance read just now, and act on the answer without waiting in between.
   */
  function mayGetVisitors(d: DeploymentRow, i: ProductionInstance | null): boolean {
    const health = deploymentEnvironmentConfig(d)?.health;
    return isUp(i) && (!health || i.checkStatus === health.status);
  }
  const isUp = (i: ProductionInstance | null): i is ProductionInstance =>
    runs(i) && i.state === 'live' && !i.silent && reportIsFresh(i, now());

  /**
   * Stop a version visitors are not meant to get. False while the edge may still send
   * them there: ask again at the next look.
   */
  function stopSpare(projectId: string, instanceId: string | null): boolean {
    const i = instanceId ? getInstance(instanceId) : null;
    if (!runs(i) || currentId(projectId) === i.id) return true;
    return stopProductionInstance(i.id, now());
  }

  const upSince = now();
  /** How long a deploy has been worked on. Nothing did while the Hub was down. */
  const underWayMs = (r: ProductionRelease) => now() - Math.max(r.beganAt!, upSince);

  const finish = (r: ProductionRelease) => patchRelease(r.deploymentId, { finished: true });

  /** Changed steps only, so that open pages hear of each change once. */
  function setSteps(d: DeploymentRow, wanted: Partial<Record<string, DeploymentStepStatus>>): void {
    let changed = false;
    for (const step of listDeploymentSteps(d.id)) {
      const status = wanted[step.name];
      if (!status || status === step.status) continue;
      updateDeploymentStepStatus(step.id, status);
      changed = true;
    }
    if (changed) emitDeploymentUpdate(orchestrator, d.project_id, d.id);
  }

  async function fail(
    r: ProductionRelease,
    d: DeploymentRow,
    error: string,
    output?: string | null,
  ): Promise<void> {
    log(`${r.projectId} ${d.id}: ${error}`);
    if (r.kind === 'deploy' && r.instanceId) {
      patchRelease(d.id, { migration: migrationOf(r.instanceId) });
    }
    failDeployment(d, orchestrator, error, output ? `${error}\n\n${output.trim()}` : error);
    await settle(getRelease(d.id)!);
  }

  // A new version

  async function place(r: ProductionRelease, d: DeploymentRow, project: Project): Promise<void> {
    const current = currentId(r.projectId);
    const spare = listProductionInstances(r.projectId).filter((i) => i.id !== current);
    if (spare.length) {
      // Left by the deploy before. Its place is free once its host says that it is gone.
      for (const i of spare) stopProductionInstance(i.id, now());
      if (underWayMs(r) < PLACE_LIMIT_MS) return;
      const mayHaveVisitors = spare.some((i) => edgeMaySendTo(getInstance(i.id)!));
      return fail(
        r,
        d,
        mayHaveVisitors
          ? 'The production edge has not confirmed that no visitors go to an earlier version. So that one was not stopped, and there is no place for this one.'
          : 'An earlier version did not leave its host, so there is no place for this one.',
      );
    }
    if (r.fromRef && r.commits === null) {
      const commits = await countCommits(project, r.fromRef, d.ref).catch(() => null);
      if (commits !== null) patchRelease(d.id, { commits });
      if (getDeployment(d.id)?.status !== 'running') return;
      project = deps.findProject(r.projectId) ?? project;
    }
    const id = randomUUID();
    // First, so that a restart in between finds the version instead of starting another.
    patchRelease(d.id, { instanceId: id });
    startPlaced({ ...r, instanceId: id }, d, project);
  }

  function startPlaced(
    r: ProductionRelease,
    d: DeploymentRow,
    project: Project,
  ): Promise<void> | void {
    const current = currentId(r.projectId);
    const size = current ? getInstance(current)?.size : undefined;
    const result = startProductionInstance({
      project,
      by: { kind: 'deploy', userId: d.triggered_by },
      commit: d.ref,
      id: r.instanceId!,
      // As large as the app is. A person chooses that when they start it.
      ...(size && { size }),
      checkUrl: deploymentEnvironmentConfig(d)?.health?.url ?? null,
      beside: true,
      now: now(),
    });
    if (result.ok) return setSteps(d, { [RELEASE_STEPS.build]: 'running' });
    // Places of a deleted project with this id, until their hosts say that they are free.
    const full = result.reason === 'production_has_two_instances';
    if (full && underWayMs(r) < PLACE_LIMIT_MS) return;
    const room =
      result.reason === 'production_pool_full'
        ? ' A deploy needs room for a second copy of the app until the new version is verified. The app was not stopped to make room.'
        : '';
    return fail(r, d, `${result.reason}: ${result.message}${room}`);
  }

  function showProgress(d: DeploymentRow, i: ProductionInstance, ready: boolean): void {
    if (i.state === 'building') return setSteps(d, { [RELEASE_STEPS.build]: 'running' });
    const migrating = i.state === 'starting' && productionMigrationOf(i.id)?.ok !== true;
    const migrates = listDeploymentSteps(d.id).some((s) => s.name === RELEASE_STEPS.migrate);
    setSteps(d, {
      [RELEASE_STEPS.build]: 'success',
      [RELEASE_STEPS.migrate]: migrating ? 'running' : 'success',
      [RELEASE_STEPS.health]: ready ? 'success' : migrating && migrates ? 'pending' : 'running',
    });
  }

  /** Why a version that never had a visitor is given up. */
  function whyGivenUp(
    r: ProductionRelease,
    i: ProductionInstance,
    detail = i.detail ?? 'It did not become healthy.',
  ): string {
    const kept = runs(currentId(r.projectId) ? getInstance(currentId(r.projectId)!) : null)
      ? 'Visitors stay on the version they had.'
      : 'No earlier version is running.';
    switch (migrationOf(i.id)) {
      case 'failed':
        return `The migration failed: ${detail} The new version was not started. ${kept} ${MIGRATION_NOT_UNDONE}`;
      case 'unknown':
        return `${detail} ${kept} Its migration had begun, and it is not known whether it finished. ${MIGRATION_NOT_UNDONE}`;
      case 'done':
        return `${detail} ${kept} Its migration had run and is not undone, so that version is now on the new database schema.`;
      default:
        return `${detail} ${kept}`;
    }
  }

  async function deploy(r: ProductionRelease, d: DeploymentRow, project: Project): Promise<void> {
    const i = r.instanceId ? getInstance(r.instanceId) : null;
    if (!r.instanceId) return place(r, d, project);
    if (!i) return startPlaced(r, d, project);
    if (i.stopRequestedAt !== null || i.purge) {
      return fail(r, d, 'The new version was stopped before the deploy was over.');
    }
    if (i.state === 'unhealthy') {
      const silent = i.reason === 'production_host_unreachable';
      if (silent && now() - i.updatedAt < UNREACHABLE_GRACE_MS) return;
      return fail(r, d, whyGivenUp(r, i), i.logs?.slice(-STEP_OUTPUT_CHARS));
    }
    if (underWayMs(r) >= DEPLOY_LIMIT_MS) {
      return fail(
        r,
        d,
        `It was not live after ${DEPLOY_LIMIT_MS / (60 * MINUTE)} hours. ${whyGivenUp(r, i)}`,
      );
    }
    const health = deploymentEnvironmentConfig(d)?.health;
    const ready = mayGetVisitors(d, i);
    showProgress(d, i, ready);
    if (ready) return switchTo(d, project, i.id);
    if (!isUp(i) || !health || i.liveSince === null) return;
    // After a restart in the middle of the switch the edge may send visitors to it already.
    const mayHaveVisitors = currentId(r.projectId) === i.id;
    const before = r.previousInstanceId ? getInstance(r.previousInstanceId) : null;
    const goBack = mayHaveVisitors && runs(before) && before.state === 'live';
    if (goBack) {
      const answer = i.checkStatus ?? 'nothing';
      return fail(
        r,
        d,
        `Asked directly for ${health.url}, it answered ${answer} instead of ${health.status} during the switch. Visitors go back to the version they had.`,
      );
    }
    if (now() - i.liveSince >= health.startTimeoutSeconds * SECOND) {
      const answer = i.checkStatus ?? `not at all (${i.checkError ?? 'no answer reported'})`;
      return fail(
        r,
        d,
        whyGivenUp(
          r,
          i,
          `Asked directly for ${health.url}, it answered ${answer} instead of ${health.status} for ${secondsText(health.startTimeoutSeconds)}.`,
        ),
      );
    }
  }

  async function switchTo(d: DeploymentRow, project: Project, instanceId: string): Promise<void> {
    // Read from git, which can take a minute, so it comes before the last look.
    const ranges = await rangesOf(project, d);
    let r = getRelease(d.id);
    if (!r) return;
    if (getDeployment(d.id)?.status !== 'running') return settle(r);
    // The next round decides what becomes of it.
    if (!mayGetVisitors(d, getInstance(instanceId))) return;
    if (r.switchStartedAt === null) {
      const current = currentId(r.projectId);
      const before = current && current !== instanceId ? getInstance(current) : null;
      const started = {
        previousInstanceId: runs(before) ? before.id : null,
        migration: migrationOf(instanceId),
        switchStartedAt: now(),
      };
      patchRelease(d.id, started);
      r = { ...r, ...started };
    }
    setSteps(d, { [RELEASE_STEPS.traffic]: 'running' });
    const moved = await sendVisitorsTo(instanceId);
    // Cancelled meanwhile.
    if (getDeployment(d.id)?.status !== 'running') return settle(getRelease(d.id) ?? r);
    if (moved.ok) return complete(r, d, instanceId, ranges);
    // Seen as unhealthy at the next look.
    if (moved.reason === 'instance_not_live') return;
    if (moved.reason === 'superseded') {
      // Ended without a switch back, which would undo the later one (`settleGivenUp`).
      return fail(
        r,
        d,
        'Another switch of the app came in between, so this version did not get the visitors. They stay where that switch sent them.',
      );
    }
    const before = r.previousInstanceId ? getInstance(r.previousInstanceId) : null;
    // With nothing to go back to, the edge is asked again.
    if (!runs(before) || before.state !== 'live') return;
    return fail(
      r,
      d,
      `The traffic could not be switched: ${moved.message} Visitors stay on the version they had, or go back to it.`,
    );
  }

  async function rangesOf(
    project: Project,
    d: DeploymentRow,
  ): Promise<{ release: ReleaseRangeLinks | null; health: ReleaseRangeLinks | null }> {
    const collect = orchestrator.collectReleaseRangeLinks ?? collectReleaseRangeLinks;
    const worktreePath = projectWorkspace(project) ?? '';
    const since = (previousRef: string | null) =>
      collect({ worktreePath, previousRef, currentRef: d.ref, projectId: d.project_id }).catch(
        () => null,
      );
    const r = getRelease(d.id)!;
    const verified = verifiedDeploymentOf(r.previousInstanceId ?? currentId(r.projectId));
    return { release: await since(r.fromRef), health: await since(verified?.ref ?? null) };
  }

  /** What the version is watched with once it has the visitors. */
  function healthOf(
    r: ProductionRelease,
    d: DeploymentRow,
    instanceId: string,
  ): DeployHealthConfig {
    const own = deploymentEnvironmentConfig(d)?.health;
    if (own) return { ...own, startTimeoutSeconds: FAILING_SECONDS };
    let url = HOST_CHECK;
    try {
      const address = publicUrlOf(r.projectId);
      if (address) url = `${address}${loadPlan(instanceId).health}`;
    } catch {
      // Only shown: its host does the asking.
    }
    return {
      ...{ url, status: 200, startTimeoutSeconds: FAILING_SECONDS },
      windowSeconds: WATCH_WINDOW_SECONDS,
    };
  }

  async function complete(
    r: ProductionRelease,
    d: DeploymentRow,
    instanceId: string,
    ranges: Awaited<ReturnType<typeof rangesOf>>,
  ): Promise<void> {
    const last = listDeploymentSteps(d.id).at(-1);
    if (last) updateDeploymentStepStatus(last.id, 'success');
    log(`${r.projectId} ${d.id}: visitors are on ${short(d.ref)}`);
    await completeDeployment(
      {
        deploymentId: d.id,
        health: checksDeployHealth(deps.findProject(r.projectId))
          ? healthOf(r, d, instanceId)
          : null,
        healthFrom: r.kind === 'deploy' ? verifiedDeploymentOf(r.previousInstanceId) : null,
        healthRangeLinks: ranges.health,
        releaseRangeLinks: ranges.release,
        deployLog: listDeploymentSteps(d.id)
          .map((s) => `${s.name}: ${s.status}`)
          .join('\n'),
        sessionId: null,
        wasHealthy: true,
        also: () => {
          patchRelease(d.id, { switchedAt: now() });
          releaseEnvironmentLock(d.project_id, d.environment, d.id);
        },
      },
      orchestrator,
    );
  }

  // Back to the version before

  async function switchBack(r: ProductionRelease, d: DeploymentRow): Promise<void> {
    const target = r.instanceId ? getInstance(r.instanceId) : null;
    if (!runs(target)) {
      return fail(
        r,
        d,
        'The version before is no longer running, so visitors cannot go back to it.',
      );
    }
    if (now() - r.beganAt! >= SWITCH_BACK_LIMIT_MS) {
      return fail(
        r,
        d,
        `Visitors could not be switched back within ${SWITCH_BACK_LIMIT_MS / MINUTE} minutes. ${target.state === 'live' ? 'The edge did not confirm it.' : (target.detail ?? 'The version before is not healthy either.')}`,
      );
    }
    setSteps(d, { [RELEASE_STEPS.back]: 'running' });
    if (target.state !== 'live') return;
    if (r.switchStartedAt === null) patchRelease(d.id, { switchStartedAt: now() });
    const moved = await sendVisitorsTo(target.id);
    if (getDeployment(d.id)?.status !== 'running') return;
    if (!moved.ok) {
      const current = currentId(r.projectId);
      const other = current && current !== r.previousInstanceId && current !== target.id;
      // Away from the version that failed is what counts, and somebody saw to that.
      if (moved.reason === 'superseded' && other) {
        return fail(
          r,
          d,
          'Another switch of the app came in between. Visitors stay where that switch sent them.',
        );
      }
      return;
    }
    await complete(r, d, target.id, { release: null, health: null });
  }

  // What is left once a deployment has ended

  /**
   * The version visitors went back to was verified before, and nothing is kept for it. So
   * its check holds the next deploy for one window at most, also when its host is silent.
   * The check itself goes on, and still pauses the project when that version fails.
   */
  function switchBackHolds(r: ProductionRelease): boolean {
    const check = getHealthCheck(r.deploymentId);
    if (check?.state !== 'checking') return false;
    const holdMs = check.window_seconds * SECOND + SWITCH_BACK_SETTLE_MS;
    return now() - (r.switchedAt ?? 0) < holdMs;
  }

  /** The switch back is over for the deploys, and its check has no verdict yet. */
  function wentBackUnsettled(rollbackId: string | null): boolean {
    const back = rollbackId ? getRelease(rollbackId) : null;
    return !!back?.finished && getHealthCheck(back.deploymentId)?.state === 'checking';
  }

  function settleLive(r: ProductionRelease): void {
    const check = getHealthCheck(r.deploymentId);
    const drained = now() - (r.switchedAt ?? 0) >= DRAIN_MS;
    if (r.kind === 'switch_back') {
      // The version that failed has no reason to stay for a window.
      const stopped = drained && stopSpare(r.projectId, r.previousInstanceId);
      if (stopped && !switchBackHolds(r)) finish(r);
      return;
    }
    if (check?.state === 'checking') return;
    if (check?.state === 'unhealthy') {
      // The version before is kept: visitors go back to it, or a person decides.
      const over = check.rollback_result !== null || check.finished;
      if (over || wentBackUnsettled(check.rollback_deployment_id)) finish(r);
      return;
    }
    if (!drained) return;
    if (stopSpare(r.projectId, r.previousInstanceId)) finish(r);
  }

  /** Failed or cancelled: make sure nobody is sent to the new version, then take it down. */
  async function settleGivenUp(r: ProductionRelease): Promise<void> {
    if (r.kind !== 'deploy' || !r.instanceId) return finish(r);
    if (r.switchStartedAt !== null && r.undoneAt === null) {
      const before = r.previousInstanceId ? getInstance(r.previousInstanceId) : null;
      const current = currentId(r.projectId);
      const switchedSince = current !== r.instanceId && current !== r.previousInstanceId;
      if (switchedSince) {
        // Not this deploy's to undo. Its version goes once the edge sends nobody there.
        const own = getInstance(r.instanceId);
        if (runs(own) && edgeMaySendTo(own)) return;
      } else if (runs(before)) {
        // Tried until the edge confirms: it may have made the switch without saying so.
        const since = r.undoStartedAt ?? now();
        if (r.undoStartedAt === null) patchRelease(r.deploymentId, { undoStartedAt: since });
        if (!(await sendVisitorsTo(before.id)).ok) return;
        if (edgeSetup().state !== 'off' && !edgeReportedSince(since)) return;
      } else if (current === r.instanceId) {
        // Nothing else could answer, so it stays.
        return finish(r);
      }
      r = { ...r, undoneAt: now() };
      patchRelease(r.deploymentId, { undoneAt: r.undoneAt });
    }
    if (r.undoneAt !== null && now() - r.undoneAt < DRAIN_MS) return;
    if (stopSpare(r.projectId, r.instanceId)) finish(r);
  }

  const settle = (r: ProductionRelease): Promise<void> | void =>
    getDeployment(r.deploymentId)?.status === 'success' ? settleLive(r) : settleGivenUp(r);

  async function advance(r: ProductionRelease): Promise<void> {
    const d = getDeployment(r.deploymentId);
    if (!d) return finish(r);
    const project = deps.findProject(r.projectId);
    if (!project) return;
    switch (d.status) {
      case 'awaiting_approval':
        return;
      case 'pending':
        // Only a restart leaves one here. Whether it had to be approved is not looked into.
        return fail(r, d, 'Agent Hub was restarted before this deploy began. Start it again.');
      case 'running':
        return r.kind === 'switch_back' ? switchBack(r, d) : deploy(r, d, project);
      default:
        return settle(r);
    }
  }

  // The commit that waits

  /** A commit whose deploy could not even begin gets a row that says so. */
  function recordRefused(project: Project, queued: QueuedDeploy, error: string): void {
    const { id } = createDeployment({
      projectId: project.id,
      environment: PRODUCTION_ENVIRONMENT,
      ref: queued.commitSha,
      trigger: 'push',
      triggeredBy: automaticWorkOwner(project),
      meta: queued.meta,
    });
    const from = getDeploymentEnvironment(project.id, PRODUCTION_ENVIRONMENT)?.current_ref ?? null;
    insertRelease({
      ...{ deploymentId: id, projectId: project.id, kind: 'deploy' },
      ...{ fromRef: from, watchedBy: 'host', finished: true },
    });
    updateDeploymentStatus(id, 'error', { error });
    unqueueDeploy(project.id, queued.commitSha);
    emitDeploymentUpdate(orchestrator, project.id, id);
  }

  async function startQueued(queued: QueuedDeploy): Promise<void> {
    const { projectId, commitSha } = queued;
    const project = deps.findProject(projectId);
    if (!project) return;
    if (!project.autonomy) return void unqueueDeploy(projectId);
    const stillQueued = () => getQueuedDeploy(projectId)?.commitSha === commitSha;
    const mayStart = (): boolean =>
      stillQueued() &&
      listOpenReleases(projectId).length === 0 &&
      !getDeploymentEnvironment(projectId, PRODUCTION_ENVIRONMENT)?.active_deployment_id &&
      automaticWorkRefusal(
        deps.findProject(projectId) ?? project,
        'deploy',
        PRODUCTION_ENVIRONMENT,
      ) === null;
    if (!mayStart()) return;
    // The same version again is only for what it gets when it starts.
    const again = (queued.meta as { sameCommit?: unknown } | undefined)?.sameCommit === true;
    if (!again && isLiveCommit(projectId, commitSha)) {
      return void unqueueDeploy(projectId, commitSha);
    }
    try {
      const config = await configAt(project, commitSha);
      if (!mayStart()) return;
      const env = config.environments.get(PRODUCTION_ENVIRONMENT);
      if (env && !env.hosting) {
        throw new DeployConfigError(
          'hosted_elsewhere',
          'The environment "production" has steps of its own, so Agent Hub does not host it.',
        );
      }
      await triggerDeployment(
        {
          projectId,
          environment: PRODUCTION_ENVIRONMENT,
          ref: commitSha,
          worktreePath: '',
          config,
          trigger: 'push',
          triggeredBy: automaticWorkOwner(deps.findProject(projectId) ?? project),
          meta: queued.meta,
          deferRun: true,
        },
        orchestrator,
      );
      unqueueDeploy(projectId, commitSha);
    } catch (err) {
      // A later commit took its place, or the app was stopped.
      if (!stillQueued()) return;
      log(`${projectId}: ${short(commitSha)} could not be deployed: ${message(err)}`);
      if (err instanceof DeployConfigError || queued.failures + 1 >= MAX_QUEUE_FAILURES) {
        return recordRefused(deps.findProject(projectId) ?? project, queued, message(err));
      }
      countQueueFailure(projectId, commitSha);
    }
  }

  // One round

  const working = new Set<string>();

  async function look(projectId: string): Promise<void> {
    const key = JSON.stringify([getActiveOrgId(), projectId]);
    if (working.has(key)) return;
    working.add(key);
    try {
      for (const { deploymentId } of listOpenReleases(projectId)) {
        const r = getRelease(deploymentId);
        if (r && !r.finished) await advance(r);
      }
      const queued = getQueuedDeploy(projectId);
      if (queued) await startQueued(queued);
    } catch (err) {
      log(`${projectId}: ${message(err)}`);
    } finally {
      working.delete(key);
    }
  }

  return {
    /** One step of every deploy, in all organizations. A slow one holds up no other. */
    async tick(): Promise<void> {
      if (secondaryHubReason()) return;
      const rounds: Promise<void>[] = [];
      for (const { orgId, handle } of (deps.orgs ?? openOrgDatabases)()) {
        if (!handle) continue;
        try {
          runInOrg({ orgId, handle }, () => {
            const projects = [...listOpenReleases(), ...listQueuedDeploys()].map(
              (x) => x.projectId,
            );
            rounds.push(...[...new Set(projects)].map(look));
          });
        } catch (err) {
          log(`organization ${orgId}: ${message(err)}`);
        }
      }
      await Promise.all(rounds);
    },
  };
}

/**
 * A person stops the app: every version of it, the deploy under way and the commit that
 * waits. False when there was nothing to stop.
 */
export function stopProductionApp(projectId: string, broadcast: BroadcastFn): boolean {
  let stopped = unqueueDeploy(projectId);
  for (const r of listOpenReleases(projectId)) {
    const status = getDeployment(r.deploymentId)?.status;
    if (!status || !['pending', 'awaiting_approval', 'running'].includes(status)) continue;
    cancelDeployment(
      { deploymentId: r.deploymentId, reason: 'The production app was stopped.' },
      { broadcast },
    );
    stopped = true;
  }
  for (const i of listProductionInstances(projectId)) {
    stopped = takeDownProductionInstance(i.id) || stopped;
  }
  return stopped;
}
