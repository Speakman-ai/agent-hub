/**
 * Map ci.yaml `runs-on` labels to Docker images for Finalize job containers.
 *
 * Override the default tag with FINALIZE_RUNNER_IMAGE_UBUNTU_24_04 env var
 * when testing a locally built image.
 */

export const FINALIZE_RUNNER_WORKSPACE = '/github/workspace';

/** Default local tag from server/finalize/runner/Dockerfile */
export const DEFAULT_UBUNTU_24_04_IMAGE = 'agent-hub/finalize-runner:ubuntu-24.04';

const RUNS_ON_MAP: Record<string, string | null> = {
  host: null,
  'ubuntu-24.04': DEFAULT_UBUNTU_24_04_IMAGE,
  'ubuntu-latest': DEFAULT_UBUNTU_24_04_IMAGE,
};

/**
 * The `macos` `runs-on` label family: `macos` or `macos-<anything>`.
 *
 * Matched by PATTERN, not an enumerated allowlist, on purpose. GitHub's macOS
 * runner labels are open-ended and keep growing — versioned (`macos-13`,
 * `macos-14`, `macos-15`, `macos-26`, and every future release), sized
 * (`macos-15-large`, `macos-15-xlarge`, `macos-26-xlarge`), arch'd
 * (`macos-14-arm64`), plus `macos-latest*`. An exact-match set silently drops
 * any variant it forgot, and — because an unrecognised bare label falls through
 * to the native-host path with NO platform guard — that dropped label would run
 * macOS steps on a Linux host. Conservatively claiming the whole `macos-*`
 * family closes that hole for current and future variants at once.
 */
const MACOS_RUNS_ON_PATTERN = /^macos(-.+)?$/;

/**
 * True when `runs-on` targets a native macOS runner host — any label in the
 * `macos` family (see {@link MACOS_RUNS_ON_PATTERN}). These jobs run directly on
 * the host, never in a container, so `isContainerRunsOn` is always `false` for
 * them.
 *
 * This is the single source of truth every macOS consumer funnels through
 * (`resolveRunsOnImage` → `isContainerRunsOn`, and `macosRunnerMismatch`), so
 * the family pattern here keeps image resolution and the platform guard in
 * lockstep — a label can never be host-routed by one and unguarded by the other.
 *
 * A fully-qualified image ref (contains `/` or `:`) is never a macOS runner
 * label, so it's excluded here to preserve the image-ref pass-through in
 * `resolveRunsOnImage` (e.g. `ghcr.io/org/macos-tools:v1`).
 */
export function isMacosRunsOn(runsOn: string): boolean {
  const key = runsOn.trim().toLowerCase();
  if (key.includes('/') || key.includes(':')) return false;
  return MACOS_RUNS_ON_PATTERN.test(key);
}

/**
 * Resolve a `runs-on` label to a Docker image reference.
 *
 * Returns `null` when the job runs directly on the host rather than in a
 * container: `runs-on: host` (what `finalize-setup` proposes for lightweight
 * gates that need no Docker), a native macOS label (see {@link isMacosRunsOn} —
 * macOS/Xcode can't run in a Linux container), or an unrecognised bare label.
 */
export function resolveRunsOnImage(runsOn: string): string | null {
  const key = runsOn.trim().toLowerCase();
  if (key === 'host') return null;
  // macOS labels are native-host, never a container image. Resolve them to null
  // explicitly (before the image-ref pass-through below) so intent is clear and
  // a macOS label can never leak into the container path.
  if (isMacosRunsOn(key)) return null;
  const mapped = RUNS_ON_MAP[key];
  if (mapped) {
    if (key === 'ubuntu-24.04' || key === 'ubuntu-latest') {
      return process.env.FINALIZE_RUNNER_IMAGE_UBUNTU_24_04?.trim() || mapped;
    }
    return mapped;
  }
  // Allow fully-qualified image refs for advanced configs
  if (runsOn.includes('/') || runsOn.includes(':')) {
    return runsOn;
  }
  return null;
}

export function isContainerRunsOn(runsOn: string): boolean {
  return resolveRunsOnImage(runsOn) !== null;
}

/**
 * True when `runs-on` is the deliberate `host` label — a job that runs directly
 * on the Hub host with no container, in-process via `defaultSpawnStep`.
 *
 * Both `host` and unrecognised bare labels (typos) resolve to a null image, so
 * `resolveRunsOnImage(...) === null` alone cannot tell "run natively on the host"
 * apart from "that label is a mistake". Callers that opt into the native-host
 * path (the deploy orchestrator) match on THIS, not on a null image, so a typo'd
 * label still fails fast with `unsupported runs-on` instead of silently running
 * unguarded on the host. `macos-*` is deliberately excluded — those are native
 * jobs too, but they need a macOS runner (see {@link macosRunnerMismatch}), not
 * the plain Hub-host path.
 */
export function isHostRunsOn(runsOn: string): boolean {
  return runsOn.trim().toLowerCase() === 'host';
}

/** Runner queue class for macOS jobs — only a macOS agent claims these. */
export const MACOS_RUNNER_CLASS = 'macos';
/** Default runner queue class (Linux DinD agents). */
export const DEFAULT_RUNNER_CLASS = 'default';
/**
 * Linux DinD agents on on-demand (non-Spot) capacity. Deploys route here when an
 * on-demand pool is configured so a Spot reclaim can't interrupt a release.
 */
export const ONDEMAND_RUNNER_CLASS = 'ondemand';

const PRODUCTION_HOST_CLASS = /^production-i-[0-9a-f]{8,17}$/;

/**
 * Class of one production app host. Each host has its own, so work for an app goes
 * to the host the app was placed on.
 */
export function productionHostRunnerClass(instanceId: string): string {
  return `production-${instanceId}`;
}

/** Whether a class belongs to a production host, or only looks like it does. */
export function isProductionHostClass(runnerClass: string): boolean {
  return runnerClass.startsWith('production-');
}

export function isValidProductionHostClass(runnerClass: string): boolean {
  return PRODUCTION_HOST_CLASS.test(runnerClass);
}

function explicitRunnerClass(raw: string | undefined): string | null {
  const v = raw?.trim().toLowerCase();
  return v && v !== MACOS_RUNNER_CLASS && !isProductionHostClass(v) && /^[a-z0-9_-]+$/.test(v)
    ? v
    : null;
}

/** `ondemand` when an on-demand ECS pool is configured, else `default`. */
function onDemandWhenConfigured(env: NodeJS.ProcessEnv): string {
  const cluster =
    env.FINALIZE_FLEET_ONDEMAND_ECS_CLUSTER?.trim() || env.FINALIZE_FLEET_ECS_CLUSTER?.trim();
  const service = env.FINALIZE_FLEET_ONDEMAND_ECS_SERVICE?.trim();
  return cluster && service ? ONDEMAND_RUNNER_CLASS : DEFAULT_RUNNER_CLASS;
}

/**
 * Queue class for a Linux container deploy job.
 *
 * `FINALIZE_DEPLOY_RUNNER_CLASS` wins when it is a valid class name (set it to
 * `default` to keep deploys on the Spot fleet, or `ondemand` for a static
 * on-demand agent pool with no ECS scaler). Otherwise deploys go to `ondemand`
 * only when an on-demand ECS pool is configured, and stay on `default` when it
 * isn't, so a deploy never waits on a class no agent serves.
 */
export function resolveDeployRunnerClass(env: NodeJS.ProcessEnv = process.env): string {
  return explicitRunnerClass(env.FINALIZE_DEPLOY_RUNNER_CLASS) ?? onDemandWhenConfigured(env);
}

/**
 * Queue class for a PR environment job.
 *
 * A PR environment holds its agent until the PR closes and testers click
 * through it, so a Spot reclaim takes it down mid-review. It follows the same
 * rule as deploys: `ondemand` when an on-demand ECS pool is configured,
 * `default` otherwise. `FINALIZE_ENVIRONMENT_RUNNER_CLASS` overrides (set it to
 * `default` to keep environments on Spot).
 */
export function resolveEnvironmentRunnerClass(env: NodeJS.ProcessEnv = process.env): string {
  return explicitRunnerClass(env.FINALIZE_ENVIRONMENT_RUNNER_CLASS) ?? onDemandWhenConfigured(env);
}

/**
 * True when a project can choose between Spot and on-demand capacity for its
 * Finalize CI jobs: the Hub dispatches to the remote fleet and both the Spot ECS
 * pool and the on-demand ECS pool are configured. Without both pools the choice
 * means nothing, so the setting stays hidden and is ignored.
 */
export function ciSpotChoiceAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.FINALIZE_RUNNER_BACKEND ?? 'local').trim().toLowerCase() !== 'remote') return false;
  const cluster = env.FINALIZE_FLEET_ECS_CLUSTER?.trim();
  const service = env.FINALIZE_FLEET_ECS_SERVICE?.trim();
  const odCluster = env.FINALIZE_FLEET_ONDEMAND_ECS_CLUSTER?.trim() || cluster;
  const odService = env.FINALIZE_FLEET_ONDEMAND_ECS_SERVICE?.trim();
  return Boolean(cluster && service && odCluster && odService);
}

/** Whether a project's CI runs on Spot. Defaults to Spot when unset. */
export function projectCiUsesSpot(project: { finalizeRunner?: { spot?: boolean } }): boolean {
  return project.finalizeRunner?.spot !== false;
}

/**
 * Explicit queue class for a project's Linux CI jobs, or `undefined` to keep the
 * class derived from `runs-on` (the Spot fleet). Returns `ondemand` only when the
 * project turned Spot off AND an on-demand pool exists, so a job never waits on
 * a class no agent serves.
 */
export function resolveCiRunnerClass(
  project: { finalizeRunner?: { spot?: boolean } },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (projectCiUsesSpot(project)) return undefined;
  return ciSpotChoiceAvailable(env) ? ONDEMAND_RUNNER_CLASS : undefined;
}

/**
 * Map a `runs-on` label to the runner queue class that may claim it.
 *
 * The fleet is class-partitioned so a Linux DinD agent never claims a macOS job
 * (and vice versa): the remote backend enqueues under this class and each agent
 * claims only its own class. macOS labels → `macos`; everything else → `default`.
 */
export function runnerClassForRunsOn(runsOn: string): string {
  return isMacosRunsOn(runsOn) ? MACOS_RUNNER_CLASS : DEFAULT_RUNNER_CLASS;
}

/**
 * Guard a macOS `runs-on` job against a Finalize backend that cannot provide a
 * macOS runner.
 *
 * A `runs-on: macos-*` job needs its steps to run natively on a macOS host
 * (there is no macOS container — Xcode can't run in Linux Docker). Whether that
 * is possible depends on the SELECTED BACKEND, not on the Hub coordinator's own
 * `process.platform`:
 *   - the `local` backend runs native jobs on the Hub host, so it advertises
 *     `[process.platform]` — a Mac Hub can satisfy macOS, a Linux Hub cannot;
 *   - a `remote` fleet backend advertises the platforms its runner pool
 *     provides (today none for macOS), independent of where the Hub runs.
 *
 * So this consults the backend's `nativeHostPlatforms` capability. It returns a
 * clear, user-facing reason string when that capability cannot satisfy macOS so
 * the caller fails the job fast; it returns `null` when the job may proceed
 * (`'darwin'` is available) or the label is not a macOS label at all.
 *
 * The backend kind + platforms are injected; no real Hub host or backend.
 */
export function macosRunnerMismatch(
  runsOn: string,
  backendKind: string,
  nativeHostPlatforms: readonly NodeJS.Platform[],
): string | null {
  if (!isMacosRunsOn(runsOn)) return null;
  if (nativeHostPlatforms.includes('darwin')) return null;
  const available = nativeHostPlatforms.length > 0 ? nativeHostPlatforms.join(', ') : 'none';
  return (
    `runs-on: ${runsOn.trim()} requires a macOS runner, but the active '${backendKind}' ` +
    `runner backend provides no macOS host (native platforms: ${available}). macOS/Xcode ` +
    `cannot run in a Linux container. Run Agent Hub on a macOS host (local backend), or ` +
    `configure a macOS fleet runner, to build/test/deploy iOS apps.`
  );
}
