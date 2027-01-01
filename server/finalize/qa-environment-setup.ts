/**
 * The process's Finalize QA environments: one service per org database, all on
 * the same runners (the local runner keeps in-process state, so it must be a
 * single instance).
 */
import type Database from 'better-sqlite3';
import { currentDbHandle, withDbHandle, type DbHandle } from '../db.js';
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import { withTestPlans } from '../billing/plan-catalog.js';
import { withTestStripe } from '../billing/stripe-app-env.js';
import { resolvePreviewSecretEnv } from '../deploy/deploy-preview-secrets.js';
import { hubInstanceId } from '../hub-instance-id.js';
import { openOrgDatabases, orgIdOfHandle } from '../org-databases.js';
import {
  createLocalEnvironmentRunner,
  createRemoteEnvironmentRunner,
  type ManagedEnvironmentRunner,
} from '../preview/pr-environment-runner.js';
import { previewToComposeSpec } from '../preview/pr-environment-runner-runtime.js';
import { withTestMail } from '../preview/mail-sink.js';
import { readPreviewConfigAtSha } from '../preview/pr-environment-runtime-setup.js';
import { saveEnvironmentBoot } from './environment-boot-metrics.js';
import { createEnvironmentLayerCacheStore } from './environment-layer-cache-store.js';
import {
  QaEnvironmentConfigError,
  createQaEnvironmentService,
  type QaEnvironmentPlanResolver,
  type QaEnvironmentService,
} from './qa-environment.js';
import type { BroadcastFn } from '../types.js';
import { reportQaEnvironmentWait } from './machine-wait.js';
import { resolveDevServerQaPlan } from './qa-dev-server-plan.js';
import { createQaEnvironmentSlots } from './qa-environment-slots.js';
import { createQaEnvironmentStore, type QaEnvironmentStore } from './qa-environment-store.js';
import { resolveBundleStore, resolveRunnerBackendKind } from './runner-backend.js';

/**
 * Plan from the `preview:` stack: saved Deployments settings, else deploy.yaml
 * at the commit. Settings and secrets are `org`'s, whichever org is active.
 */
export const resolvePreviewQaPlan = async (
  org: DbHandle,
  { project, sourcePath, headSha }: Parameters<QaEnvironmentPlanResolver>[0],
): ReturnType<QaEnvironmentPlanResolver> => {
  const sha = headSha.slice(0, 12);
  try {
    const preview = await readPreviewConfigAtSha(project, headSha, sourcePath, org);
    if (!preview) throw new QaEnvironmentConfigError(`No \`preview:\` block at ${sha}.`);
    return {
      spec: {
        ...previewToComposeSpec(preview, `qa-${sha}`),
        captureContainerLogs: true,
        verifyTeardown: true,
      },
      env: withTestPlans(
        project,
        withTestStripe(
          project,
          withTestMail(
            project,
            `qa-${sha}`,
            withDbHandle(org, () => resolvePreviewSecretEnv(preview, project.id)),
            () => orgIdOfHandle(org),
          ),
          () => orgIdOfHandle(org),
        ),
        () => orgIdOfHandle(org),
      ),
    };
  } catch (err) {
    // Invalid YAML and unknown secret names; anything else is not the project's doing.
    if (err instanceof DeployConfigError) throw new QaEnvironmentConfigError(err.message);
    throw err;
  }
};

const layerCache = createEnvironmentLayerCacheStore();
const runners = new Map<'local' | 'remote', ManagedEnvironmentRunner>();

function runnerOf(kind = resolveRunnerBackendKind()): ManagedEnvironmentRunner {
  let runner = runners.get(kind);
  if (!runner) {
    runner =
      kind === 'remote'
        ? createRemoteEnvironmentRunner({ store: resolveBundleStore(), layerCache })
        : createLocalEnvironmentRunner({
            hubId: hubInstanceId,
            layerCache,
            onBoot: saveEnvironmentBoot,
          });
    runners.set(kind, runner);
  }
  return runner;
}

/**
 * How far past its deadline an unconfirmed environment still holds a slot. Its
 * container ends itself within ten minutes of it.
 */
const SLOT_EXPIRY_MS = 15 * 60_000;

interface OrgEnvironments {
  orgId: string;
  store: QaEnvironmentStore;
  service: QaEnvironmentService;
}

const services = new Map<Database.Database, OrgEnvironments>();

let broadcast: BroadcastFn = () => {};

/** Where a run's wait for an environment slot is announced. Call once at startup. */
export function initFinalizeQaEnvironments(deps: { broadcast: BroadcastFn }): void {
  broadcast = deps.broadcast;
}

/** One limit for the whole Hub, so shared by every org's service. */
const liveSlots = () =>
  [...services.values()].flatMap(({ orgId, store }) =>
    store.listSlotHolders(Date.now() - SLOT_EXPIRY_MS).map((projectId) => ({ orgId, projectId })),
  );
const slots = createQaEnvironmentSlots({ live: liveSlots });

/** Slots taken on this Hub, over every org, and the limits. */
export function qaEnvironmentSlotUsage(): { used: number; perHub: number; perProject: number } {
  const { perHub, perProject } = slots.limits();
  return { used: liveSlots().length, perHub, perProject };
}

function serviceOf(org: DbHandle, orgId: string): QaEnvironmentService {
  let entry = services.get(org.db);
  if (!entry) {
    const store = createQaEnvironmentStore(org.db);
    entry = {
      orgId,
      store,
      service: createQaEnvironmentService({
        store,
        runner: runnerOf,
        resolvers: {
          preview: (req) => resolvePreviewQaPlan(org, req),
          // Reads its secrets before it first awaits.
          dev_server: async (req) => {
            const plan = await withDbHandle(org, () => resolveDevServerQaPlan(req));
            const label = `qa-${req.headSha.slice(0, 12)}`;
            const env = withTestMail(req.project, label, plan.env, () => orgId);
            const withKeys = withTestStripe(req.project, env, () => orgId);
            return { ...plan, env: withTestPlans(req.project, withKeys, () => orgId) };
          },
        },
        orgId,
        slots,
        onWait: (env, reason) => {
          // A readiness check reads the reason from the environment's row.
          if (env.ownerKind !== 'finalize_run') return;
          reportQaEnvironmentWait(
            { stmts: org.stmts, broadcast: (event) => broadcast(event) },
            env.runId,
            reason === null ? null : { reason, since: env.createdAt },
          );
        },
      }),
    };
    services.set(org.db, entry);
  }
  return entry.service;
}

/**
 * The service of the current database's org. It stays in that org for good, so
 * hold on to it for the length of a run: the active org can change.
 */
export function finalizeQaEnvironments(): QaEnvironmentService {
  const org = currentDbHandle();
  return serviceOf(org, services.get(org.db)?.orgId ?? orgIdOfHandle(org));
}

/**
 * Reconcile every org. A process that just started knows nothing yet, so the
 * databases are the starting point, not what this process has used.
 */
export async function reconcileFinalizeQaEnvironments(): Promise<void> {
  const orgs = openOrgDatabases();
  // All of them first, so the Hub-wide limit counts every org's environments.
  const all = orgs.flatMap(({ orgId, handle }) => {
    if (!handle) return [];
    try {
      return [{ orgId, service: serviceOf(handle, orgId) }];
    } catch (err) {
      console.error(`[qa-env] org ${orgId} was skipped: ${(err as Error).message}`);
      return [];
    }
  });
  await Promise.all(
    all.map(({ orgId, service }) =>
      service
        .reconcile()
        .catch((err: unknown) =>
          console.error(`[qa-env] reconcile of org ${orgId} failed: ${(err as Error).message}`),
        ),
    ),
  );
}
