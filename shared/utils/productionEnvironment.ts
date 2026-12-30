/**
 * The production environment of a self-running project: the wire format of
 * `/api/projects/:projectId/production` and the words web and mobile show for it.
 */

export const PRODUCTION_STATES = ['building', 'starting', 'live', 'unhealthy', 'stopped'] as const;
export type ProductionState = (typeof PRODUCTION_STATES)[number];

export const PRODUCTION_TITLE = 'Production app';
export const PRODUCTION_POLL_MS = 10_000;
export const PRODUCTION_INTRO =
  "The live app, on Agent Hub's own hosts. It keeps running while the project is paused.";
export const PRODUCTION_EMPTY = 'Nothing is running in production yet.';
export const PRODUCTION_NOT_PUBLIC =
  'It has no public address, because this Hub has none set up for apps. Agent Hub checks its health path from the host it runs on.';

export interface ProductionEnvironmentWire {
  instanceId: string;
  state: ProductionState;
  /** A stable snake_case name for what is wrong. */
  reason: string | null;
  detail: string | null;
  /** Stopped, and its host has not confirmed that it is gone. */
  stopping: boolean;
  commit: string | null;
  size: string;
  restarts: number;
  /** Services whose data is lost when they are replaced. */
  ephemeralServices: string[];
  /** Steps of the pull request environment that production does not run. */
  skippedSteps: string[];
  createdAt: number;
  liveSince: number | null;
}

export interface ProductionEnvironmentResponse {
  /** Null while nothing was ever started. */
  environment: ProductionEnvironmentWire | null;
  /** Whether Start can run the same version again without building it. */
  canRestart: boolean;
  /** Where people reach the app. Null while this Hub gives apps no addresses. */
  publicUrl?: string | null;
}

export type ProductionTone = 'ok' | 'busy' | 'error' | 'idle';

export const PRODUCTION_STATE_VIEW: Record<
  ProductionState,
  { label: string; tone: ProductionTone }
> = {
  building: { label: 'Building', tone: 'busy' },
  starting: { label: 'Starting', tone: 'busy' },
  live: { label: 'Live', tone: 'ok' },
  unhealthy: { label: 'Unhealthy', tone: 'error' },
  stopped: { label: 'Stopped', tone: 'idle' },
};

export function productionStateView(env: Pick<ProductionEnvironmentWire, 'state' | 'stopping'>): {
  label: string;
  tone: ProductionTone;
} {
  return env.stopping ? { label: 'Stopping', tone: 'busy' } : PRODUCTION_STATE_VIEW[env.state];
}

/** What data the app loses, or null when no service keeps any. */
export function ephemeralDataNote(services: readonly string[]): string | null {
  if (!services.length) return null;
  const names = services.join(', ');
  return services.length === 1
    ? `Data in ${names} is not durable. It is lost whenever the app is started again or moved.`
    : `Data in these services is not durable: ${names}. It is lost whenever the app is started again or moved.`;
}

/** Null when the `preview` block has no steps. */
export function skippedStepsNote(steps: readonly string[]): string | null {
  return steps.length
    ? `Not run in production: ${steps.join(', ')}. Run migrations from the app's start command, or from a service that finishes before the app starts.`
    : null;
}

export const STOP_PRODUCTION_CONFIRM = {
  title: 'Stop the production app?',
  message:
    'It stops answering for everyone until someone starts it again. Data its services keep themselves is lost.',
  action: 'Stop app',
};

/** Which buttons an Admin gets. */
export function productionActions({ environment: env, canRestart }: ProductionEnvironmentResponse) {
  const down = !env || env.state === 'stopped' || env.state === 'unhealthy';
  return {
    startLatest: down,
    startLast: down && canRestart,
    // One whose build failed never ran.
    stop: !!env && env.state !== 'stopped' && env.reason !== 'build_failed',
    logs: env?.state === 'unhealthy',
  };
}
