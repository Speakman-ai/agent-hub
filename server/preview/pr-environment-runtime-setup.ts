/**
 * Registers the process-wide PR environment runtime: the runner fleet when
 * `FINALIZE_RUNNER_BACKEND=remote`, else DinD on this host.
 * `AGENT_HUB_PR_ENVIRONMENTS=off` leaves it unregistered (rows stay queued).
 */
import type { DbHandle } from '../db.js';
import { hubInstanceId } from '../hub-instance-id.js';
import type { Project } from '../types.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { readDeployYamlAtCommit } from '../deploy/deployment-checkout.js';
import { loadStoredDeployConfig } from '../deploy/deploy-settings-lazy.js';
import { withTestPlans } from '../billing/plan-catalog.js';
import { withTestStripe } from '../billing/stripe-app-env.js';
import { resolvePreviewSecretEnv } from '../deploy/deploy-preview-secrets.js';
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';
import { resolveBundleStore, resolveRunnerBackendKind } from '../finalize/runner-backend.js';
import { saveEnvironmentBoot } from '../finalize/environment-boot-metrics.js';
import { createEnvironmentLayerCacheStore } from '../finalize/environment-layer-cache-store.js';
import { getActiveOrgId } from '../orgs.js';
import { withTestMail } from './mail-sink.js';
import { setPrEnvironmentRuntime } from './pr-environments.js';
import {
  createLocalEnvironmentRunner,
  createRemoteEnvironmentRunner,
  type ManagedEnvironmentRunner,
} from './pr-environment-runner.js';
import {
  createRunnerPrEnvironmentRuntime,
  type RunnerPrEnvironmentRuntime,
} from './pr-environment-runner-runtime.js';

export function prEnvironmentsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(0|off|false|no)$/i.test(env.AGENT_HUB_PR_ENVIRONMENTS?.trim() ?? '');
}

/**
 * The `preview:` block for a PR: from saved Deployments settings when the
 * project has them, else at exactly `headSha`. Null when there is none.
 * `sourcePath` reads the commit from that worktree (an unpushed session commit).
 */
export async function readPreviewConfigAtSha(
  project: Project,
  headSha: string,
  sourcePath?: string,
  /** The org whose saved settings count; the active one when omitted. */
  org?: DbHandle,
): Promise<PreviewConfig | null> {
  const stored = await loadStoredDeployConfig(project.id, org);
  if (stored) return stored.preview;
  const at = await readDeployYamlAtCommit({ project, sha: headSha, sourcePath });
  return at.kind === 'present' ? parseDeployConfig(at.raw).preview : null;
}

export function resolveEnvironmentRunner(
  env: NodeJS.ProcessEnv = process.env,
): ManagedEnvironmentRunner {
  const layerCache = createEnvironmentLayerCacheStore();
  return resolveRunnerBackendKind(env) === 'remote'
    ? createRemoteEnvironmentRunner({ store: resolveBundleStore(), layerCache, env })
    : createLocalEnvironmentRunner({
        env,
        hubId: hubInstanceId,
        layerCache,
        onBoot: saveEnvironmentBoot,
      });
}

export function registerPrEnvironmentRuntime(): RunnerPrEnvironmentRuntime | null {
  if (prEnvironmentsDisabled()) {
    console.log('[pr-env] runtime disabled (AGENT_HUB_PR_ENVIRONMENTS=off)');
    return null;
  }
  const runner = resolveEnvironmentRunner();
  const runtime = createRunnerPrEnvironmentRuntime({
    runner,
    readPreviewConfig: (project, headSha) => readPreviewConfigAtSha(project, headSha),
    resolveSecrets: (preview, project, label) =>
      withTestPlans(
        project,
        withTestStripe(
          project,
          withTestMail(project, label, resolvePreviewSecretEnv(preview, project.id)),
        ),
      ),
    orgId: () => {
      try {
        return getActiveOrgId();
      } catch {
        return '';
      }
    },
  });
  setPrEnvironmentRuntime(runtime);
  console.log(`[pr-env] runtime registered (${runner.kind} runner)`);
  return runtime;
}
