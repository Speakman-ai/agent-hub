/**
 * The health check of a deployment as the server sends it and the Deployments
 * pages show it. Only deployments of a project created with the self-running
 * option, to an environment with a `health` block, have one.
 */

/** `trigger` of a rollback the Hub started because a health check failed. */
export const AUTO_ROLLBACK_TRIGGER = 'auto_rollback';

export const DEPLOY_HEALTH_STATES = [
  'checking',
  'verified',
  'unhealthy',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  /** Replaced by a newer deployment, or self-running was turned off. */
  'stopped',
] as const;

export type DeployHealthState = (typeof DEPLOY_HEALTH_STATES)[number];

export interface DeploymentHealthWire {
  state: DeployHealthState;
  url: string;
  expectedStatus: number;
  startTimeoutSeconds: number;
  windowSeconds: number;
  /** How long an app a person started had been up when its deployment was recorded. */
  observedSeconds?: number | null;
  startedAt: string;
  settledAt: string | null;
  lastPolledAt: string | null;
  /** Status of the last answer, null when there was none. */
  lastStatus: number | null;
  lastError: string | null;
  /** The rollback this failed deployment got. */
  rollbackDeploymentId: string | null;
  /** The release it went back to, or that could not be restored. */
  rollbackRef: string | null;
  /** On a rollback the Hub started: the failed deployment it replaced. */
  rollsBack: { deploymentId: string; ref: string } | null;
  /** The card filed for the failure. */
  cardId: string | null;
}

/** `ok`, `busy` and `off` read as green, blue and gray; `bad` red; `undone` amber. */
export type DeployHealthTone = 'ok' | 'busy' | 'bad' | 'undone' | 'off';

const BADGES: Record<DeployHealthState, { label: string; tone: DeployHealthTone }> = {
  checking: { label: 'checking health', tone: 'busy' },
  verified: { label: 'verified', tone: 'ok' },
  unhealthy: { label: 'unhealthy', tone: 'bad' },
  rolling_back: { label: 'rolling back', tone: 'busy' },
  rolled_back: { label: 'rolled back', tone: 'undone' },
  rollback_failed: { label: 'rollback failed', tone: 'bad' },
  stopped: { label: 'check stopped', tone: 'off' },
};

interface DeploymentLike {
  id?: string;
  trigger?: string | null;
  health?: DeploymentHealthWire | null;
}

/** Null for a deployment with no health check. */
export function deployHealthBadge(
  deployment: DeploymentLike | null | undefined,
): { label: string; tone: DeployHealthTone } | null {
  const state = deployment?.health?.state;
  return state ? (BADGES[state] ?? null) : null;
}

/** A release that failed its check is nothing to go back to. */
export function failedItsHealthCheck(deployment: DeploymentLike | null | undefined): boolean {
  const state = deployment?.health?.state;
  return !!state && !['checking', 'verified', 'stopped'].includes(state);
}

const short = (ref: string) => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 12) : ref);

/** "2 minutes", "90 seconds". */
export function secondsText(seconds: number): string {
  const [n, unit] = seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** What the check asks for and how it went, one sentence per line. */
export function deployHealthLines(deployment: DeploymentLike | null | undefined): string[] {
  const health = deployment?.health;
  if (!health) return [];
  const last = health.lastPolledAt
    ? health.lastStatus !== null
      ? `Last answer: ${health.lastStatus}.`
      : `Last try got no answer: ${health.lastError ?? 'unknown error'}.`
    : null;
  const back = health.rollbackRef ? short(health.rollbackRef) : 'the last verified release';
  const what: Record<DeployHealthState, string> = {
    checking: `Must answer ${health.expectedStatus} for ${secondsText(health.windowSeconds)} to be verified.`,
    verified: `Answered ${health.expectedStatus} for ${secondsText(health.observedSeconds ?? health.windowSeconds)}.`,
    unhealthy: `Did not keep answering ${health.expectedStatus}. It was not rolled back.`,
    rolling_back: `Did not keep answering ${health.expectedStatus}. Agent Hub is restoring ${back}.`,
    rolled_back: `Did not keep answering ${health.expectedStatus}. Agent Hub restored ${back}.`,
    rollback_failed: `Did not keep answering ${health.expectedStatus}, and restoring ${back} failed too.`,
    stopped:
      'The check ended early: a newer deployment replaced this one, or self-running was off.',
  };
  return [
    ...(health.rollsBack
      ? [`Started by Agent Hub, because ${short(health.rollsBack.ref)} failed its health check.`]
      : []),
    what[health.state],
    ...(last ? [last] : []),
  ];
}

/** Puts a `deployment_health_update` event on the deployment it is about. */
export function withHealthUpdate<T extends DeploymentLike | null | undefined>(
  deployment: T,
  event: { deploymentId?: string; health?: DeploymentHealthWire | null },
): T {
  return deployment?.id && deployment.id === event.deploymentId
    ? { ...deployment, health: event.health ?? null }
    : deployment;
}

/** The same for every deployment a deploy config response holds. */
export function configWithHealthUpdate<T extends { environments?: unknown } | null>(
  config: T,
  event: Parameters<typeof withHealthUpdate>[1],
): T {
  if (!config || !Array.isArray(config.environments)) return config;
  const environments = config.environments as Array<Record<string, DeploymentLike | null>>;
  return {
    ...config,
    environments: environments.map((env) => ({
      ...env,
      activeDeployment: withHealthUpdate(env.activeDeployment, event),
      currentDeployment: withHealthUpdate(env.currentDeployment, event),
      lastDeployment: withHealthUpdate(env.lastDeployment, event),
      rollbackTarget: withHealthUpdate(env.rollbackTarget, event),
    })),
  };
}
