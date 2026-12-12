/**
 * Client side of GitHub device-flow sign-in, shared by web and mobile. The
 * server does the GitHub calls and rate limiting; this only waits for the
 * person to approve and stops on approval, refusal, expiry, or cancel.
 */

export interface GithubDeviceStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GithubDevicePollResponse {
  status: 'pending' | 'connected' | 'expired' | 'denied' | 'superseded';
  login?: string;
  interval?: number;
}

export type GithubDeviceOutcome =
  | { status: 'connected'; login: string }
  | { status: 'expired' | 'denied' | 'cancelled' };

const MIN_INTERVAL_SEC = 1;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export async function waitForGithubDeviceApproval(opts: {
  start: GithubDeviceStart;
  poll: (flowId: string) => Promise<GithubDevicePollResponse>;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<GithubDeviceOutcome> {
  const sleep = opts.sleep ?? defaultSleep;
  let intervalSec = Math.max(opts.start.interval, MIN_INTERVAL_SEC);
  for (;;) {
    await sleep(intervalSec * 1000, opts.signal);
    if (opts.signal?.aborted) return { status: 'cancelled' };
    const res = await opts.poll(opts.start.flowId);
    if (opts.signal?.aborted) return { status: 'cancelled' };
    if (res.status === 'connected') return { status: 'connected', login: res.login ?? '' };
    if (res.status === 'expired' || res.status === 'denied') return { status: res.status };
    if (res.status === 'superseded') return { status: 'cancelled' };
    if (typeof res.interval === 'number' && res.interval > 0) {
      intervalSec = Math.max(res.interval, MIN_INTERVAL_SEC);
    }
  }
}

/** Message for a sign-in that ended without connecting. */
export function githubDeviceOutcomeMessage(outcome: GithubDeviceOutcome): string | null {
  if (outcome.status === 'denied') return 'GitHub sign-in was cancelled on GitHub.';
  if (outcome.status === 'expired') return 'The code expired. Start the sign-in again.';
  return null;
}
