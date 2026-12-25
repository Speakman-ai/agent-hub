/**
 * What compose and dev-server environments share. Part of the runner-agent
 * bundle: no Hub imports.
 */

import type { EnvironmentBootPhase } from './environment-boot.js';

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

/**
 * What stops an environment when the Hub does not. Both are durations measured
 * on the machine that runs it, so clock differences cannot matter.
 */
export interface EnvironmentLimits {
  /** From the moment a runner takes the job. */
  maxLifetimeMs?: number;
  /** Longest a fleet agent keeps the stack without a successful Hub answer. */
  hubContactTimeoutMs?: number;
}

/**
 * A QA environment is useless once the Hub that ordered it is gone: a restart
 * ends its run. Longer than the Hub's 5-minute job lease, so a short network
 * problem ends the same way on both sides.
 */
export const QA_HUB_CONTACT_TIMEOUT_MS = 10 * 60_000;

/**
 * A PR environment has to outlive a deploy. The Hub is normally back within
 * minutes, and the rollout job itself is stopped after 20; this leaves room for
 * a failed rollout and its retry.
 */
export const PR_HUB_CONTACT_TIMEOUT_MS = 60 * 60_000;

/** For jobs that carry no lifetime, and PR environments whose own limit is off. */
export const DEFAULT_ENVIRONMENT_MAX_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/**
 * How much later the container's own time limit fires than the one its runner
 * enforces, so the orderly teardown gets to go first.
 */
export const CONTAINER_LIFETIME_MARGIN_MS = 10 * 60_000;

/** Seconds a container started now may live, given how much of the limit is used. */
export function containerLifetimeSeconds(limits: EnvironmentLimits, usedMs = 0): number {
  const limit = limits.maxLifetimeMs ?? DEFAULT_ENVIRONMENT_MAX_LIFETIME_MS;
  return Math.ceil((Math.max(0, limit - usedMs) + CONTAINER_LIFETIME_MARGIN_MS) / 1000);
}

export interface EnvironmentPhase {
  name: string;
  run: string;
  deadlineMs: number;
  /** What its duration counts as. Unset for bookkeeping that takes no time. */
  timing?: EnvironmentBootPhase;
  /** Added to the environment for this command only. */
  env?: Record<string, string>;
  /** Bring-up goes on when it fails or runs out of time. */
  optional?: boolean;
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
