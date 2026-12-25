/**
 * What compose and dev-server environments share. Part of the runner-agent
 * bundle: no Hub imports.
 */

/** Port inside the DinD container that forwards to the app. */
export const ENVIRONMENT_GATEWAY_PORT = 18080;

/** Per-phase ceiling for image builds, `compose up`, build commands and seed steps. */
export const DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS = 30 * 60_000;

/** How long the app may take to answer its health path. */
export const DEFAULT_ENVIRONMENT_HEALTH_TIMEOUT_MS = 5 * 60_000;

export const HEALTH_POLL_MS = 2_000;

/** Start of the error when a healthy stack could not be marked ready (not an app fault). */
export const READY_MARKER_FAILED = 'Could not record the environment as ready';

/** Start of the error when the proxy in front of a dev server did not start (not an app fault). */
export const GATEWAY_FAILED = 'Could not start the environment gateway';

/** Start of the error when commands can no longer be run in the container (not an app fault). */
export const RUNNER_NOT_ANSWERING = 'The environment container stopped answering';

export interface EnvironmentPhase {
  name: string;
  run: string;
  deadlineMs: number;
  /** The phase runs nothing of the project's, so its failure is not the app's. */
  infrastructure?: boolean;
}

export interface EnvironmentExecResult {
  exitCode: number | null;
  /** Captured stdout (the health probe reads the status code from it). */
  stdout: string;
  /** The command was killed because it ran past its deadline. */
  timedOut?: boolean;
}

/**
 * Run one command in the environment container. `phase` is the log stream
 * index; `quiet` commands are not echoed to the environment log.
 */
export type EnvironmentExec = (
  run: string,
  opts: {
    env: Record<string, string>;
    phase: number;
    deadlineMs: number;
    quiet?: boolean;
    signal?: AbortSignal;
  },
) => Promise<EnvironmentExecResult>;

export type EnvironmentBringupResult = { ok: true } | { ok: false; error: string };

/** What the wait for a healthy app runs with. */
export interface EnvironmentWaitContext {
  env: Record<string, string>;
  exec: EnvironmentExec;
  log: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The result to return once `signal` aborts. */
  stopped: () => EnvironmentBringupResult;
  phase: number;
  signal?: AbortSignal;
  pollMs: number;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
