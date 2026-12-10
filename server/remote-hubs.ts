/**
 * Remote Hubs the local desktop server can call as the user.
 *
 * Electron main owns the credentials (personal `ahub_` keys encrypted with
 * safeStorage). This module asks main for them over the fork IPC channel;
 * it never reads the keystore and never writes a key to disk or the DB.
 * Outside Electron there is no channel, so everything reports unavailable.
 *
 * Callers that need a key for a request use `remoteHubFetch`, which holds the
 * key only for that request and marks the Hub signed out when the remote
 * answers 401/403.
 */
import { randomUUID } from 'node:crypto';
import { isLocalBundledServer } from './local-mode.js';
import {
  AUTH_CODE_INVALID_SESSION,
  AUTH_CODE_NO_ACTIVE_ORG_MEMBERSHIP,
} from '../shared/utils/authErrorCodes.js';

export const REMOTE_HUB_BRIDGE_REQUEST = 'agenthub:remote-hubs:request';
export const REMOTE_HUB_BRIDGE_RESPONSE = 'agenthub:remote-hubs:response';

/** Bridge deadline for ops where Electron main calls the remote Hub. */
export const REMOTE_HUB_NETWORK_OP_TIMEOUT_MS = 120_000;
const NETWORK_OPS = new Set(['addManual', 'addReuse', 'verify', 'remove']);
/**
 * Ops that wait for the person in the desktop app: a dialog, or signing in on
 * the Hub's login page. Main gives up on the login window before this, so it
 * never stores a key after we stopped waiting.
 */
export const REMOTE_HUB_PERSON_OP_TIMEOUT_MS = 10 * 60_000;
const PERSON_OPS = new Set(['confirmDevServerCommand', 'addLogin']);

export type RemoteHubStatus = 'ok' | 'signed_out' | 'unreachable';

export interface RemoteHub {
  id: string;
  url: string;
  label: string;
  keyId: string | null;
  keyPrefix: string;
  mintedByUs: boolean;
  user: { id: string; email: string | null; username: string | null } | null;
  addedAt: string;
  lastVerifiedAt: string | null;
  status: RemoteHubStatus;
  statusMessage: string | null;
  /** The desktop runner opt-in and connection state, set by Electron main. */
  runner?: {
    allowed: boolean;
    state: 'off' | 'connecting' | 'connected' | 'retrying' | 'stopped';
    message: string | null;
  };
}

export interface ReuseCandidate {
  url: string;
  kind: 'session' | 'api_key';
}

export type RemoteRevokeOutcome =
  | { status: 'revoked' }
  | { status: 'skipped' }
  | { status: 'failed'; message: string };

export class RemoteHubBridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The IPC surface of the current process (a fork child of Electron). */
export interface IpcProcess {
  send?(msg: { type: string; id: string; op: string; args: unknown }): boolean;
  connected?: boolean;
  on(event: 'message', listener: (msg: unknown) => void): unknown;
}

export interface RemoteHubBridge {
  available(): boolean;
  request<T>(op: string, args?: Record<string, unknown>): Promise<T>;
}

export function createRemoteHubBridge(
  proc: IpcProcess = process as unknown as IpcProcess,
  opts: { timeoutMs?: number; networkTimeoutMs?: number; isLocal?: () => boolean } = {},
): RemoteHubBridge {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  // Ops where main calls the Hub run several 10s requests in a row (addReuse:
  // mint, health, authed probe, /api/auth/me, then a cleanup revoke on
  // failure, about 50s at worst). The deadline must outlast that, or main
  // could commit a key after we already answered 504.
  const networkTimeoutMs = opts.networkTimeoutMs ?? REMOTE_HUB_NETWORK_OP_TIMEOUT_MS;
  // ELECTRON=1 is set by the desktop shell; other forked parents (test
  // workers, process managers) also give us process.send but are not main.
  const isLocal = opts.isLocal ?? (() => isLocalBundledServer() && process.env.ELECTRON === '1');
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  let listening = false;

  function listen() {
    if (listening) return;
    listening = true;
    proc.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const m = msg as {
        type?: unknown;
        id?: unknown;
        ok?: unknown;
        result?: unknown;
        error?: { code?: unknown; message?: unknown };
      };
      if (m.type !== REMOTE_HUB_BRIDGE_RESPONSE || typeof m.id !== 'string') return;
      const entry = pending.get(m.id);
      if (!entry) return;
      pending.delete(m.id);
      clearTimeout(entry.timer);
      if (m.ok) entry.resolve(m.result);
      else
        entry.reject(
          new RemoteHubBridgeError(
            typeof m.error?.code === 'string' ? m.error.code : 'internal',
            typeof m.error?.message === 'string' ? m.error.message : 'Remote Hub request failed',
          ),
        );
    });
  }

  function available() {
    return isLocal() && typeof proc.send === 'function' && proc.connected !== false;
  }

  function request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const deadline = PERSON_OPS.has(op)
      ? REMOTE_HUB_PERSON_OP_TIMEOUT_MS
      : NETWORK_OPS.has(op)
        ? networkTimeoutMs
        : timeoutMs;
    if (!available()) {
      return Promise.reject(
        new RemoteHubBridgeError(
          'unavailable',
          'Remote Hubs are only available in the desktop app.',
        ),
      );
    }
    listen();
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RemoteHubBridgeError('timeout', 'The desktop app did not answer in time.'));
      }, deadline);
      timer.unref?.();
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        proc.send!({ type: REMOTE_HUB_BRIDGE_REQUEST, id, op, args });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(
          new RemoteHubBridgeError('unavailable', (err as Error)?.message || 'IPC send failed'),
        );
      }
    });
  }

  return { available, request };
}

let bridge: RemoteHubBridge = createRemoteHubBridge();
let changedNotifier: (() => void) | null = null;

/** Test seam: swap the bridge. Returns the previous one. */
export function setRemoteHubBridge(next: RemoteHubBridge): RemoteHubBridge {
  const prev = bridge;
  bridge = next;
  return prev;
}

export function getRemoteHubBridge(): RemoteHubBridge {
  return bridge;
}

/** Called when a Hub's status changes outside a settings request (e.g. signed out). */
export function setRemoteHubsChangedNotifier(fn: (() => void) | null): void {
  changedNotifier = fn;
}

export function notifyRemoteHubsChanged(): void {
  try {
    changedNotifier?.();
  } catch {}
}

export function remoteHubsAvailable(): boolean {
  return bridge.available();
}

/** Remote Hubs with metadata only; never includes keys. */
export async function listRemoteHubs(): Promise<RemoteHub[]> {
  if (!bridge.available()) return [];
  return bridge.request<RemoteHub[]>('list');
}

export interface RunnerMachine {
  machineId: string;
  machineName: string;
}

/**
 * This computer's desktop runner identity for a Hub, from Electron main's
 * runner settings. Null outside the desktop app, or when local sessions from
 * that Hub are turned off here.
 */
export async function getRunnerMachine(url: string): Promise<RunnerMachine | null> {
  if (!bridge.available()) return null;
  let result: RunnerMachine | null;
  try {
    result = await bridge.request<RunnerMachine | null>('runnerMachine', { url });
  } catch (err) {
    // A desktop app that predates the op: its runner cannot be named.
    if (err instanceof RemoteHubBridgeError && err.code === 'invalid_request') return null;
    throw err;
  }
  if (!result || typeof result.machineId !== 'string' || !result.machineId) return null;
  return {
    machineId: result.machineId,
    machineName: typeof result.machineName === 'string' ? result.machineName : '',
  };
}

/** The personal key for a Hub. Hold it only as long as the request needs it. */
export async function getRemoteHubKey(url: string): Promise<string> {
  return (await getRemoteHubCredential(url)).key;
}

/** The key plus the id of the record it came from (for `markRemoteHubSignedOut`). */
export async function getRemoteHubCredential(
  url: string,
): Promise<{ hubId?: string; key: string }> {
  return bridge.request<{ url: string; hubId?: string; key: string }>('getKey', { url });
}

/**
 * Flag a Hub after it rejected its key. Pass the `hubId` the key came from so
 * a record replaced in the meantime is not flagged for the old key.
 */
export async function markRemoteHubSignedOut(
  url: string,
  message?: string,
  hubId?: string,
): Promise<void> {
  await bridge.request('markSignedOut', { url, message, ...(hubId ? { hubId } : {}) });
  notifyRemoteHubsChanged();
}

/**
 * Call a remote Hub as the user. `path` is appended to the Hub base URL.
 * A 401/403 marks the Hub signed out so the next use reports it.
 */
export async function remoteHubFetch(
  hubUrl: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return (await remoteHubFetchAs(hubUrl, path, init, fetchImpl)).res;
}

/** `remoteHubFetch`, plus the id of the saved sign-in whose key was sent. */
export async function remoteHubFetchAs(
  hubUrl: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ res: Response; hubId?: string }> {
  const base = hubUrl.replace(/\/+$/, '');
  const { key, hubId } = await getRemoteHubCredential(base);
  const headers = new Headers(init.headers);
  headers.set('X-API-Key', key);
  const res = await fetchImpl(`${base}${path.startsWith('/') ? path : `/${path}`}`, {
    ...init,
    headers,
    // Never follow a redirect: it would carry the key to wherever the Hub
    // points. Callers that pass redirects on ask for 'manual' and get the 3xx.
    redirect: init.redirect === 'manual' ? 'manual' : 'error',
  });
  if (await remoteKeyRejected(res)) {
    await markRemoteHubSignedOut(
      base,
      `The Hub answered HTTP ${res.status} to the saved key.`,
      hubId,
    ).catch(() => {});
  }
  return { res, hubId };
}

/**
 * True when the key of sign-in `hubId` has since been replaced by a new
 * sign-in to the Hub, so a rejection of it says nothing about the Hub now.
 * False when unsure (no id, or no usable sign-in now).
 */
export async function remoteHubCredentialSuperseded(
  url: string,
  hubId: string | undefined,
): Promise<boolean> {
  if (!hubId) return false;
  try {
    const current = await getRemoteHubCredential(url.replace(/\/+$/, ''));
    return !!current.hubId && current.hubId !== hubId;
  } catch {
    return false;
  }
}

/**
 * True when a remote answer means the saved key itself is dead. A 403 can also
 * mean "not allowed on this resource"; only the auth middleware's dead-key
 * codes count. Reads a clone, so the body stays available to the caller.
 */
export async function remoteKeyRejected(res: Response): Promise<boolean> {
  if (res.status === 401) return true;
  if (res.status !== 403) return false;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return (
    body?.code === AUTH_CODE_INVALID_SESSION || body?.code === AUTH_CODE_NO_ACTIVE_ORG_MEMBERSHIP
  );
}

/**
 * Ask the person at this computer whether a Hub's dev server command may run
 * for a linked project. False when the desktop app cannot ask.
 */
export async function confirmDevServerCommand(args: {
  hubUrl: string;
  projectId: string;
  command: string;
  /** The folder it runs in, relative to the linked folder. */
  cwd: string;
  droppedEnv: string[];
}): Promise<boolean> {
  if (!bridge.available()) return false;
  return (await bridge.request<unknown>('confirmDevServerCommand', args)) === true;
}
