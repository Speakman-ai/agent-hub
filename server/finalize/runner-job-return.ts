/**
 * The rule for a job a runner agent hands back before it started: the agent
 * claimed it (usually on a claim long-poll that was already open when the task
 * got SIGTERM from a scale-in or drain) and returns it without running a step.
 *
 * Nothing ran, so the Hub puts the job back in the queue for another runner
 * instead of failing the run. A bound stops a broken fleet from bouncing one
 * job forever: past it the job takes the normal lost-job path.
 *
 * Pure (no DB): the runner agent imports this too.
 */

/** Default number of hand-backs a job may take before it is treated as lost. */
export const DEFAULT_MAX_RETURNS_BEFORE_START = 3;

/** How many hand-backs one job may take (`FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START`, 0 disables requeue). */
export function resolveMaxReturnsBeforeStart(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START?.trim();
  if (!raw) return DEFAULT_MAX_RETURNS_BEFORE_START;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_RETURNS_BEFORE_START;
}

/**
 * Matches every hand-back message: the agent's own detail and the Hub's
 * messages once requeue gives up. Agents that predate the structured
 * `returnedBeforeStart` flag send only the detail, and deploys read the
 * message off the failed step, so this is the one place the wording is matched.
 */
const RETURNED_BEFORE_START_PATTERN = /before the job started/i;

export function detailIsReturnedBeforeStart(detail: string | null | undefined): boolean {
  return !!detail && RETURNED_BEFORE_START_PATTERN.test(detail);
}

function times(n: number): string {
  return n === 1 ? '1 time' : `${n} times`;
}

/** The step log line written when a returned job goes back in the queue. */
export function requeuedNote(returns: number, max: number): string {
  return `[runner] a stopping runner returned this job before the job started; requeued for another runner (${returns}/${max})`;
}

/** Lost-job detail once the bound is used up. */
export function returnedTooOftenDetail(returns: number): string {
  return `job returned ${times(returns)} by stopping runners before the job started; not requeued again`;
}

/** Lost-job detail when no runner claims a requeued job within its queue time limit. */
export function reclaimTimeoutDetail(jobId: string, timeoutMs: number, returns: number): string {
  return `no runner-agent claimed job ${jobId} within ${timeoutMs}ms after it was returned ${times(returns)} before the job started`;
}
