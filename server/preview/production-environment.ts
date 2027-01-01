/**
 * The live app of a self-running project, on the production host pool.
 *
 * What other modules use:
 *   - {@link startProductionInstance}: put a commit on a host, beside what runs
 *   - {@link listProductionInstances}: host, address and state of each
 *   - {@link makeProductionInstanceCurrent}: which one visitors are meant to get. A
 *     caller that has to know when they do uses `moveProductionTraffic`
 *     (`production-edge.ts`) instead
 *   - {@link stopProductionInstance}: stop one that visitors do not get
 *   - {@link takeDownProductionInstance}: stop one all the same, with the whole app
 *
 * Nothing here replaces a running version with another one. A caller starts the new
 * instance, waits until it is `live`, makes it current and stops the old one. An
 * app can have two at a time, each with a place of its own on the pool.
 *
 * These calls only change records. `production-environment-supervisor.ts` acts on
 * them, and on what the hosts report.
 */
import { randomUUID } from 'crypto';
import config from '../config.js';
import { resolveBundleStore, resolveRunnerBackendKind } from '../finalize/runner-backend.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { launchAppSize } from '../launch-run-store.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import type { Project } from '../types.js';
import type {
  ProductionEnvironmentResponse,
  ProductionEnvironmentWire,
  ProductionState,
} from '../../shared/utils/productionEnvironment.js';
import {
  getCurrentInstanceId,
  getInstance,
  insertInstance,
  listOpenInstances,
  listOpenSlots,
  listProjectInstances,
  patchInstance,
  purgeEnvironment,
  setCurrentInstanceId,
  type ProductionInstance,
} from './production-environment-store.js';
import { noteDatabaseInUse } from './production-database.js';
import { forgetPlans } from '../billing/plan-catalog.js';
import { forgetRevenue } from '../billing/revenue-store.js';
import { forgetStripe } from '../billing/stripe-connection.js';
import { forgetProjectDomains } from './production-domains.js';
import { addressLabelOrNull } from './production-domains-store.js';
import { edgeMaySendTo } from './production-edge-routes.js';
import {
  releaseProductionSlot,
  reserveProductionSlot,
  type ProductionPoolRefusal,
} from './production-host-pool.js';
import { DEFAULT_PRODUCTION_APP_SIZE, type ProductionAppSize } from './production-app-size.js';

/** The environment of the Deployments page whose settings and secrets the app gets. */
export const PRODUCTION_ENVIRONMENT = 'production';

/** Places of one app on the pool. Which of them is current is stored apart. */
const SLOTS = ['live', 'next'];

export type StartRefusal =
  | ProductionPoolRefusal
  | 'production_builds_not_set_up'
  | 'production_has_two_instances'
  | 'production_nothing_to_restart'
  /** From the gate for automatic work, such as `project_paused`. */
  | (string & {});

export type StartResult =
  | { ok: true; instance: ProductionInstance }
  | { ok: false; reason: StartRefusal; message: string };

export type StartedBy =
  | { kind: 'person'; userId: string | null }
  /** No person asked. Refused while the project's automatic work is held. */
  | { kind: 'automatic' }
  /** Part of a deploy that has begun. The gate was asked then, and a pause ends none. */
  | { kind: 'deploy'; userId: string | null };

let wake: () => void = () => {};
/** Called after a change the supervisor should act on now rather than at its next tick. */
export function onProductionEnvironmentChange(fn: () => void): void {
  wake = fn;
}

/** Whether this Hub can build images and hand them to a production host. */
export function buildsPossible(): boolean {
  return (
    resolveRunnerBackendKind() === 'remote' && !!config.artifactsBucket && !!resolveBundleStore()
  );
}

const refuse = (reason: StartRefusal, message: string): StartResult => ({
  ok: false,
  reason,
  message,
});

/** The newest version that was built and can be started without building it again. */
function restartable(orgId: string, projectId: string): ProductionInstance | null {
  const all = listProjectInstances(orgId, projectId);
  const stored = new Set(all.filter((i) => i.archive === 'stored').map((i) => i.id));
  const usable = all.filter((i) => i.hasPlan && stored.has(i.imageId));
  const current = getCurrentInstanceId(orgId, projectId);
  return usable.find((i) => i.id === current) ?? usable[0] ?? null;
}

/**
 * Put a version of the app on a host, without touching one that runs. `commit` is a
 * SHA or ref of the default branch (its head when null). `restart` takes the last
 * built version again, or that of `restart.instanceId`, and builds nothing.
 *
 * It becomes the current instance when there is none, unless `beside`: then visitors get
 * it only once {@link makeProductionInstanceCurrent} says so.
 */
export function startProductionInstance(args: {
  project: Project;
  by: StartedBy;
  orgId?: string;
  commit?: string | null;
  restart?: { instanceId?: string };
  size?: ProductionAppSize;
  beside?: boolean;
  /** An address of the app its host has to ask it for directly, and report the answer. */
  checkUrl?: string | null;
  /** Its id, for a caller that has to find it again after a restart in between. */
  id?: string;
  now?: number;
}): StartResult {
  const { project, by, now = Date.now() } = args;
  const orgId = args.orgId ?? getActiveOrgId();
  if (!project.autonomy) {
    return refuse(
      'project_not_self_running',
      'Only a project created with the self-running option can run on the production hosts.',
    );
  }
  if (by.kind === 'automatic') {
    const held = automaticWorkRefusal(project, 'deploy', PRODUCTION_ENVIRONMENT);
    if (held) return refuse(held, `Automatic work on this project is held: ${held}.`);
  }
  let source: ProductionInstance | null = null;
  if (args.restart) {
    const wanted = args.restart.instanceId;
    const found = wanted
      ? listProjectInstances(orgId, project.id).find((i) => i.id === wanted)
      : restartable(orgId, project.id);
    const image = found && getInstance(found.imageId);
    if (!found?.hasPlan || image?.archive !== 'stored') {
      return refuse(
        'production_nothing_to_restart',
        'There is no built version to start again. Start the latest commit instead.',
      );
    }
    source = found;
  }
  const taken = listOpenSlots(orgId, project.id);
  const slot = SLOTS.find((s) => !taken.includes(s));
  if (!slot) {
    return refuse(
      'production_has_two_instances',
      'Two versions of this app are on the hosts already. Wait until one of them has stopped.',
    );
  }
  const size =
    source?.size ?? args.size ?? launchAppSize(project.id) ?? DEFAULT_PRODUCTION_APP_SIZE;
  // Before the check of what builds need, whose reason would hide that hosting is off.
  const place = reserveProductionSlot({ project, orgId, slot, size, now });
  if (!place.ok) return place;
  if (!source && !buildsPossible()) {
    releaseProductionSlot({ projectId: project.id, orgId, slot }, now);
    return refuse(
      'production_builds_not_set_up',
      'Building production apps needs the runner fleet, its worktree bucket and the artifacts bucket of this Hub.',
    );
  }

  // Without one the app starts all the same, and is reached once it has one.
  addressLabelOrNull({ orgId, projectId: project.id }, now);
  const id = args.id ?? randomUUID();
  insertInstance({
    id,
    orgId,
    projectId: project.id,
    slot,
    size,
    commitSha: source?.commitSha ?? args.commit ?? null,
    imageId: source?.imageId ?? id,
    copyPlanOf: source?.id ?? null,
    startedBy: by.kind === 'automatic' ? null : by.userId,
    now,
  });
  if (args.checkUrl) patchInstance(id, { checkUrl: args.checkUrl }, now);
  const current = currentInstance(orgId, project.id);
  if (args.beside) {
    // `production-deploy.ts` moves the visitors once it is healthy.
  } else if (!current || current.stopRequestedAt !== null || current.endedAt !== null) {
    setCurrentInstanceId(orgId, project.id, id, now);
  }
  wake();
  return { ok: true, instance: getInstance(id)! };
}

/**
 * Take an instance off its host that visitors do not get any more. False when it had
 * ended or was being stopped already, and while the edge may still send visitors to it,
 * whatever the caller was told of a switch. Ask again later then.
 */
export function stopProductionInstance(instanceId: string, now = Date.now()): boolean {
  const instance = getInstance(instanceId);
  if (!instance || edgeMaySendTo(instance)) return false;
  return takeDownProductionInstance(instanceId, now);
}

/**
 * Take an instance off its host, also with visitors on it: for a person who stops or
 * replaces the app, and for a project that is gone. Its place is given back once the
 * host says that it is gone. False when it had ended or was being stopped already.
 */
export function takeDownProductionInstance(instanceId: string, now = Date.now()): boolean {
  const instance = getInstance(instanceId);
  if (!instance || instance.endedAt !== null || instance.stopRequestedAt !== null) return false;
  patchInstance(
    instanceId,
    { state: 'stopped', reason: null, detail: null, liveSince: null, stopRequestedAt: now },
    now,
  );
  wake();
  return true;
}

/** Make a live instance the one visitors are meant to get. False when it is not live. */
export function makeProductionInstanceCurrent(instanceId: string): boolean {
  const instance = getInstance(instanceId);
  if (instance?.state !== 'live') return false;
  // Which database is in use follows from it, and is noted at no other time.
  getOrgsDb().transaction(() => {
    setCurrentInstanceId(instance.orgId, instance.projectId, instanceId);
    noteDatabaseInUse(instance.orgId, instance.projectId, instanceId);
  })();
  return true;
}

/** Put a new instance in the place of one that does not work, which nobody could use anyway. */
export function replaceUnhealthyInstance(oldId: string, newId: string): void {
  const next = getInstance(newId)!;
  setCurrentInstanceId(next.orgId, next.projectId, newId);
  takeDownProductionInstance(oldId);
}

function currentInstance(orgId: string, projectId: string): ProductionInstance | null {
  const id = getCurrentInstanceId(orgId, projectId);
  return id ? getInstance(id) : null;
}

export interface ProductionInstanceInfo {
  id: string;
  current: boolean;
  state: ProductionState;
  reason: string | null;
  commit: string | null;
  /** EC2 id of the machine it was started on. */
  hostInstanceId: string | null;
  /** Reachable from that machine only. The edge uses another address (`production-edge.ts`). */
  address: { host: string; port: number } | null;
}

/** The app's instances that are, or may still be, on a host. Oldest first. */
export function listProductionInstances(
  projectId: string,
  orgId = getActiveOrgId(),
): ProductionInstanceInfo[] {
  const current = getCurrentInstanceId(orgId, projectId);
  return listProjectInstances(orgId, projectId)
    .filter((i) => i.endedAt === null)
    .reverse()
    .map((i) => ({
      id: i.id,
      current: i.id === current,
      state: i.state,
      reason: i.reason,
      commit: i.commitSha,
      hostInstanceId: i.hostInstanceId,
      address: i.address && i.port ? { host: i.address, port: i.port } : null,
    }));
}

/** The current instance, also after it was stopped. */
export function getProductionEnvironment(
  projectId: string,
  orgId = getActiveOrgId(),
): ProductionInstance | null {
  return currentInstance(orgId, projectId);
}

export function productionEnvironmentWire(i: ProductionInstance): ProductionEnvironmentWire {
  return {
    instanceId: i.id,
    state: i.state,
    reason: i.reason,
    detail: i.detail,
    stopping: i.stopRequestedAt !== null && i.endedAt === null,
    commit: i.commitSha,
    size: i.size,
    restarts: i.restarts,
    ephemeralServices: i.ephemeral,
    skippedSteps: i.skippedSteps,
    createdAt: i.createdAt,
    liveSince: i.liveSince,
  };
}

export function readProductionEnvironment(
  projectId: string,
  orgId = getActiveOrgId(),
): ProductionEnvironmentResponse {
  const instance = currentInstance(orgId, projectId);
  return {
    environment: instance && productionEnvironmentWire(instance),
    canRestart: restartable(orgId, projectId) !== null,
  };
}

/** Take a deleted project's app off its host, and give its place and images back. */
export function removeProductionEnvironment(
  projectId: string,
  orgId = getActiveOrgId(),
  now = Date.now(),
): void {
  for (const i of listOpenInstances()) {
    if (i.orgId === orgId && i.projectId === projectId) takeDownProductionInstance(i.id, now);
  }
  purgeEnvironment(orgId, projectId);
  forgetProjectDomains({ orgId, projectId });
  forgetStripe({ orgId, projectId });
  forgetPlans({ orgId, projectId });
  forgetRevenue({ orgId, projectId });
  wake();
}
