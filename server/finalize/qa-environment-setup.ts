/**
 * The process's Finalize QA environments: one service per org database, all on
 * the same runners (the local runner keeps in-process state, so it must be a
 * single instance).
 */
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import { resolvePreviewSecretEnv } from '../deploy/deploy-preview-secrets.js';
import { getActiveOrgId } from '../orgs.js';
import {
  createLocalEnvironmentRunner,
  createRemoteEnvironmentRunner,
  type ManagedEnvironmentRunner,
} from '../preview/pr-environment-runner.js';
import { previewToComposeSpec } from '../preview/pr-environment-runner-runtime.js';
import { readPreviewConfigAtSha } from '../preview/pr-environment-runtime-setup.js';
import {
  QaEnvironmentConfigError,
  createQaEnvironmentService,
  type QaEnvironmentPlanResolver,
  type QaEnvironmentService,
} from './qa-environment.js';
import { resolveDevServerQaPlan } from './qa-dev-server-plan.js';
import { createQaEnvironmentStore } from './qa-environment-store.js';
import { resolveBundleStore, resolveRunnerBackendKind } from './runner-backend.js';

/** Plan from the `preview:` stack: saved Deployments settings, else deploy.yaml at the commit. */
export const resolvePreviewQaPlan: QaEnvironmentPlanResolver = async ({
  project,
  sourcePath,
  headSha,
}) => {
  const sha = headSha.slice(0, 12);
  try {
    const preview = await readPreviewConfigAtSha(project, headSha, sourcePath);
    if (!preview) throw new QaEnvironmentConfigError(`No \`preview:\` block at ${sha}.`);
    return {
      spec: {
        ...previewToComposeSpec(preview, `qa-${sha}`),
        captureContainerLogs: true,
        verifyTeardown: true,
      },
      env: resolvePreviewSecretEnv(preview, project.id),
    };
  } catch (err) {
    // Invalid YAML and unknown secret names; anything else is not the project's doing.
    if (err instanceof DeployConfigError) throw new QaEnvironmentConfigError(err.message);
    throw err;
  }
};

const runners = new Map<'local' | 'remote', ManagedEnvironmentRunner>();

function runnerOf(kind = resolveRunnerBackendKind()): ManagedEnvironmentRunner {
  let runner = runners.get(kind);
  if (!runner) {
    runner =
      kind === 'remote'
        ? createRemoteEnvironmentRunner({ store: resolveBundleStore() })
        : createLocalEnvironmentRunner();
    runners.set(kind, runner);
  }
  return runner;
}

const services = new Map<Database.Database, QaEnvironmentService>();

/** The active org's service. Hold on to it for the length of a run: the active org can change. */
export function finalizeQaEnvironments(): QaEnvironmentService {
  const db = getDb();
  let service = services.get(db);
  if (!service) {
    service = createQaEnvironmentService({
      store: createQaEnvironmentStore(db),
      runner: runnerOf,
      resolvers: { preview: resolvePreviewQaPlan, dev_server: resolveDevServerQaPlan },
      orgId: getActiveOrgId,
    });
    services.set(db, service);
  }
  return service;
}

/** Reconcile the active org and every org used since this process started. */
export async function reconcileFinalizeQaEnvironments(): Promise<void> {
  finalizeQaEnvironments();
  await Promise.all([...services.values()].map((s) => s.reconcile()));
}
