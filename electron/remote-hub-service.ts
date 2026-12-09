/**
 * Remote Hub sign-in for the local server, run in the Electron main process.
 *
 * The local server never reads the keystore. It asks main over the fork IPC
 * channel (see `handleRemoteHubBridgeMessage`), and main does the network
 * checks so credentials Electron already holds for remote mode (the JWT in
 * auth-token.json, API keys in connection.json / remote-orgs.json) never
 * leave this process. Only the personal `ahub_` key that a request needs is
 * handed to the server, via `getKey`.
 *
 * Trust is one way: the laptop calls the Hub with the user's personal key.
 * The Hub's global break-glass key is never accepted.
 */
import { probeRemoteConnection, normalizeRemoteBase } from './remote-connection-probe.js';
import {
  isAuthRecordUnexpired,
  urlOrigin,
  type RemoteConnection,
  type ScopedAuthRecord,
} from './remote-auth-scope.js';
import {
  KeystoreUnavailableError,
  type RemoteHubKeystore,
  type RemoteHubRecord,
  type RemoteHubStatus,
  type RemoteHubUser,
} from './remote-hub-keystore.js';

export const REMOTE_HUB_BRIDGE_REQUEST = 'agenthub:remote-hubs:request';
export const REMOTE_HUB_BRIDGE_RESPONSE = 'agenthub:remote-hubs:response';

export const PERSONAL_KEY_PREFIX = 'ahub_';

/** How long a finished login waits for another op on the same Hub to end. */
const LOGIN_BUSY_WAIT_MS = 60_000;

export type RemoteHubErrorCode =
  | 'invalid_url'
  | 'invalid_request'
  | 'not_personal_key'
  | 'signed_out'
  | 'unreachable'
  | 'keystore_unavailable'
  | 'unknown_hub'
  | 'no_reusable_sign_in'
  | 'mint_failed'
  | 'busy'
  | 'cancelled'
  | 'timeout'
  | 'unavailable';

export class RemoteHubError extends Error {
  constructor(
    readonly code: RemoteHubErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface ReuseSources {
  connection: RemoteConnection | null;
  authRecord: ScopedAuthRecord | null;
  savedServers: Array<{ remote_url?: unknown; api_key?: unknown; [k: string]: unknown }>;
}

export interface ReuseCandidate {
  url: string;
  /** `session`: mint a dedicated key with the saved sign-in. `api_key`: reuse a saved personal key. */
  kind: 'session' | 'api_key';
}

interface ReuseSecret extends ReuseCandidate {
  secret: string;
}

/**
 * Every saved credential, the unexpired JWT of a Hub first, then its saved
 * personal keys. A Hub can have several: when the Hub rejects one (a JWT
 * revoked on the server), the next is tried.
 */
function reuseSecrets(sources: ReuseSources, now: number): ReuseSecret[] {
  const out: ReuseSecret[] = [];
  const seen = new Set<string>();
  const push = (c: ReuseSecret) => {
    const key = `${c.url}\n${c.secret}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  const auth = sources.authRecord;
  const conn = sources.connection;
  const connBase = normalizeRemoteBase(conn?.remoteUrl);

  if (isAuthRecordUnexpired(auth, now) && auth.origin) {
    // Prefer the configured URL when it belongs to the issuing origin, so a
    // Hub served under a path prefix keeps the prefix.
    const url = connBase && urlOrigin(connBase) === auth.origin ? connBase : auth.origin;
    const base = normalizeRemoteBase(url);
    if (base) push({ url: base, kind: 'session', secret: auth.token });
  }

  const keyed: Array<[unknown, unknown]> = [[conn?.remoteUrl, conn?.apiKey]];
  for (const s of sources.savedServers ?? []) keyed.push([s?.remote_url, s?.api_key]);
  for (const [rawUrl, rawKey] of keyed) {
    const base = normalizeRemoteBase(rawUrl);
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!base || !key.startsWith(PERSONAL_KEY_PREFIX)) continue;
    push({ url: base, kind: 'api_key', secret: key });
  }
  return out;
}

/** Hubs this app can sign in to with credentials it already holds. No secrets. */
export function listReuseCandidates(sources: ReuseSources, now = Date.now()): ReuseCandidate[] {
  const byUrl = new Map<string, ReuseCandidate>();
  for (const { url, kind } of reuseSecrets(sources, now)) {
    if (!byUrl.has(url)) byUrl.set(url, { url, kind });
  }
  return [...byUrl.values()];
}

type VerifyResult =
  | { ok: true; user: RemoteHubUser }
  | { ok: false; status: RemoteHubStatus; code: RemoteHubErrorCode; message: string };

function authFailure(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * Check a personal key against a Hub: the connection probe (health, then an
 * authed request), then `/api/auth/me` so we can show who the key belongs to.
 */
export async function verifyHubKey(
  url: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<VerifyResult> {
  if (!key.startsWith(PERSONAL_KEY_PREFIX)) {
    return {
      ok: false,
      status: 'signed_out',
      code: 'not_personal_key',
      message:
        'Use a personal API key (it starts with ahub_). Create one in the Hub under Account.',
    };
  }
  const probe = await probeRemoteConnection(url, key, fetchImpl, timeoutMs);
  if ('error' in probe) {
    return {
      ok: false,
      status: 'unreachable',
      code: probe.error === 'invalid-url' ? 'invalid_url' : 'unreachable',
      message: probe.error === 'timeout' ? 'The Hub did not answer in time.' : probe.message,
    };
  }
  if (probe.health.status < 200 || probe.health.status >= 300 || !probe.health.data) {
    return {
      ok: false,
      status: 'unreachable',
      code: 'unreachable',
      message: `The Hub health check failed (HTTP ${probe.health.status}).`,
    };
  }
  if (probe.auth && authFailure(probe.auth.status)) {
    return {
      ok: false,
      status: 'signed_out',
      code: 'signed_out',
      message: 'The Hub rejected this key. It may have been revoked.',
    };
  }

  const base = normalizeRemoteBase(url) as string;
  try {
    const res = await fetchImpl(`${base}/api/auth/me`, {
      headers: { Accept: 'application/json', 'X-API-Key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (authFailure(res.status)) {
      return {
        ok: false,
        status: 'signed_out',
        code: 'signed_out',
        message: 'The Hub rejected this key. It may have been revoked.',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: 'unreachable',
        code: 'unreachable',
        message: `The Hub could not identify the key (HTTP ${res.status}).`,
      };
    }
    const body = (await res.json()) as {
      user?: { id?: unknown; email?: unknown; username?: unknown } | null;
    };
    const u = body?.user;
    if (!u || typeof u.id !== 'string' || !u.id) {
      return {
        ok: false,
        status: 'signed_out',
        code: 'not_personal_key',
        message: 'This key does not belong to a Hub user. Use a personal API key.',
      };
    }
    return {
      ok: true,
      user: {
        id: u.id,
        email: typeof u.email === 'string' ? u.email : null,
        username: typeof u.username === 'string' ? u.username : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 'unreachable',
      code: 'unreachable',
      message: (err as Error)?.message || 'network error',
    };
  }
}

export interface RemoteHubServiceDeps {
  keystore: RemoteHubKeystore;
  reuseSources: () => ReuseSources;
  hostname: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /**
   * Show the Hub's own login page and resolve with the JWT it saves. Rejects
   * with a `code` of `cancelled`, `timeout`, `busy` or `unavailable`.
   */
  openLogin?: (url: string) => Promise<string>;
}

export type RemoteRevokeOutcome =
  | { status: 'revoked' }
  | { status: 'skipped' }
  | { status: 'failed'; message: string };

export interface AddResult {
  hub: RemoteHubRecord;
  /** Revocation of a different key this app minted that the new one replaced. */
  replacedKeyRevoke: RemoteRevokeOutcome;
}

export function createRemoteHubService(deps: RemoteHubServiceDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  function requireBase(raw: unknown): string {
    const base = normalizeRemoteBase(raw);
    if (!base) throw new RemoteHubError('invalid_url', 'Enter a valid http(s) Hub URL.');
    return base;
  }

  // Hub URLs with a mutating op in flight. Ops on one Hub await the network
  // between reading and writing its record, so two of them interleaving can
  // revoke a key another op just saved or write to a record that was
  // replaced. A second op is refused rather than queued: queued chains could
  // outlast the local server's bridge deadline and commit after it gave up.
  const inFlight = new Set<string>();

  async function exclusive<T>(url: string, fn: () => Promise<T>): Promise<T> {
    if (inFlight.has(url)) {
      throw new RemoteHubError(
        'busy',
        'Another change to this Hub is still running. Try again in a moment.',
      );
    }
    inFlight.add(url);
    try {
      return await fn();
    } finally {
      inFlight.delete(url);
    }
  }

  function requireStatus(hub: RemoteHubRecord | null): RemoteHubRecord {
    if (!hub) throw new RemoteHubError('unknown_hub', 'This Hub was removed or replaced.');
    return hub;
  }

  function requireHub(id: unknown): RemoteHubRecord {
    const hub = typeof id === 'string' && id ? deps.keystore.find(id) : null;
    if (!hub) throw new RemoteHubError('unknown_hub', 'No remote Hub with that id or URL.');
    return hub;
  }

  /**
   * Every place a key this app minted stops being stored locally goes
   * through here: revoke it with its own plaintext, wait for the answer, and
   * hand the outcome back so the caller can tell the user.
   */
  async function discardMintedKey(
    url: string,
    key: string | null,
    keyId: string,
  ): Promise<RemoteRevokeOutcome> {
    if (!key) {
      return {
        status: 'failed',
        message:
          'The saved key could not be read, so it was not revoked. Revoke it on the Hub under Settings, Account, API Keys.',
      };
    }
    return revokeRemote(url, key, keyId);
  }

  function withCleanupNote(err: unknown, cleanup: RemoteRevokeOutcome): unknown {
    if (cleanup.status !== 'failed') return err;
    const code = err instanceof RemoteHubError ? err.code : 'keystore_unavailable';
    return new RemoteHubError(
      code,
      `${(err as Error)?.message || 'Could not save the key.'} The key created on the Hub could not be revoked (${cleanup.message}); revoke "Agent Hub desktop (${deps.hostname()})" there under Settings, Account, API Keys.`,
    );
  }

  /**
   * Save a verified key for `url`. When it replaces a different key this app
   * minted, the old key is revoked after the new one is safely stored, using
   * the old key's own plaintext (the new key may belong to another user).
   */
  async function store(
    url: string,
    key: string,
    user: RemoteHubUser,
    opts: { label?: string; keyId?: string | null; mintedByUs?: boolean },
  ): Promise<AddResult> {
    const previous = deps.keystore.find(url);
    let previousKey: string | null = null;
    try {
      previousKey = previous ? deps.keystore.getKey(previous.id) : null;
    } catch {
      previousKey = null;
    }
    // Re-adding the key that is already stored keeps what we know about it
    // (a minted key stays ours, so Remove can still revoke it).
    const sameKey = previousKey === key;
    const ownership =
      sameKey && previous && !opts.mintedByUs
        ? { keyId: previous.keyId, mintedByUs: previous.mintedByUs }
        : {};
    let hub: RemoteHubRecord;
    try {
      hub = deps.keystore.add({ url, key, user, ...opts, ...ownership }).hub;
    } catch (err) {
      if (err instanceof KeystoreUnavailableError) {
        throw new RemoteHubError('keystore_unavailable', err.message);
      }
      throw err;
    }
    const replacedKeyRevoke: RemoteRevokeOutcome =
      !sameKey && previous?.mintedByUs && previous.keyId
        ? await discardMintedKey(url, previousKey, previous.keyId)
        : { status: 'skipped' };
    return { hub, replacedKeyRevoke };
  }

  async function addManual(args: { url: unknown; apiKey: unknown; label?: unknown }) {
    const url = requireBase(args.url);
    return exclusive(url, () => addManualLocked(url, args));
  }

  async function addManualLocked(
    url: string,
    args: { apiKey: unknown; label?: unknown },
  ): Promise<AddResult> {
    const key = typeof args.apiKey === 'string' ? args.apiKey.trim() : '';
    if (!key) throw new RemoteHubError('invalid_request', 'Paste a personal API key.');
    const result = await verifyHubKey(url, key, fetchImpl, timeoutMs);
    if (!result.ok) throw new RemoteHubError(result.code, result.message);
    return store(url, key, result.user, {
      label: typeof args.label === 'string' ? args.label : undefined,
    });
  }

  async function mintKey(url: string, jwt: string): Promise<{ id: string; token: string }> {
    let res: Response;
    try {
      res = await fetchImpl(`${url}/api/auth/keys`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ name: `Agent Hub desktop (${deps.hostname()})`.slice(0, 100) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new RemoteHubError('unreachable', (err as Error)?.message || 'network error');
    }
    if (authFailure(res.status)) {
      throw new RemoteHubError(
        'signed_out',
        'Your saved sign-in for this Hub has expired. Sign in to it again, or paste a personal API key.',
      );
    }
    const body = (await res.json().catch(() => null)) as {
      id?: unknown;
      token?: unknown;
      error?: unknown;
    } | null;
    if (!res.ok || typeof body?.id !== 'string' || typeof body?.token !== 'string') {
      const detail = typeof body?.error === 'string' ? `: ${body.error}` : '';
      throw new RemoteHubError(
        'mint_failed',
        `The Hub did not create a key (HTTP ${res.status})${detail}.`,
      );
    }
    return { id: body.id, token: body.token };
  }

  async function addReuse(args: { url: unknown; label?: unknown }) {
    const url = requireBase(args.url);
    return exclusive(url, () => addReuseLocked(url, args));
  }

  async function addReuseLocked(url: string, args: { label?: unknown }): Promise<AddResult> {
    const candidates = reuseSecrets(deps.reuseSources(), now()).filter((c) => c.url === url);
    if (candidates.length === 0) {
      throw new RemoteHubError(
        'no_reusable_sign_in',
        'This app has no saved sign-in for that Hub. Paste a personal API key instead.',
      );
    }
    const label = typeof args.label === 'string' ? args.label : undefined;
    let rejected: unknown = null;
    for (const candidate of candidates) {
      try {
        if (candidate.kind === 'api_key') {
          const result = await verifyHubKey(url, candidate.secret, fetchImpl, timeoutMs);
          if (!result.ok) throw new RemoteHubError(result.code, result.message);
          return await store(url, candidate.secret, result.user, { label });
        }
        return await addMinted(url, candidate.secret, label);
      } catch (err) {
        // The Hub refused this credential: the next saved one may still work.
        // Anything else (unreachable, keystore) is about the Hub or this app.
        const code = err instanceof RemoteHubError ? err.code : '';
        if (code !== 'signed_out' && code !== 'not_personal_key') throw err;
        rejected = err;
      }
    }
    throw rejected;
  }

  /**
   * Mint a dedicated key with a JWT, verify it and store it. The JWT is used
   * for the mint request only and dropped with this call.
   */
  async function addMinted(url: string, jwt: string, label?: string): Promise<AddResult> {
    const minted = await mintKey(url, jwt);
    const result = await verifyHubKey(url, minted.token, fetchImpl, timeoutMs);
    if (!result.ok) {
      const err = new RemoteHubError(result.code, result.message);
      throw withCleanupNote(err, await discardMintedKey(url, minted.token, minted.id));
    }
    try {
      return await store(url, minted.token, result.user, {
        label,
        keyId: minted.id,
        mintedByUs: true,
      });
    } catch (err) {
      // Nothing local points at the new key, so Remove could never revoke it.
      throw withCleanupNote(err, await discardMintedKey(url, minted.token, minted.id));
    }
  }

  const LOGIN_ERROR_CODES = new Set<RemoteHubErrorCode>([
    'cancelled',
    'timeout',
    'busy',
    'invalid_url',
    'unavailable',
  ]);

  /**
   * Sign in through the Hub's login page. The login itself runs outside the
   * per-Hub guard (it can take minutes, and a re-verify must not be refused
   * meanwhile); the mint and store take the guard like any other add.
   */
  async function addLogin(args: { url: unknown; label?: unknown }): Promise<AddResult> {
    const url = requireBase(args.url);
    if (!deps.openLogin) {
      throw new RemoteHubError('unavailable', 'Signing in needs the Agent Hub desktop app.');
    }
    let jwt: string;
    try {
      jwt = await deps.openLogin(url);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      throw new RemoteHubError(
        typeof code === 'string' && LOGIN_ERROR_CODES.has(code as RemoteHubErrorCode)
          ? (code as RemoteHubErrorCode)
          : 'unavailable',
        (err as Error)?.message || 'The sign-in window failed.',
      );
    }
    const label = typeof args.label === 'string' ? args.label : undefined;
    // The person just signed in, so wait out a short op (a runner re-verify)
    // on this Hub rather than throw the login away with `busy`.
    const waitUntil = now() + LOGIN_BUSY_WAIT_MS;
    while (inFlight.has(url) && now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return exclusive(url, () => addMinted(url, jwt, label));
  }

  async function verify(args: { id: unknown }) {
    const hub = requireHub(args.id);
    return exclusive(hub.url, async () => {
      // Re-read under the guard: the id may have been replaced meanwhile.
      const current = requireHub(hub.id);
      let key: string | null;
      try {
        key = deps.keystore.getKey(current.id);
      } catch (err) {
        if (err instanceof KeystoreUnavailableError) {
          throw new RemoteHubError('keystore_unavailable', err.message);
        }
        throw err;
      }
      if (!key) {
        return requireStatus(
          deps.keystore.setStatus(current.id, 'signed_out', {
            message: 'The saved key is missing. Remove this Hub and add it again.',
          }),
        );
      }
      const result = await verifyHubKey(current.url, key, fetchImpl, timeoutMs);
      return requireStatus(
        result.ok
          ? deps.keystore.setStatus(current.id, 'ok', { verified: true, user: result.user })
          : deps.keystore.setStatus(current.id, result.status, { message: result.message }),
      );
    });
  }

  async function revokeRemote(
    url: string,
    key: string,
    keyId: string,
  ): Promise<RemoteRevokeOutcome> {
    try {
      const res = await fetchImpl(`${url}/api/auth/keys/${encodeURIComponent(keyId)}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json', 'X-API-Key': key },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { status: 'revoked' };
      if (authFailure(res.status) || res.status === 404) {
        return {
          status: 'failed',
          message: 'The Hub no longer accepts this key; it may already be revoked.',
        };
      }
      return { status: 'failed', message: `The Hub answered HTTP ${res.status}.` };
    } catch (err) {
      return { status: 'failed', message: (err as Error)?.message || 'network error' };
    }
  }

  async function remove(args: { id: unknown }) {
    const found = requireHub(args.id);
    return exclusive(found.url, async () => {
      const hub = requireHub(found.id);
      let remoteRevoke: RemoteRevokeOutcome = { status: 'skipped' };
      if (hub.mintedByUs && hub.keyId) {
        let key: string | null = null;
        try {
          key = deps.keystore.getKey(hub.id);
        } catch {
          key = null;
        }
        remoteRevoke = await discardMintedKey(hub.url, key, hub.keyId);
      }
      deps.keystore.remove(hub.id);
      return { hub, remoteRevoke };
    });
  }

  function getKey(args: { url: unknown }) {
    const base = normalizeRemoteBase(args.url);
    const hub = base ? deps.keystore.find(base) : null;
    if (!hub) throw new RemoteHubError('unknown_hub', 'No remote Hub with that URL.');
    if (hub.status === 'signed_out') {
      throw new RemoteHubError(
        'signed_out',
        `Signed out of ${hub.url}. Re-verify or add it again.`,
      );
    }
    try {
      const key = deps.keystore.getKey(hub.id);
      if (!key) throw new RemoteHubError('unknown_hub', 'No key is stored for that Hub.');
      return { url: hub.url, hubId: hub.id, key };
    } catch (err) {
      if (err instanceof KeystoreUnavailableError) {
        throw new RemoteHubError('keystore_unavailable', err.message);
      }
      throw err;
    }
  }

  /**
   * Flag a Hub after the Hub rejected its key. `hubId` is the record the
   * caller got the key from; when the record was replaced since, the
   * rejection was about the old key and the new record is left alone.
   */
  function markSignedOut(args: { url: unknown; hubId?: unknown; message?: unknown }) {
    const base = normalizeRemoteBase(args.url);
    const hub = base ? deps.keystore.find(base) : null;
    if (!hub) throw new RemoteHubError('unknown_hub', 'No remote Hub with that URL.');
    if (typeof args.hubId === 'string' && args.hubId !== hub.id) return hub;
    return requireStatus(
      deps.keystore.setStatus(hub.id, 'signed_out', {
        message:
          typeof args.message === 'string' && args.message
            ? args.message
            : 'The Hub rejected the saved key. It may have been revoked.',
      }),
    );
  }

  return {
    list: () => deps.keystore.list(),
    candidates: () => {
      const stored = new Set(deps.keystore.list().map((h) => h.url));
      return listReuseCandidates(deps.reuseSources(), now()).filter(
        (c) => !stored.has(c.url) || deps.keystore.find(c.url)?.status !== 'ok',
      );
    },
    addManual,
    addReuse,
    addLogin,
    verify,
    remove,
    getKey,
    markSignedOut,
  };
}

export type RemoteHubService = ReturnType<typeof createRemoteHubService>;

/** Ops main adds on top of the keystore service (the desktop runner opt-in). */
export interface RemoteHubBridgeExtras {
  setRunnerAllowed(args: {
    id: unknown;
    allowed?: unknown;
    automatedTurns?: unknown;
    workerSessionCap?: unknown;
    reviewerEngine?: unknown;
  }): unknown;
  runnerMachine(args: { url?: unknown }): { machineId: string; machineName: string } | null;
  /** Ask the person before a Hub's dev server command runs here; resolves to their answer. */
  confirmDevServerCommand(args: Record<string, unknown>): Promise<boolean>;
}

export type RemoteHubBridgeService = RemoteHubService & Partial<RemoteHubBridgeExtras>;

type Op = keyof RemoteHubService | keyof RemoteHubBridgeExtras;
const OPS = new Set<Op>([
  'list',
  'candidates',
  'addManual',
  'addReuse',
  'addLogin',
  'verify',
  'remove',
  'getKey',
  'markSignedOut',
  'setRunnerAllowed',
  'runnerMachine',
  'confirmDevServerCommand',
]);

export interface BridgeResponse {
  type: typeof REMOTE_HUB_BRIDGE_RESPONSE;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/**
 * Answer one IPC message from the local server. Returns null for messages
 * that are not bridge requests (tsx and other code share the channel).
 */
export async function handleRemoteHubBridgeMessage(
  msg: unknown,
  service: RemoteHubBridgeService,
): Promise<BridgeResponse | null> {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as { type?: unknown; id?: unknown; op?: unknown; args?: unknown };
  if (m.type !== REMOTE_HUB_BRIDGE_REQUEST || typeof m.id !== 'string') return null;
  const reply = (body: Omit<BridgeResponse, 'type' | 'id'>): BridgeResponse => ({
    type: REMOTE_HUB_BRIDGE_RESPONSE,
    id: m.id as string,
    ...body,
  });
  if (
    typeof m.op !== 'string' ||
    !OPS.has(m.op as Op) ||
    typeof service[m.op as Op] !== 'function'
  ) {
    return reply({
      ok: false,
      error: { code: 'invalid_request', message: `Unknown op ${String(m.op)}` },
    });
  }
  const args = (m.args && typeof m.args === 'object' ? m.args : {}) as Record<string, unknown>;
  try {
    const fn = service[m.op as Op] as (a: Record<string, unknown>) => unknown;
    const result = await fn(args);
    return reply({ ok: true, result });
  } catch (err) {
    if (err instanceof RemoteHubError) {
      return reply({ ok: false, error: { code: err.code, message: err.message } });
    }
    return reply({
      ok: false,
      error: { code: 'internal', message: (err as Error)?.message || 'internal error' },
    });
  }
}

interface IpcChild {
  on(event: 'message', listener: (msg: unknown) => void): unknown;
  send?(msg: BridgeResponse): boolean;
  connected?: boolean;
}

export function attachRemoteHubBridge(child: IpcChild, service: RemoteHubBridgeService): void {
  child.on('message', (msg) => {
    void handleRemoteHubBridgeMessage(msg, service).then((res) => {
      if (res && child.connected !== false) child.send?.(res);
    });
  });
}
