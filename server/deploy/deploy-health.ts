/**
 * Whether a deployed app answers as it should, over a window of time.
 *
 * {@link checkHealth} is one step: it asks the target once and says whether the
 * app is healthy, unhealthy, never came up, or still being watched. It keeps no
 * state and decides nothing about what follows. The caller stores the progress
 * and calls again, so a check goes on after a restart.
 *
 * Time counts only while it was watched. What passed while the Hub was down is
 * neither healthy nor unhealthy, and the rest of the window is still watched.
 *
 * The URL comes from a repo, so it is untrusted: only public addresses are
 * called, also after the name was resolved, and redirects are not followed.
 */
import dns from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { isRestrictedAddress, validateBrowserNavigationUrl } from '../browser-navigation-url.js';
import { DeployConfigError } from './deploy-config-error.js';

export interface HealthSpec {
  /** The one status that counts as healthy. */
  status: number;
  /** How long the app may keep failing before it counts as down. */
  startTimeoutSeconds: number;
  /** How long it has to stay healthy without a break. */
  windowSeconds: number;
}

/** An environment's `health:` block. */
export interface DeployHealthConfig extends HealthSpec {
  url: string;
}

export const HEALTH_POLL_MS = 10_000;
/** Visits are counted without requests whose name begins with `Agent-Hub-`. */
export const HEALTH_CHECK_USER_AGENT = 'Agent-Hub-Health-Check';
const HEALTH_REQUEST_TIMEOUT_MS = 10_000;
/** Longer than this without a poll was not watched, and counts as one poll. */
const MAX_WATCHED_GAP_MS = 3 * HEALTH_POLL_MS;

/** The watch window and the start timeout when the block does not name them. */
export const DEFAULT_SECONDS = 300;
const MIN_SECONDS = 30;
const MAX_SECONDS = 3600;

/** A window of a `health` block, or the default for one that no block can ask for. */
const boundedWindow = (seconds: number): number =>
  seconds >= MIN_SECONDS && seconds <= MAX_SECONDS ? seconds : DEFAULT_SECONDS;

const HEALTH_KEYS = ['url', 'status', 'start_timeout_seconds', 'window_seconds'];

const PUBLIC_ONLY =
  'must be a public http(s) address. Agent Hub does not call localhost, private networks or cloud metadata addresses';

/** Parse an environment's `health:` block. Throws {@link DeployConfigError}. */
export function parseHealthConfig(
  raw: unknown,
  origin: string | null,
  envName: string,
): DeployHealthConfig | null {
  if (raw === undefined || raw === null) return null;
  const fail = (message: string): never => {
    throw new DeployConfigError('invalid_health', `environment "${envName}": ${message}`);
  };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(`"health" must be a mapping with ${HEALTH_KEYS.join(', ')}.`);
  }
  const block = raw as Record<string, unknown>;
  for (const key of Object.keys(block)) {
    if (!HEALTH_KEYS.includes(key)) {
      fail(`"health" has an unknown key "${key}". Allowed: ${HEALTH_KEYS.join(', ')}.`);
    }
  }
  const integer = (key: string, fallback: number, min: number, max: number): number => {
    const value = block[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      return fail(`"health.${key}" must be a whole number from ${min} to ${max}.`);
    }
    return value;
  };

  const { url } = block;
  if (typeof url !== 'string' || !url.trim()) {
    return fail('"health.url" is required: a path on "origin", or a full URL.');
  }
  const text = url.trim();
  if (text.startsWith('/') && !origin) fail('"health.url" is a path, which needs "origin".');
  let href: string;
  try {
    href = text.startsWith('/') ? new URL(text, `${origin}/`).href : new URL(text).href;
  } catch {
    return fail('"health.url" must be a path or a valid http(s) URL.');
  }
  const allowed = validateBrowserNavigationUrl(href);
  if (!allowed.ok) return fail(`"health.url" ${PUBLIC_ONLY}.`);
  return {
    url: allowed.href,
    status: integer('status', 200, 100, 599),
    startTimeoutSeconds: integer(
      'start_timeout_seconds',
      DEFAULT_SECONDS,
      MIN_SECONDS,
      MAX_SECONDS,
    ),
    windowSeconds: integer('window_seconds', DEFAULT_SECONDS, MIN_SECONDS, MAX_SECONDS),
  };
}

/** Back to the deploy.yaml shape. */
export function healthToDocument(health: DeployHealthConfig): Record<string, unknown> {
  return {
    url: health.url,
    status: health.status,
    start_timeout_seconds: health.startTimeoutSeconds,
    window_seconds: health.windowSeconds,
  };
}

/** A stored copy, or null when it is not one. */
export function parseHealthSnapshot(value: unknown): DeployHealthConfig | null {
  if (typeof value !== 'object' || value === null) return null;
  const { url, status, startTimeoutSeconds, windowSeconds } = value as Record<string, unknown>;
  return typeof url === 'string' &&
    typeof status === 'number' &&
    typeof startTimeoutSeconds === 'number' &&
    typeof windowSeconds === 'number'
    ? { url, status, startTimeoutSeconds, windowSeconds: boundedWindow(windowSeconds) }
    : null;
}

/** One answer, or why there was none. */
export interface HealthPoll {
  status: number | null;
  error: string | null;
}

/** Resolves a name for a connection and refuses it when any of its addresses is not public. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    if (addresses.length === 0 || addresses.some((a) => isRestrictedAddress(a.address))) {
      return callback(new Error(`${hostname} is not a public address`), []);
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

let publicOnly: Agent | null = null;

/** Ask the target once. Never throws. */
export async function pollHealth(url: string): Promise<HealthPoll> {
  const allowed = validateBrowserNavigationUrl(url);
  if (!allowed.ok) return { status: null, error: `the URL ${PUBLIC_ONLY}` };
  publicOnly ??= new Agent({ connect: { lookup: publicLookup } });
  try {
    const init: RequestInit & { dispatcher: Agent } = {
      redirect: 'manual',
      headers: { 'user-agent': HEALTH_CHECK_USER_AGENT, 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      dispatcher: publicOnly,
    };
    const res = await fetch(allowed.href, init);
    await res.body?.cancel().catch(() => {});
    return { status: res.status, error: null };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return {
        status: null,
        error: `no answer within ${HEALTH_REQUEST_TIMEOUT_MS / 1000} seconds`,
      };
    }
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    return { status: null, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** How far a check got. Plain data, for the caller to store. */
export interface HealthProgress {
  lastPolledAt: number;
  lastOk: boolean;
  everHealthy: boolean;
  /** Watched time of the current streak, healthy or failing. */
  streakMs: number;
  /** All watched time. */
  watchedMs: number;
}

/**
 * `healthy`: for the whole window without a break. `timed_out`: it never came up
 * within the start timeout. `unhealthy`: it came up, and then kept failing for
 * that long or never stayed up for a window.
 */
export type HealthOutcome = 'pending' | 'healthy' | 'unhealthy' | 'timed_out';

export const startHealthProgress = (now: number): HealthProgress => ({
  lastPolledAt: now,
  lastOk: false,
  everHealthy: false,
  streakMs: 0,
  watchedMs: 0,
});

/** Count one more poll. One failed poll never ends a check, and starts the window over. */
export function advanceHealth(
  progress: HealthProgress,
  ok: boolean,
  spec: HealthSpec,
  now: number,
): { progress: HealthProgress; outcome: HealthOutcome } {
  const since = Math.max(0, now - progress.lastPolledAt);
  const gap = since > MAX_WATCHED_GAP_MS ? HEALTH_POLL_MS : since;
  const next: HealthProgress = {
    lastPolledAt: now,
    lastOk: ok,
    everHealthy: progress.everHealthy || ok,
    streakMs: ok === progress.lastOk ? progress.streakMs + gap : 0,
    watchedMs: progress.watchedMs + gap,
  };
  const startMs = spec.startTimeoutSeconds * 1000;
  const windowMs = spec.windowSeconds * 1000;
  let outcome: HealthOutcome = 'pending';
  if (ok && next.streakMs >= windowMs) outcome = 'healthy';
  else if (!ok && next.streakMs >= startMs) outcome = next.everHealthy ? 'unhealthy' : 'timed_out';
  // Room for a slow start, one break as long as the timeout, and a full window after it.
  else if (next.watchedMs >= 2 * (startMs + windowMs)) outcome = 'unhealthy';
  return { progress: next, outcome };
}

/** Ask `target` once and say where the check stands. */
export async function checkHealth(
  target: string,
  spec: HealthSpec,
  progress: HealthProgress,
  deps: { poll?: (url: string) => Promise<HealthPoll>; now?: () => number } = {},
): Promise<{ progress: HealthProgress; outcome: HealthOutcome; poll: HealthPoll }> {
  const poll = await (deps.poll ?? pollHealth)(target);
  const now = (deps.now ?? Date.now)();
  return { ...advanceHealth(progress, poll.status === spec.status, spec, now), poll };
}
