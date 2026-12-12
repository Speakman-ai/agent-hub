/**
 * Secretless "Sign in with GitHub" via the OAuth device flow, the same flow
 * the gh CLI and editors use. Only a public client ID is needed, so every
 * install can ship one ID (config `githubDeviceClientId`).
 *
 * Also reads an existing `gh auth` login on the machine, which only the
 * local desktop server may offer: on a hosted Hub the gh login belongs to
 * the host, not to the person asking.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DEFAULT_OAUTH_SCOPES, type GitHubTokenResponse } from './github-oauth.js';
import { connectionGeneration } from './github-connections-store.js';

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
/** GitHub adds 5 seconds to the interval on every `slow_down`. */
const SLOW_DOWN_STEP_SEC = 5;
const MAX_PENDING_FLOWS = 200;

export interface DeviceCodeGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInSec: number;
  intervalSec: number;
}

export type DevicePollResult =
  | { kind: 'token'; token: GitHubTokenResponse }
  | { kind: 'pending' }
  | { kind: 'slow_down'; intervalSec: number | null }
  | { kind: 'expired' }
  | { kind: 'denied' };

async function postForm(
  url: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`GitHub returned a non-JSON response (${res.status})`);
  }
  if (!res.ok && typeof json.error !== 'string') {
    throw new Error(`GitHub request failed (${res.status})`);
  }
  return json;
}

function describeGithubError(json: Record<string, unknown>): string {
  const code = String(json.error);
  if (code === 'device_flow_disabled') {
    return 'Device flow is not enabled on the configured GitHub OAuth App.';
  }
  if (code === 'incorrect_client_credentials') {
    return 'The configured GitHub OAuth App client ID is not valid.';
  }
  const desc = typeof json.error_description === 'string' ? `: ${json.error_description}` : '';
  return `GitHub device sign-in failed (${code})${desc}`;
}

export async function requestDeviceCode(opts: {
  clientId: string;
  scopes?: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<DeviceCodeGrant> {
  const scopes = opts.scopes ?? DEFAULT_OAUTH_SCOPES;
  const json = await postForm(
    DEVICE_CODE_URL,
    { client_id: opts.clientId, scope: scopes.join(' ') },
    opts.fetchImpl ?? fetch,
  );
  if (typeof json.error === 'string') throw new Error(describeGithubError(json));
  const { device_code, user_code, verification_uri, expires_in, interval } = json;
  if (
    typeof device_code !== 'string' ||
    typeof user_code !== 'string' ||
    typeof verification_uri !== 'string'
  ) {
    throw new Error('GitHub device code response was missing fields');
  }
  return {
    deviceCode: device_code,
    userCode: user_code,
    verificationUri: verification_uri,
    expiresInSec: typeof expires_in === 'number' && expires_in > 0 ? expires_in : 900,
    intervalSec: typeof interval === 'number' && interval > 0 ? interval : 5,
  };
}

export async function pollDeviceToken(opts: {
  clientId: string;
  deviceCode: string;
  fetchImpl?: typeof fetch;
}): Promise<DevicePollResult> {
  const json = await postForm(
    ACCESS_TOKEN_URL,
    { client_id: opts.clientId, device_code: opts.deviceCode, grant_type: DEVICE_GRANT_TYPE },
    opts.fetchImpl ?? fetch,
  );
  if (typeof json.access_token === 'string' && json.access_token) {
    return { kind: 'token', token: json as unknown as GitHubTokenResponse };
  }
  switch (json.error) {
    case 'authorization_pending':
      return { kind: 'pending' };
    case 'slow_down':
      return {
        kind: 'slow_down',
        intervalSec: typeof json.interval === 'number' ? json.interval : null,
      };
    case 'expired_token':
      return { kind: 'expired' };
    case 'access_denied':
      return { kind: 'denied' };
    default:
      throw new Error(describeGithubError(json));
  }
}

/**
 * A device sign-in attempt, reserved synchronously before the first await so
 * its order and baseline reflect when the person clicked, not when GitHub
 * answered.
 */
export interface DeviceAttempt {
  userId: string;
  /** Per-user attempt number; only the newest attempt may store a token. */
  seq: number;
  /** The user's connection generation when the attempt began. */
  startGeneration: number;
}

/** A device flow waiting for the person to approve it on github.com. */
export interface PendingDeviceFlow extends DeviceAttempt {
  id: string;
  clientId: string;
  deviceCode: string;
  intervalSec: number;
  expiresAtMs: number;
  nextPollAtMs: number;
  /** True while a token exchange with GitHub is awaiting; one at a time per flow. */
  inFlight: boolean;
  /** Cancelled by the person; kept until expiry so polls get `superseded`. */
  cancelled: boolean;
}

const pendingFlows = new Map<string, PendingDeviceFlow>();
const latestAttempt = new Map<string, number>();

function pruneExpired(now: number): void {
  for (const [id, flow] of pendingFlows) {
    if (flow.expiresAtMs <= now) pendingFlows.delete(id);
  }
}

/**
 * Begin a sign-in attempt. Call before awaiting GitHub: from this moment any
 * older attempt of the same user is stale, and a connect or disconnect after
 * this moment makes this one stale.
 */
export function reserveDeviceAttempt(userId: string): DeviceAttempt {
  const seq = (latestAttempt.get(userId) ?? 0) + 1;
  latestAttempt.set(userId, seq);
  return { userId, seq, startGeneration: connectionGeneration(userId) };
}

/** Whether an attempt is still the user's newest and nothing changed since it began. */
export function isAttemptCurrent(attempt: DeviceAttempt): boolean {
  return (
    latestAttempt.get(attempt.userId) === attempt.seq &&
    connectionGeneration(attempt.userId) === attempt.startGeneration
  );
}

/**
 * Register the device code GitHub issued for an attempt. Returns null when
 * the attempt went stale while GitHub answered; the caller must not show
 * that code.
 */
export function registerPendingFlow(
  args: { attempt: DeviceAttempt; clientId: string; grant: DeviceCodeGrant },
  now = Date.now(),
): PendingDeviceFlow | null {
  if (!isAttemptCurrent(args.attempt)) return null;
  pruneExpired(now);
  // Drop the oldest entries rather than grow without bound.
  while (pendingFlows.size >= MAX_PENDING_FLOWS) {
    const oldest = pendingFlows.keys().next().value;
    if (oldest === undefined) break;
    pendingFlows.delete(oldest);
  }
  const flow: PendingDeviceFlow = {
    ...args.attempt,
    id: randomUUID(),
    clientId: args.clientId,
    deviceCode: args.grant.deviceCode,
    intervalSec: args.grant.intervalSec,
    expiresAtMs: now + args.grant.expiresInSec * 1000,
    nextPollAtMs: now + args.grant.intervalSec * 1000,
    inFlight: false,
    cancelled: false,
  };
  pendingFlows.set(flow.id, flow);
  return flow;
}

/** Only the user who started a flow can poll it. */
export function getPendingFlow(
  id: string,
  userId: string,
  now = Date.now(),
): PendingDeviceFlow | null {
  const flow = pendingFlows.get(id);
  if (!flow || flow.userId !== userId) return null;
  if (flow.expiresAtMs <= now) {
    pendingFlows.delete(id);
    return null;
  }
  return flow;
}

export function deletePendingFlow(id: string): void {
  pendingFlows.delete(id);
}

/** Cancel a flow the user started. Idempotent. */
export function cancelPendingFlow(id: string, userId: string): void {
  const flow = pendingFlows.get(id);
  if (flow && flow.userId === userId) flow.cancelled = true;
}

/**
 * Whether a flow may still store its token: registered, not cancelled,
 * unexpired, still the user's newest attempt, and no connect or disconnect
 * since the attempt began. The store write is also conditional on that
 * generation (see upsertGithubConnection's `ifGeneration`).
 */
export function isFlowCurrent(flow: PendingDeviceFlow, now = Date.now()): boolean {
  return (
    pendingFlows.get(flow.id) === flow &&
    !flow.cancelled &&
    flow.expiresAtMs > now &&
    isAttemptCurrent(flow)
  );
}

export function noteSlowDown(flow: PendingDeviceFlow, intervalSec: number | null): void {
  flow.intervalSec =
    intervalSec && intervalSec > flow.intervalSec
      ? intervalSec
      : flow.intervalSec + SLOW_DOWN_STEP_SEC;
}

export function _resetPendingFlowsForTest(): void {
  pendingFlows.clear();
  latestAttempt.clear();
}

type ExecFileFn = (
  file: string,
  args: string[],
  opts: { timeout: number },
  cb: (err: Error | null, stdout: string) => void,
) => void;

/**
 * The token of the machine's `gh auth` login for github.com, or null when gh
 * is missing or signed out. Callers must restrict this to the local server.
 */
export function readGhCliToken(
  execFileImpl: ExecFileFn = execFile as ExecFileFn,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        'gh',
        ['auth', 'token', '--hostname', 'github.com'],
        { timeout: 5000 },
        (err, stdout) => {
          const token = typeof stdout === 'string' ? stdout.trim() : '';
          resolve(err || !token ? null : token);
        },
      );
    } catch {
      resolve(null);
    }
  });
}
