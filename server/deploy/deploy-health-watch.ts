/**
 * Watches deployments whose environment has a `health` block, and undoes one
 * that does not stay healthy.
 *
 * Each tick takes every open check one step (`advanceHealth`). Healthy for the
 * whole window marks the deployment verified. Otherwise a card is filed, the
 * project's owner is told, and the last verified release is deployed again as
 * `auto_rollback`. When there is none, when the failed deployment was a rollback
 * itself, or when the rollback fails too, automatic work is paused instead.
 *
 * Everything is stored in `deployment_health_checks` as it happens, and every
 * step can be repeated, so a restart goes on where it stopped.
 *
 * It covers every organization, not just the active one: each check runs inside
 * `runInOrg`, so it stays in its organization's database over all its awaits.
 *
 * A production app on the Hub's own hosts is watched by its host as well, and going back
 * to the last release only moves the traffic (`preview/production-deploy.ts`).
 *
 * This finishes work a deploy started, so a paused project is checked and
 * rolled back all the same. With the self-running option absent nothing is ever
 * checked, and turning it off ends a check without a verdict.
 */
import { rm } from 'fs/promises';
import path from 'path';
import { DEPLOY_UNHEALTHY } from '../../shared/utils/projectAutonomy.js';
import { getDb } from '../db.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import { listUserIdsBySourceKey } from '../notifications-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { heldForNewOwner } from '../project-autonomy-owner.js';
import type { BroadcastFn, Project } from '../types.js';
import { loadDeployConfig, resolveDeployEnvironment, type DeployConfig } from './deploy-config.js';
import { commentOnHealthCard, fileHealthCard, shortRef } from './deploy-health-card.js';
import { DEPLOY_UNHEALTHY_EVENT } from './deploy-health-event.js';
import {
  broadcastDeploymentHealth,
  checksDeployHealth,
  getHealthCheck,
  healthCheckRolledBackBy,
  listOpenHealthChecks,
  patchHealthCheck,
  recordPoll,
  type DeploymentHealthRow,
  type HealthCheckPatch,
} from './deploy-health-store.js';
import {
  advanceHealth,
  pollHealth,
  type HealthPoll,
  type HealthProgress,
} from './deploy-health.js';
import {
  cancelDeployment,
  EnvironmentBusyError,
  recoverDeployment,
  triggerDeployment,
  type DeployOrchestratorDeps,
} from './deploy-orchestrator.js';
import { loadEffectiveDeployConfig } from './deploy-settings-store.js';
import { getDeployment, getDeploymentEnvironment } from './deployment-store.js';
import { hostedEnvironment, productionWatch } from '../preview/production-release.js';
import { getRelease } from '../preview/production-release-store.js';
import { switchedBackSchemaNote } from '../../shared/utils/productionDeploy.js';

/** Tries to start a rollback before it counts as failed. */
const MAX_ROLLBACK_ATTEMPTS = 3;

/**
 * Tries to file the card once the rollback has ended, about five minutes. After that
 * the owner is told how it ended instead. Until then it is tried at every tick.
 */
const MAX_CARD_ATTEMPTS = 30;

export interface DeployHealthWatchDeps {
  broadcast: BroadcastFn;
  /** In the organization of the check, which `getActiveOrgId` names. */
  findProject: (id: string) => Project | null | undefined;
  orchestrator: DeployOrchestratorDeps;
  prepareCheckout: (args: {
    project: Project;
    ref: string;
  }) => Promise<{ worktreePath: string; resolvedRef: string }>;
  pause: (projectId: string, reason: string) => void;
  /** The notification fan-out. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Told instead of the owner on an install with no sign-in, where none is stored. */
  projectViewers: (projectId: string) => string[];
  loadConfig?: (deployYamlPath: string) => Promise<DeployConfig>;
  poll?: (url: string) => Promise<HealthPoll>;
  now?: () => number;
  /** Test seam. */
  orgs?: () => OrgDatabase[];
}

export function createDeployHealthWatch(deps: DeployHealthWatchDeps): {
  tick: () => Promise<void>;
} {
  const now = deps.now ?? Date.now;
  const loadRepoConfig = deps.loadConfig ?? loadDeployConfig;

  function change(row: DeploymentHealthRow, patch: HealthCheckPatch): void {
    patchHealthCheck(row.deployment_id, patch);
    broadcastDeploymentHealth(deps.broadcast, row.deployment_id);
  }

  const settledAt = () => new Date(now()).toISOString();

  const stop = (row: DeploymentHealthRow) =>
    change(row, { state: 'stopped', finished: 1, settled_at: settledAt() });

  /** Another deployment is live now, so this one is not what the app runs. */
  const replaced = (row: DeploymentHealthRow) =>
    getDeploymentEnvironment(row.project_id, row.environment)?.current_deployment_id !==
    row.deployment_id;

  /** The deployment that holds the environment. One waiting for approval changes nothing yet. */
  function holder(row: DeploymentHealthRow) {
    const id = getDeploymentEnvironment(row.project_id, row.environment)?.active_deployment_id;
    return id ? getDeployment(id) : null;
  }

  /**
   * Whether the app may be down, or its address answered by another version, because of
   * this deployment. The next version of a hosted app is built and started beside the one
   * that runs, so that one is watched until its visitors begin to move.
   */
  function mayDisturb(deploymentId: string): boolean {
    const next = getRelease(deploymentId);
    return !next || next.switchStartedAt !== null;
  }

  /**
   * How a check stands by what is known here, without asking the app: over, not now, or
   * going on. `answer` is what the production host of a hosted app has to say, which
   * counts before anything its address answers; `down` when that settles it.
   */
  function look(
    row: DeploymentHealthRow,
  ): 'over' | 'not_now' | { answer: HealthPoll | null; down: boolean } {
    if (!checksDeployHealth(deps.findProject(row.project_id)) || replaced(row)) return 'over';
    const other = holder(row);
    if (other && other.status !== 'awaiting_approval' && mayDisturb(other.id)) return 'not_now';
    const hosted = productionWatch(row.deployment_id, now());
    if (!hosted) return { answer: null, down: false };
    if (hosted.kind === 'ended') return 'over';
    if (hosted.kind === 'unseen') return 'not_now';
    return { answer: hosted.answer, down: hosted.kind === 'down' };
  }

  async function watch(row: DeploymentHealthRow): Promise<void> {
    let seen = look(row);
    if (seen === 'over') return stop(row);
    if (seen === 'not_now') return;
    let polled = seen.answer;
    if (!polled) {
      polled = await (deps.poll ?? pollHealth)(row.url);
      // Hosts report, and people act, while the address is asked. The result counts only
      // for what is so now.
      if (getHealthCheck(row.deployment_id)?.state !== 'checking') return;
      seen = look(row);
      if (seen === 'over') return stop(row);
      if (seen === 'not_now') return;
    }
    const poll = seen.answer ?? polled;
    const { progress, outcome: counted } = advanceHealth(
      JSON.parse(row.progress) as HealthProgress,
      poll.status === row.expected_status,
      {
        status: row.expected_status,
        startTimeoutSeconds: row.start_timeout_seconds,
        windowSeconds: row.window_seconds,
      },
      now(),
    );
    const outcome = seen.down ? 'unhealthy' : counted;
    getDb().transaction(() => {
      recordPoll(row, poll, progress);
      if (outcome === 'healthy') {
        const done = { state: 'verified', finished: 1, settled_at: settledAt() } as const;
        patchHealthCheck(row.deployment_id, done);
      } else if (outcome !== 'pending') {
        patchHealthCheck(row.deployment_id, { state: 'unhealthy', settled_at: settledAt() });
      }
    })();
    if (outcome === 'pending') return;
    console.log(
      `[deploy-health] ${row.project_id}/${row.environment} deployment ${row.deployment_id}: ${outcome}`,
    );
    broadcastDeploymentHealth(deps.broadcast, row.deployment_id);
    if (outcome !== 'healthy') await followUp(row.deployment_id);
  }

  /**
   * The project as it is now, or null when its deployments are not checked any more. It
   * can be another object, with another owner, after every await.
   */
  function checkedProject(projectId: string): Project | null {
    const project = deps.findProject(projectId);
    return project && checksDeployHealth(project) ? project : null;
  }

  /** Start the rollback, or leave it for a later tick. */
  async function startRollback(row: DeploymentHealthRow): Promise<void> {
    /**
     * The project to go on with now, or null. Asked again after every await, and what
     * comes next uses this answer and none from before.
     */
    const mayStart = (): Project | null => {
      const current = checkedProject(row.project_id);
      if (!current) return null;
      if (replaced(row)) {
        change(row, { rollback_result: 'stopped' });
        return null;
      }
      // It would use the sign-ins of this person. A takeover lets it go on. Moving the
      // traffic of a hosted app uses nobody's.
      const usesSignIns = !getRelease(row.deployment_id);
      if (usesSignIns && heldForNewOwner(current, automaticWorkOwner(current))) return null;
      const other = holder(row);
      return !other || other.status === 'awaiting_approval' ? current : null;
    };
    let project = mayStart();
    if (!project) return;
    const source = getDeployment(row.from_deployment_id!);
    let worktreePath: string | null = null;
    const removeWorktree = async () => {
      if (worktreePath) await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    };
    try {
      if (!source) throw new Error('the last verified deployment is no longer stored');
      let ref = source.ref;
      let config: DeployConfig = { version: 1, environments: new Map(), preview: null };
      let environment = hostedEnvironment();
      // The version before still runs on its host, so there is nothing to check out.
      if (!getRelease(row.deployment_id)) {
        const checkout = await deps.prepareCheckout({ project, ref });
        ref = checkout.resolvedRef;
        worktreePath = checkout.worktreePath;
        project = mayStart();
        if (!project) return await removeWorktree();
        const yaml = path.join(worktreePath, '.agent-hub', 'deploy.yaml');
        config = await loadEffectiveDeployConfig(project, () => loadRepoConfig(yaml));
        environment = resolveDeployEnvironment(config, row.environment);
        project = mayStart();
        if (!project) return await removeWorktree();
      }
      const verified = getHealthCheck(source.id)!;
      const waiting = holder(row);
      if (waiting) {
        cancelDeployment(
          {
            deploymentId: waiting.id,
            reason: `The live release failed its health check, so ${shortRef(source.ref)} is restored first. Start this deployment again if it is still wanted.`,
          },
          deps.orchestrator,
        );
      }
      await triggerDeployment(
        {
          projectId: project.id,
          environment: row.environment,
          ref,
          worktreePath: worktreePath ?? '',
          config: {
            ...config,
            environments: new Map(config.environments).set(row.environment, {
              ...environment,
              // What this release passed before, not what the failed one asked for.
              health: {
                url: verified.url,
                status: verified.expected_status,
                startTimeoutSeconds: verified.start_timeout_seconds,
                windowSeconds: verified.window_seconds,
              },
            }),
          },
          autoRollbackOf: row.deployment_id,
          sourceDeploymentId: source.id,
          triggeredBy: automaticWorkOwner(project),
          deferRun: true,
          cleanupWorktreeOnTerminal: worktreePath !== null,
        },
        deps.orchestrator,
      );
      broadcastDeploymentHealth(deps.broadcast, row.deployment_id);
    } catch (err) {
      await removeWorktree();
      // Replaced, turned off or without its owner meanwhile: that is no failed try.
      if (err instanceof EnvironmentBusyError || !mayStart()) return;
      const attempts = row.rollback_attempts + 1;
      const error = err instanceof Error ? err.message : String(err);
      console.error(
        `[deploy-health] rollback of ${row.deployment_id} not started (${attempts}/${MAX_ROLLBACK_ATTEMPTS}): ${error}`,
      );
      patchHealthCheck(row.deployment_id, { rollback_attempts: attempts, rollback_error: error });
    }
  }

  /** How the rollback ended, or null while it is open. */
  function rollbackResult(row: DeploymentHealthRow): DeploymentHealthRow['rollback_result'] {
    if (row.is_rollback || !row.from_deployment_id) return 'none';
    if (!row.rollback_deployment_id) {
      return row.rollback_attempts >= MAX_ROLLBACK_ATTEMPTS ? 'failed' : null;
    }
    const rollback = getDeployment(row.rollback_deployment_id);
    if (!rollback || ['error', 'cancelled'].includes(rollback.status)) return 'failed';
    if (rollback.status !== 'success') {
      // Boot recovery covers only the organization that is active then.
      recoverDeployment(rollback, deps.orchestrator);
      return null;
    }
    const check = getHealthCheck(rollback.id);
    if (!check) return 'stopped';
    if (check.state === 'checking') return null;
    return check.state === 'unhealthy' ? 'failed' : check.state;
  }

  async function tell(
    row: DeploymentHealthRow,
    project: Project,
    about: 'deploy' | 'rollback',
    title: string,
    message: string,
  ): Promise<boolean> {
    const sourceKey = `${DEPLOY_UNHEALTHY_EVENT}:${row.deployment_id}:${about}`;
    const owner = automaticWorkOwner(project);
    const had = new Set(listUserIdsBySourceKey(sourceKey));
    const missing = (owner ? [owner] : deps.projectViewers(project.id)).filter((u) => !had.has(u));
    if (missing.length === 0) return true;
    const { settled } = await deps.notify({
      type: DEPLOY_UNHEALTHY_EVENT,
      projectId: project.id,
      title,
      message,
      sourceKey,
      notifyUserIds: missing,
    });
    return missing.every((userId) => settled.includes(userId));
  }

  /** How the rollback ended, and whether the app is back on the release before. */
  function rollbackReport(
    row: DeploymentHealthRow,
    result: Exclude<DeploymentHealthRow['rollback_result'], null>,
  ): string {
    const { environment } = row;
    const back = row.from_ref && shortRef(row.from_ref);
    const rollback = row.rollback_deployment_id ? getDeployment(row.rollback_deployment_id) : null;
    const wentLive = rollback?.status === 'success';
    const failed = shortRef(getDeployment(row.deployment_id)!.ref);
    const needsPerson = `${environment} needs a person. Automatic work is paused.`;
    switch (result) {
      case 'none':
        return `The app still runs ${failed}, which was not rolled back. ${needsPerson}`;
      case 'verified': {
        const schema = switchedBackSchemaNote(getRelease(row.deployment_id)?.migration ?? 'none');
        return `The app is back on the previous release: the rollback to ${back} is live and verified.${schema ? ` ${schema}` : ''}`;
      }
      case 'failed':
        return wentLive
          ? `The app was put back on the previous release ${back}, but that failed its health check too. ${needsPerson}`
          : `The app is not back on the previous release: the rollback to ${back} failed too${notStarted(row)}. ${needsPerson}`;
      case 'stopped': {
        const live = getDeploymentEnvironment(row.project_id, environment);
        if (wentLive && live?.current_deployment_id === rollback.id) {
          return `The app was put back on the previous release ${back}, but the health check ended before that was verified.`;
        }
        return `The app is not on the rollback to ${back}: another deployment${live?.current_ref ? ` (${shortRef(live.current_ref)})` : ''} replaced it before it was verified.`;
      }
    }
  }

  /** Why no rollback could be started. An error of an earlier try says nothing about one that ran. */
  const notStarted = (row: DeploymentHealthRow) =>
    row.rollback_error && !row.rollback_deployment_id ? ` (${row.rollback_error})` : '';

  /** What is left to do about a failed check. Safe to repeat. */
  async function followUp(deploymentId: string): Promise<void> {
    const read = () => getHealthCheck(deploymentId)!;
    let row = read();
    /** One step, with the project as it is when the step begins. */
    const attempt = async (
      what: string,
      work: (project: Project) => void | Promise<void>,
    ): Promise<void> => {
      try {
        const project = checkedProject(row.project_id);
        if (project) await work(project);
      } catch (err) {
        console.error(`[deploy-health] ${deploymentId}: ${what} failed, trying again:`, err);
      }
      row = read();
    };
    // The failed deployment it was started for reports how it ended.
    if (!checkedProject(row.project_id) || healthCheckRolledBackBy(deploymentId)) {
      patchHealthCheck(deploymentId, { finished: 1 });
      return;
    }
    const failed = shortRef(getDeployment(deploymentId)!.ref);
    const back = row.from_ref ? shortRef(row.from_ref) : null;

    if (!row.card_id && !row.told_rollback) {
      await attempt('filing the card', (project) => {
        try {
          fileHealthCard(row, {
            broadcast: deps.broadcast,
            projectName: project.name,
            createdBy: automaticWorkOwner(project),
          });
        } catch (err) {
          if (row.rollback_result) {
            patchHealthCheck(deploymentId, { card_attempts: row.card_attempts + 1 });
          }
          throw err;
        }
        broadcastDeploymentHealth(deps.broadcast, deploymentId);
      });
    }

    if (!row.rollback_result) {
      await attempt('the rollback', async () => {
        if (rollbackResult(row) === null && !row.rollback_deployment_id) {
          await startRollback(row);
        }
        row = read();
        const result = row.rollback_result ?? rollbackResult(row);
        const project = checkedProject(row.project_id);
        if (!result || row.rollback_result || !project) return;
        // First: storing the result is what keeps this from being done again.
        if (result === 'none' || result === 'failed') deps.pause(project.id, DEPLOY_UNHEALTHY);
        change(row, { rollback_result: result });
      });
    }

    if (!row.told_unhealthy) {
      await attempt('telling the owner', async (project) => {
        const schema = switchedBackSchemaNote(getRelease(deploymentId)?.migration ?? 'none');
        const plan = row.is_rollback
          ? 'It was a rollback itself, so it is not rolled back again. Automatic work is paused.'
          : back
            ? `Agent Hub goes back to ${back}, the last verified release.${schema ? ` ${schema}` : ''}`
            : 'No release was verified before it, so there is nothing to go back to. Automatic work is paused.';
        const told = await tell(
          row,
          project,
          'deploy',
          `${project.name}: ${failed} is unhealthy in ${row.environment}`,
          `The deploy finished, and the app then failed its health check. ${plan}`,
        );
        if (told) patchHealthCheck(deploymentId, { told_unhealthy: 1 });
      });
    }

    const { rollback_result: result } = row;
    if (result && !row.told_rollback) {
      await attempt('reporting the rollback', async (project) => {
        const report = rollbackReport(row, result);
        if (result === 'failed') {
          const told = await tell(
            row,
            project,
            'rollback',
            `${project.name}: the rollback in ${row.environment} failed`,
            `${failed} failed its health check, and going back to ${back} failed too${notStarted(row)}. Automatic work is paused until you resume it.`,
          );
          if (!told) return;
        }
        // Without a card the owner hears it instead. A failed rollback they know of
        // already: it is the same notice, which nobody gets twice.
        if (!row.card_id) {
          if (row.card_attempts < MAX_CARD_ATTEMPTS) return;
          console.error(
            `[deploy-health] ${deploymentId}: no card after ${row.card_attempts} tries, telling the owner instead`,
          );
          const now = checkedProject(row.project_id);
          if (!now) return;
          const told = await tell(
            row,
            now,
            'rollback',
            `${now.name}: ${failed} failed in ${row.environment}, and no card could be filed`,
            `${report} Agent Hub tried ${row.card_attempts} times to put this on the board.`,
          );
          if (told) patchHealthCheck(deploymentId, { told_rollback: 1 });
          return;
        }
        const { card_id: cardId } = row;
        // Together, so that the comment is written once, whoever else is at it.
        getDb().transaction(() => {
          if (read().told_rollback) return;
          if (result !== 'none') commentOnHealthCard(cardId, report);
          patchHealthCheck(deploymentId, { told_rollback: 1 });
        })();
        if (result !== 'none') deps.broadcast({ type: 'kanban_update', projectId: project.id });
      });
    }
    if (row.told_unhealthy && row.told_rollback) {
      patchHealthCheck(deploymentId, { finished: 1 });
    }
  }

  const running = new Set<string>();

  async function advance(row: DeploymentHealthRow): Promise<void> {
    if (running.has(row.deployment_id)) return;
    running.add(row.deployment_id);
    try {
      await (row.state === 'checking' ? watch(row) : followUp(row.deployment_id));
    } catch (err) {
      console.error(`[deploy-health] ${row.deployment_id}:`, err);
    } finally {
      running.delete(row.deployment_id);
    }
  }

  return {
    /** One step of every open check. A slow one holds up no other. Never throws. */
    async tick() {
      const steps: Promise<void>[] = [];
      for (const { orgId, handle } of (deps.orgs ?? openOrgDatabases)()) {
        if (!handle) continue;
        try {
          runInOrg({ orgId, handle }, () => {
            steps.push(...listOpenHealthChecks().map(advance));
          });
        } catch (err) {
          console.error(`[deploy-health] checks of organization ${orgId} failed:`, err);
        }
      }
      await Promise.all(steps);
    },
  };
}
