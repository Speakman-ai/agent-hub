/**
 * Hub-owned refresh of a user's Codex ChatGPT login, for guarded turns.
 *
 * A guarded (Landlock) Codex turn must never hold the user's long-lived
 * refresh token: it has network access and runs on content it should not
 * trust, so it could spend or rotate the token (signing the user out) or
 * send it elsewhere. So the Hub refreshes the real `auth.json` itself before
 * the turn when the access token is close to expiry, and the turn's shadow
 * home gets an `auth.json` whose refresh token is empty. The real Codex home
 * is unreadable to the turn (see `landlock-exec.py --deny-read`).
 *
 * The request matches the Codex CLI's own refresh (`codex-rs/login`,
 * `auth/manager.rs`): a JSON POST of `client_id`, `grant_type` and
 * `refresh_token` to `https://auth.openai.com/oauth/token`, where every
 * response token is optional and replaces the stored one. Refresh tokens
 * rotate and a spent one is refused (`refresh_token_reused`). The CLI
 * re-reads `auth.json` before it spends a token and adopts tokens another
 * process wrote, so an atomic write here is safe against a concurrent
 * normal turn; refreshes here are serialized per Codex home.
 *
 * The CLI refreshes proactively only within 5 minutes of the access token's
 * `exp` (tokens last about 10 days), so a guarded turn whose token is fresh
 * at launch never tries to refresh. If one outlives its token anyway, its
 * refresh with an empty token fails and the turn ends with an auth error;
 * the next turn refreshes here first.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const CODEX_REFRESH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

/** Refresh when the access token expires within this window: covers a long guarded turn. */
export const GUARDED_REFRESH_MARGIN_MS = 6 * 60 * 60 * 1000;
/** Below this, a failed refresh fails the turn instead of launching with the old token. */
const MIN_USABLE_MS = 15 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 30_000;
const ADOPT_WAIT_MS = 10_000;
/** The CLI's age-based refresh interval (`TOKEN_REFRESH_INTERVAL`, 8 days). */
export const CLI_REFRESH_INTERVAL_MS = 8 * 24 * 60 * 60 * 1000;
const ADOPT_POLL_MS = 250;
const MAX_AUTH_BYTES = 1024 * 1024;

export class CodexTokenRefreshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexTokenRefreshError';
  }
}

export interface CodexRefreshDeps {
  fetchFn?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
  /** Defaults to {@link GUARDED_REFRESH_MARGIN_MS}. */
  marginMs?: number;
  /** How long a failed refresh waits for another process's tokens; defaults to 10 s. */
  adoptWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type AuthJson = Record<string, unknown> & {
  tokens?: Record<string, unknown> | null;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readAuth(file: string): { text: string; json: AuthJson } | null {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO in place of auth.json would otherwise block the
    // open, and the Hub's event loop with it, before fstat can reject it.
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_AUTH_BYTES) return null;
    const text = fs.readFileSync(fd, 'utf8');
    const json: unknown = JSON.parse(text);
    return isPlainObject(json) ? { text, json: json as AuthJson } : null;
  } catch {
    // The CLI writes auth.json in place (truncate, then write), so a read
    // can catch it half written: treat as unreadable for now.
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** `exp` of a JWT in ms, or null when it is not a JWT with one. */
export function jwtExpiryMs(token: unknown): number | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    if (!isPlainObject(claims) || typeof claims.exp !== 'number') return null;
    return claims.exp * 1000;
  } catch {
    return null;
  }
}

/** The ChatGPT token login in this auth.json, or null (API key, other modes). */
function chatgptTokens(
  auth: AuthJson,
): { access: string; refresh: string; tokens: Record<string, unknown> } | null {
  const t = auth.tokens;
  if (!isPlainObject(t)) return null;
  if (typeof t.access_token !== 'string' || typeof t.refresh_token !== 'string') return null;
  return { access: t.access_token, refresh: t.refresh_token, tokens: t };
}

function writeAtomic600(dest: string, text: string): void {
  const tmp = `${dest}.agent-hub-${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Tokens another process wrote over `spent`, polled for up to `waitMs`;
 * null when none appear that are still usable.
 */
async function adoptOtherRefresh(
  file: string,
  spent: string,
  now: () => number,
  waitMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<string | null> {
  for (let waited = 0; ; waited += ADOPT_POLL_MS) {
    const reread = readAuth(file);
    const other = reread && chatgptTokens(reread.json);
    if (reread && other && other.refresh !== spent) {
      const exp = jwtExpiryMs(other.access);
      if (exp === null || exp - now() > MIN_USABLE_MS) return reread.text;
    }
    if (waited >= waitMs) return null;
    await sleep(ADOPT_POLL_MS);
  }
}

/** Refreshes in flight or queued, per resolved Codex home. */
const locks = new Map<string, Promise<unknown>>();

async function withHomeLock<T>(home: string, fn: () => Promise<T>): Promise<T> {
  let key = home;
  try {
    key = fs.realpathSync(home);
  } catch {
    /* no home yet */
  }
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

interface RefreshResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
}

async function requestRefresh(
  refreshToken: string,
  fetchFn: typeof fetch,
): Promise<RefreshResponse> {
  const url = process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE || CODEX_REFRESH_TOKEN_URL;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: CODEX_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CodexTokenRefreshError(
      `could not reach the Codex token endpoint (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let code = '';
    try {
      const body: unknown = JSON.parse(text);
      if (isPlainObject(body)) {
        const e = body.error;
        code =
          typeof e === 'string' ? e : isPlainObject(e) && typeof e.code === 'string' ? e.code : '';
      }
    } catch {
      /* not JSON */
    }
    const permanent =
      res.status === 401 || code === 'invalid_grant' || /^refresh_token_/.test(code);
    throw new CodexTokenRefreshError(
      permanent
        ? `the Codex sign-in has expired or was revoked (${code || `HTTP ${res.status}`}); sign in to Codex again`
        : `the Codex token refresh failed (HTTP ${res.status}${code ? `, ${code}` : ''})`,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new CodexTokenRefreshError(
      'the Codex token endpoint returned a response that is not JSON',
    );
  }
  if (!isPlainObject(body)) throw new CodexTokenRefreshError('unexpected Codex token response');
  const out: RefreshResponse = {};
  for (const key of ['id_token', 'access_token', 'refresh_token'] as const) {
    const v = body[key];
    if (typeof v === 'string' && v) out[key] = v;
  }
  if (!out.access_token) {
    throw new CodexTokenRefreshError('the Codex token response carried no access token');
  }
  return out;
}

/**
 * Make sure the real `auth.json` under `codexHome` holds an access token
 * that outlives a guarded turn, refreshing it here when it does not.
 * Returns the auth.json text to build the shadow from, or null when there
 * is none. Logins without a refresh token (API key and other modes) are
 * returned as they are.
 */
export async function ensureFreshCodexAuth(
  codexHome: string,
  deps: CodexRefreshDeps = {},
): Promise<string | null> {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((m: string) => console.warn(m));
  const margin = deps.marginMs ?? GUARDED_REFRESH_MARGIN_MS;
  const waitMs = deps.adoptWaitMs ?? ADOPT_WAIT_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const file = path.join(codexHome, 'auth.json');

  return withHomeLock(codexHome, async () => {
    const current = readAuth(file);
    if (!current) {
      if (fs.existsSync(file)) {
        throw new CodexTokenRefreshError(`the Codex login at ${file} could not be read`);
      }
      return null;
    }
    const login = chatgptTokens(current.json);
    if (!login) return current.text;
    const exp = jwtExpiryMs(login.access);
    if (!needsRefresh(exp, current.json.last_refresh, now(), margin)) return current.text;
    if (!login.refresh) {
      throw new CodexTokenRefreshError(
        'the Codex login has no refresh token; sign in to Codex again',
      );
    }

    let fresh: RefreshResponse;
    try {
      fresh = await requestRefresh(login.refresh, fetchFn);
    } catch (err) {
      // Another process (a normal turn's CLI) may have refreshed meanwhile,
      // spending the token we sent. The CLI serializes refreshes only inside
      // its own process and takes no file lock, so nothing can stop that
      // race; the winner's tokens land on disk once its response is saved,
      // possibly after ours failed. Wait a little for them.
      const adopted = await adoptOtherRefresh(file, login.refresh, now, waitMs, sleep);
      if (adopted) return adopted;
      if (exp !== null && exp - now() > MIN_USABLE_MS) {
        log(
          `[codex-token-refresh] refresh failed, the current token is still valid: ${String(err)}`,
        );
        return current.text;
      }
      throw err;
    }

    // Write onto the latest file, unless someone else already rotated the
    // token we spent; theirs is then just as fresh.
    const latest = readAuth(file);
    const latestLogin = latest && chatgptTokens(latest.json);
    if (!latest || !latestLogin || latestLogin.refresh !== login.refresh) {
      if (latest && latestLogin) return latest.text;
      throw new CodexTokenRefreshError(`the Codex login at ${file} changed during the refresh`);
    }
    const next: AuthJson = {
      ...latest.json,
      tokens: { ...latestLogin.tokens, ...fresh },
      last_refresh: new Date(now()).toISOString(),
    };
    const text = JSON.stringify(next, null, 2);
    writeAtomic600(file, text);
    log(`[codex-token-refresh] refreshed the Codex login in ${codexHome}`);
    return text;
  });
}

/**
 * The CLI's own refresh triggers, applied with a margin so a guarded turn
 * launched now does not reach them: the access token's `exp`, or, when the
 * token carries none, `last_refresh` older than {@link CLI_REFRESH_INTERVAL_MS}.
 */
export function needsRefresh(
  exp: number | null,
  lastRefresh: unknown,
  nowMs: number,
  marginMs: number,
): boolean {
  if (exp !== null) return exp - nowMs <= marginMs;
  const last = typeof lastRefresh === 'string' ? Date.parse(lastRefresh) : NaN;
  return !Number.isFinite(last) || nowMs - last >= CLI_REFRESH_INTERVAL_MS - marginMs;
}

/**
 * The auth.json a guarded turn gets: the same login with the refresh token
 * emptied and `last_refresh` set to now. The CLI accepts an empty refresh
 * token (a plain string in `TokenData`). Its refresh triggers are the
 * token's `exp`, which the Hub keeps clear of the turn, and the login's age
 * (`last_refresh` older than 8 days: the only rule in older CLIs, and the
 * fallback in current ones when `exp` cannot be read). The stamp keeps the
 * age rule from firing during the turn whatever the CLI version; the real
 * file keeps its own value.
 */
export function shadowAuthJson(realAuthText: string, nowMs: number = Date.now()): string {
  const parsed: unknown = JSON.parse(realAuthText);
  if (!isPlainObject(parsed)) throw new CodexTokenRefreshError('auth.json is not an object');
  if (!isPlainObject(parsed.tokens)) return JSON.stringify(parsed);
  return JSON.stringify({
    ...parsed,
    tokens: { ...parsed.tokens, refresh_token: '' },
    last_refresh: new Date(nowMs).toISOString(),
  });
}
