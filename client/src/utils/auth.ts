/**
 * JWT auth helpers for the web client.
 *
 * Phase 1 single-user model:
 *   - The server issues a JWT after a successful POST /api/auth/login.
 *   - We persist the token (and its expiry) in localStorage under
 *     `agent-hub-jwt`. Both the REST helper (`getAuthHeaders`) and the
 *     WebSocket setup (`getWsUrl`) pick it up automatically.
 *   - The Electron preload, when present, mirrors the token to the main
 *     process so webRequest interception can inject the Authorization
 *     header on every request (matching how X-API-Key works today).
 */

import { isPairingRequiredBody, PairingRequiredError } from './localPairing';

const STORAGE_KEY = 'agent-hub-jwt';

/**
 * Module-level cache for whether this server is a **local-bundled
 * deployment** (Electron desktop, or a self-host launched with
 * `AGENT_HUB_MODE=local`). Set by `AuthGate` once `GET /api/auth/status`
 * resolves.
 *
 * IMPORTANT — this is a property of the DEPLOYMENT, not of any org.
 * The wire field is still named `activeOrgIsLocal` for back-compat, but
 * the server computes it as `isLocalBundledServer()` — i.e. strictly
 * `process.env.AGENT_HUB_MODE === 'local'`. It deliberately does NOT
 * read the orgs DB: `org.mode` is editable from the Settings UI, so
 * sourcing an auth bypass from it would let one bad click disable auth
 * for every visitor on a hosted deployment. See the JSDoc on
 * `isLocalBundledServer()` in server/auth.ts.
 *
 * Consequence for hosted deployments: this is `false` no matter how many
 * orgs have `mode: 'local'`, so auth-dependent behaviour (login gate,
 * dead-session recovery in `fetchJSON`) stays fully active for them.
 *
 * In a genuinely local-bundled install the server short-circuits auth, no
 * JWT is ever written, and `hasRole()` returns false for everyone — so
 * consumers that need to show admin-equivalent UI there should check
 * `isLocalBundledDeployment()` in addition to `hasRole()`.
 */
let _isLocalBundledDeployment = false;

/**
 * Called by AuthGate once the /auth/status response is available.
 * `val` is the response's `activeOrgIsLocal` field — the legacy wire name
 * for the local-bundled deployment signal described above. This is the one
 * place that mapping happens; everything downstream uses the accurate name.
 */
export function setActiveOrgIsLocal(val: any) {
  _isLocalBundledDeployment = !!val;
}

/**
 * True when the server is a local-bundled deployment (`AGENT_HUB_MODE=local`
 * — Electron / single-user self-host) and therefore runs without per-user
 * auth. Treat such users as Admin-equivalent for UX visibility gates; the
 * server still enforces real permissions on every request.
 *
 * NOT a check for "the active org has mode=local" — see the note above.
 */
export function isLocalBundledDeployment() {
  return _isLocalBundledDeployment;
}

// Assumed on until /auth/status says otherwise, so a server that predates the
// field keeps its terminal.
let _hostedTerminal = true;

/** Called by AuthGate with the `/auth/status` `hostedTerminal` field. */
export function setHostedTerminal(val: unknown) {
  _hostedTerminal = val !== false;
}

/** Whether the server opens terminals for sessions it runs itself. */
export function isHostedTerminalEnabled() {
  return _hostedTerminal;
}

function safeGet() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.token !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Return the current JWT, or null if missing/expired. */
export function getToken() {
  const rec = safeGet();
  if (!rec) return null;
  if (rec.expiresAt) {
    const exp = new Date(rec.expiresAt).getTime();
    if (Number.isFinite(exp) && exp <= Date.now()) {
      clearToken();
      return null;
    }
  }
  return rec.token;
}

/** Return the cached { token, expiresAt, user } record, or null. */
export function getAuthRecord() {
  return safeGet();
}

/**
 * Role hierarchy — kept in sync with server/roles.ts. Higher number =
 * more privileged. `hasRole('Admin')` returns true for Owner and Admin,
 * false for User / anonymous.
 */
const ROLE_RANK = { Owner: 3, Admin: 2, User: 1 } as Record<string, any>;

/** Return the role embedded in the cached user record, or null. */
export function getUserRole() {
  const rec = safeGet();
  return rec?.user?.role || null;
}

export function getUserEmail() {
  const rec = safeGet();
  return rec?.user?.email || null;
}

export function needsEmailUpdate() {
  const rec = safeGet();
  return !!rec?.user?.needsEmailUpdate;
}

/**
 * True iff the cached user's role is at least `minRole`. Useful for
 * hiding admin-only UI affordances. The server still enforces the
 * real gate — this is purely a UX hint.
 */
export function hasRole(minRole: any) {
  const role = getUserRole();
  if (!role) return false;
  const actual = ROLE_RANK[role] ?? 0;
  const needed = ROLE_RANK[minRole] ?? 0;
  return actual >= needed;
}

/** Role fallback for servers that omit the authoritative canCompleteOnboarding field. */
export function canCompleteInstanceOnboarding() {
  return hasRole('Owner') || isLocalBundledDeployment() || getUserRole() == null;
}

/** Persist a new token record. */
export function setToken({ token, expiresAt, user }: any) {
  const record = { token, expiresAt: expiresAt || null, user: user || null };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  // Mirror to Electron so the main process can inject the header.
  if (window.electronAPI?.saveAuthToken) {
    try {
      window.electronAPI.saveAuthToken(record);
    } catch {
      /* non-fatal — the React app can still send the header itself */
    }
  }
}

/** Drop the stored token. Used on logout and on 401 responses. */
export function clearToken() {
  localStorage.removeItem(STORAGE_KEY);
  if (window.electronAPI?.saveAuthToken) {
    try {
      window.electronAPI.saveAuthToken(null);
    } catch {
      /* ignore */
    }
  }
}

/** True iff a non-expired token is stored. */
export function isAuthenticated() {
  return !!getToken();
}

/**
 * POST /api/auth/login — returns the full server response on success,
 * throws on failure. Persists the token on 200.
 */
export async function login({ baseUrl, username, password }: any) {
  const email = typeof username === 'string' ? username.trim() : username;
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username: email, password }),
  });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || 'Invalid email or password');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Login failed: ${res.status}`);
  }
  const data = await res.json();
  if (data?.mfaRequired) {
    return data;
  }
  setToken(data);
  return data;
}

export async function completeMfaLogin({ baseUrl, challengeId, code }: any) {
  const res = await fetch(`${baseUrl}/auth/login/mfa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId, code }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message =
      res.status === 429
        ? body.error || 'Too many MFA attempts. Try again later.'
        : body.error || `MFA verification failed: ${res.status}`;
    throw new Error(message);
  }
  const data = await res.json();
  setToken(data);
  return data;
}

/**
 * POST /api/auth/setup — first-run bootstrap of the Owner account.
 *
 * When the server already has a global API key (`needsMigration`), the
 * same endpoint requires `X-API-Key` to prove break-glass ownership before
 * creating the Owner — not the long-term UI auth mechanism.
 */
export async function setup({ baseUrl, username, password, apiKey = '' }: any) {
  const email = typeof username === 'string' ? username.trim() : username;
  const res = await fetch(`${baseUrl}/auth/setup`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
    },
    body: JSON.stringify({ email, username: email, password }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Setup failed: ${res.status}`);
  }
  const data = await res.json();
  setToken(data);
  return data;
}

/** Local mode only: create the Owner from a username. No token is issued. */
export async function localSetup({ baseUrl, username }: { baseUrl: string; username: string }) {
  const res = await fetch(`${baseUrl}/auth/local-setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Setup failed: ${res.status}`);
  }
  return res.json();
}

export async function updateEmail({ baseUrl, email }: any) {
  const token = getToken();
  const res = await fetch(`${baseUrl}/auth/me/email`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Email update failed: ${res.status}`);
  }
  const data = await res.json();
  setToken(data);
  return data;
}

/**
 * GET /api/auth/status — unauthenticated probe.
 *
 * Returns the parsed JSON body as-is:
 *   {
 *     authConfigured: boolean,
 *     email: string | null,
 *     role: 'Owner' | 'Admin' | 'User' | null,
 *     jwtConfigured: boolean,
 *     apiKeyConfigured: boolean,
 *     needsMigration: boolean,
 *     activeOrgIsLocal: boolean,  // true when the active org is in local
 *                                 // mode and auth should be bypassed
 *   }
 *
 * Callers (e.g. AuthGate) consume `activeOrgIsLocal` to suppress the login
 * screen for local-mode orgs even when auth is globally configured.
 *
 * @param {string} baseUrl
 * @param {{ timeoutMs?: number }} [options] — `timeoutMs` defaults to 15s. Pass `0` to
 *   disable (only for tests). Stops the auth gate from spinning forever when the
 *   API is unreachable (e.g. Vite dev proxy to a server that is not running).
 */
export async function getAuthStatus(
  baseUrl: any,
  {
    timeoutMs = 15_000,
    headers = {},
  }: { timeoutMs?: number; headers?: Record<string, string> } = {},
) {
  const useTimeout = timeoutMs > 0;
  const controller = useTimeout ? new AbortController() : null;
  const timer = useTimeout && controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${baseUrl}/auth/status`, {
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      if (res.status === 401) {
        const body = await res.json().catch(() => null);
        if (isPairingRequiredBody(res.status, body)) throw new PairingRequiredError();
      }
      throw new Error(`Auth status failed: ${res.status}`);
    }
    return res.json();
  } catch (err: any) {
    if (controller && err?.name === 'AbortError') {
      throw new Error('Auth status request timed out');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** POST /api/auth/logout — stateless; we just drop the local token. */
export async function logout({ baseUrl }: any = {}) {
  const token = getToken();
  if (baseUrl && token) {
    // Best-effort; the server is stateless so failure doesn't matter.
    try {
      await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      /* ignore */
    }
  }
  clearToken();
}

export async function forgotPassword({ baseUrl, email }: any) {
  const res = await fetch(`${baseUrl}/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Password reset request failed: ${res.status}`);
  }
  return res.json();
}

export async function resetPassword({ baseUrl, token, newPassword }: any) {
  const res = await fetch(`${baseUrl}/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, newPassword }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Password reset failed: ${res.status}`);
  }
  return res.json();
}
