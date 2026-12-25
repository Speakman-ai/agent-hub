/**
 * How long an environment takes to become ready, per phase. Part of the
 * runner-agent bundle: no Hub imports.
 *
 *   - `queue`: waiting for a runner (fleet only, measured by the Hub)
 *   - `checkout`: getting the commit onto the runner
 *   - `container`: starting the DinD container and its Docker daemon
 *   - `cache`: downloading and checking the saved image layers
 *   - `build`: image builds; for a dev server, system packages and its build command
 *   - `start`: `compose up`, which pulls images and waits for `depends_on`
 *     health gates; for a dev server, launching its start command
 *   - `data`: the config's own seed steps
 *   - `health`: waiting for the app to answer. An app that restores or migrates
 *     its database in its own entrypoint spends that time here, or in `start`
 *     when another service waits for it; the runner cannot tell them apart.
 */
export const ENVIRONMENT_BOOT_PHASES = [
  'queue',
  'checkout',
  'container',
  'cache',
  'build',
  'start',
  'data',
  'health',
] as const;

export type EnvironmentBootPhase = (typeof ENVIRONMENT_BOOT_PHASES)[number];

/** `hit`: the build started from saved layers. `off`: this environment has no layer cache. */
export type LayerCacheOutcome = 'hit' | 'miss' | 'off';

/** Filled in while an environment boots, so a failed boot keeps what it measured. */
export interface EnvironmentBoot {
  /** Milliseconds. Phases that did not run are absent. */
  phases: Partial<Record<EnvironmentBootPhase, number>>;
  layerCache: LayerCacheOutcome;
}

export function newEnvironmentBoot(): EnvironmentBoot {
  return { phases: {}, layerCache: 'off' };
}

const MAX_PHASE_MS = 24 * 60 * 60_000;

/** Validate what an agent sent. Null when nothing is usable (older agents send nothing). */
export function parseEnvironmentBoot(raw: unknown): EnvironmentBoot | null {
  if (!raw || typeof raw !== 'object') return null;
  const { phases, layerCache } = raw as { phases?: unknown; layerCache?: unknown };
  if (!phases || typeof phases !== 'object') return null;
  const out = newEnvironmentBoot();
  for (const phase of ENVIRONMENT_BOOT_PHASES) {
    const ms = (phases as Record<string, unknown>)[phase];
    if (typeof ms === 'number' && ms >= 0 && ms <= MAX_PHASE_MS) out.phases[phase] = Math.round(ms);
  }
  if (!Object.keys(out.phases).length) return null;
  if (layerCache === 'hit' || layerCache === 'miss') out.layerCache = layerCache;
  return out;
}
