/**
 * Connection configuration for local vs remote mode.
 *
 * Stores settings in localStorage so they persist across sessions.
 * Defaults to local mode (same-origin server) — no config needed.
 *
 * Remote mode: point at a remote Agent Hub server with optional API key.
 */

import { getToken as getJwtToken } from './auth';
import { clientMachineId } from './clientMachine';
import {
  LOCAL_PAIRING_HEADER,
  looksLikePairingToken,
  withPairingQuery,
} from '@shared/utils/localNetwork';

const STORAGE_KEY = 'agent-hub-connection';

const DEFAULT_CONFIG = {
  mode: 'local', // 'local' | 'remote'
  remoteUrl: '', // e.g. 'https://my-server.example.com:3051'
  apiKey: '', // optional API key for remote auth
} as Record<string, any>;

/** Read the persisted connection config. */
export function getConnectionConfig() {
  // In Electron, check if the main process has a config override
  if (window.electronAPI?.getConnectionConfig) {
    const electronConfig = window.electronAPI.getConnectionConfig();
    if (electronConfig) return { ...DEFAULT_CONFIG, ...electronConfig };
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {}
  return { ...DEFAULT_CONFIG };
}

/** Persist connection config. */
export function saveConnectionConfig(config: any) {
  // Strip whitespace and surrounding quotes from apiKey (common paste artifacts)
  const cleanedKey = config.apiKey
    ? config.apiKey.replace(/\s+/g, '').replace(/^["']+|["']+$/g, '')
    : config.apiKey;
  const merged = {
    ...DEFAULT_CONFIG,
    ...config,
    ...(cleanedKey !== undefined ? { apiKey: cleanedKey } : {}),
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));

  // Also save to Electron if available
  if (window.electronAPI?.saveConnectionConfig) {
    window.electronAPI.saveConnectionConfig(merged);
  }

  return merged;
}

/** Get the server base URL without /api (e.g. '' or 'https://remote:3051').
 *  Used for resolving server-relative paths like /uploads/... */
export function getServerBase() {
  const config = getConnectionConfig();
  if (config.mode === 'remote' && config.remoteUrl) {
    return config.remoteUrl.trim().replace(/\/+$/, '');
  }
  return ''; // local mode — same-origin, relative paths work
}

/** Get the base URL for API calls (e.g. '/api' or 'https://remote:3051/api'). */
export function getApiBase() {
  const base = getServerBase();
  return base ? `${base}/api` : '/api';
}

/** Get the LOCAL server's API base — always same-origin, ignoring remote config.
 *  Used for org management which must always talk to the local server. */
export function getLocalApiBase() {
  return '/api';
}

/**
 * A desktop pairing token kept in the API key field. It rides on every
 * request and socket even when a JWT is the credential, because the desktop
 * checks pairing before any login.
 */
function configuredPairingToken(): string | null {
  const key = getConnectionConfig().apiKey;
  return looksLikePairingToken(key) ? String(key).trim() : null;
}

/** Add `?pairing=` when a JWT took the credential slot and a pairing token is set. */
function withPairingAlongsideJwt(wsUrl: string, jwt: string | null): string {
  return jwt ? withPairingQuery(wsUrl, configuredPairingToken()) : wsUrl;
}

/** Get the WebSocket URL (e.g. 'ws://localhost:3051' or 'wss://remote:3051?apiKey=xxx'). */
export function getWsUrl() {
  return withPairingAlongsideJwt(baseWsUrl(), getJwtToken());
}

function baseWsUrl() {
  const config = getConnectionConfig();
  const jwt = getJwtToken();
  if (config.mode === 'remote' && config.remoteUrl) {
    // Convert http(s) to ws(s) and append /ws path for nginx proxy
    let wsUrl = config.remoteUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws') + '/ws';
    // Prefer JWT over apiKey — matches REST header behavior.
    if (jwt) {
      wsUrl += `?token=${encodeURIComponent(jwt)}`;
    } else if (config.apiKey) {
      wsUrl += `?apiKey=${encodeURIComponent(config.apiKey)}`;
    }
    return wsUrl;
  }
  // Local mode — if VITE_API_PORT is set, connect directly to that port
  // (dev mode with separate vite + server processes).
  // Otherwise, use same-origin WebSocket via /ws path
  // (production / Docker — nginx proxies the upgrade).
  if (import.meta.env.VITE_API_PORT) {
    const base = `ws://${window.location.hostname}:${import.meta.env.VITE_API_PORT}`;
    return jwt ? `${base}?token=${encodeURIComponent(jwt)}` : base;
  }
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${wsProto}//${window.location.host}/ws`;
  return jwt ? `${base}?token=${encodeURIComponent(jwt)}` : base;
}

/**
 * The chat WebSocket URL, tagged with this window's machine id so the Hub
 * records which device a desktop-run session's message came from.
 */
export function getChatWsUrl() {
  const url = getWsUrl();
  const machineId = clientMachineId();
  if (!machineId) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}machineId=${encodeURIComponent(machineId)}`;
}

/**
 * Build the dedicated terminal WebSocket URL for a session.
 *
 * Unlike chat, terminal upgrades live under `/api/sessions/:id/terminal/ws`
 * rather than `/ws`. Keep the same local-dev, same-origin, remote-server, and
 * browser-auth behavior as `getWsUrl()` without routing terminal frames through
 * the chat socket.
 */
export function getTerminalWsUrl(sessionId: string) {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/terminal/ws`;
  const config = getConnectionConfig();
  let wsUrl: string;

  if (config.mode === 'remote' && config.remoteUrl) {
    wsUrl = config.remoteUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws') + path;
  } else if (import.meta.env.VITE_API_PORT) {
    wsUrl = `ws://${window.location.hostname}:${import.meta.env.VITE_API_PORT}${path}`;
  } else {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProto}//${window.location.host}${path}`;
  }

  // A desktop-run session's terminal opens only in the desktop app on its machine.
  const machineId = clientMachineId();
  if (machineId) wsUrl += `?machineId=${encodeURIComponent(machineId)}`;
  return appendAuthToWsUrl(wsUrl);
}

/**
 * Build the dedicated agent-browser (screencast) WebSocket URL for a session.
 *
 * Mirrors `getTerminalWsUrl()`: `/api/sessions/:id/browser/ws`, same
 * local-dev / same-origin / remote-server resolution and browser auth.
 */
export function getBrowserWsUrl(sessionId: string) {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/browser/ws`;
  const config = getConnectionConfig();
  let wsUrl: string;

  if (config.mode === 'remote' && config.remoteUrl) {
    wsUrl = config.remoteUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws') + path;
  } else if (import.meta.env.VITE_API_PORT) {
    wsUrl = `ws://${window.location.hostname}:${import.meta.env.VITE_API_PORT}${path}`;
  } else {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProto}//${window.location.host}${path}`;
  }

  return appendAuthToWsUrl(wsUrl);
}

/**
 * Rebase a server-issued absolute WebSocket URL onto the origin the browser
 * is actually talking to.
 *
 * Routes that hand back an absolute `wsUrl` (e.g. POST /api/projects/provision)
 * build it from the *server's* view of the request `Host` header. Behind a
 * reverse proxy / Docker port-map that Host can differ from the origin the
 * browser used — most commonly the externally-published port is stripped
 * (`req.get('host')` → `10.0.0.5` while the app is served from `10.0.0.5:8080`).
 * Opening the server's URL verbatim then dials the wrong port (`:80`) where
 * nothing listens; the socket fails before auth even runs, and the stream
 * client mislabels the drop as STREAM_DROPPED ("Provisioning stream dropped
 * and could not be resumed").
 *
 * We keep only the path + query + hash from the server URL and rebuild the
 * origin with the same precedence as `getWsUrl()` / `getTerminalWsUrl()`:
 * remote config → VITE_API_PORT dev → same-origin. Non-string / unparseable
 * input, or a non-browser caller (no `window.location`), is returned unchanged
 * so transport tests and SSR paths are unaffected.
 */
export function rebaseWsUrlToClientOrigin(wsUrl: any) {
  if (typeof wsUrl !== 'string' || !wsUrl) return wsUrl;
  if (typeof window === 'undefined' || !window.location) return wsUrl;
  let pathPart: string;
  try {
    const parsed = new URL(wsUrl);
    pathPart = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    // Not an absolute URL we can safely rebase — leave it to the caller.
    return wsUrl;
  }
  const config = getConnectionConfig();
  if (config.mode === 'remote' && config.remoteUrl) {
    const base = config.remoteUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws');
    return `${base}${pathPart}`;
  }
  if (import.meta.env.VITE_API_PORT) {
    return `ws://${window.location.hostname}:${import.meta.env.VITE_API_PORT}${pathPart}`;
  }
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${window.location.host}${pathPart}`;
}

/**
 * Append the caller's auth credential (JWT preferred, apiKey fallback) to
 * an absolute server-issued WebSocket URL.
 *
 * Background: REST calls authenticate via the `Authorization` header
 * (`getAuthHeaders`) but `new WebSocket(...)` cannot set custom headers
 * from the browser. The server's WS auth path
 * (`authenticateWsDetailed` in `server/auth.ts`) only reads `?token=` /
 * `?apiKey=` from the URL — cookies are *not* consulted. Server routes
 * that hand back a `wsUrl` (e.g. `/api/projects/provision`) cannot
 * inject the user's JWT themselves, so the client must splice it in
 * before opening the socket.
 *
 * Returns the URL unchanged when no credential is available (single-user
 * dev) or when the input isn't a string — callers shouldn't have to
 * special-case those paths.
 */
export function appendAuthToWsUrl(wsUrl: any) {
  if (typeof wsUrl !== 'string' || !wsUrl) return wsUrl;
  const jwt = getJwtToken();
  let credParam = null;
  if (jwt) {
    credParam = `token=${encodeURIComponent(jwt)}`;
  } else {
    const config = getConnectionConfig();
    if (config.apiKey) {
      credParam = `apiKey=${encodeURIComponent(config.apiKey)}`;
    }
  }
  if (!credParam) return wsUrl;
  // Don't double-append if the caller already attached a credential.
  if (/[?&](token|apiKey)=/.test(wsUrl)) return wsUrl;
  const sep = wsUrl.includes('?') ? '&' : '?';
  return withPairingAlongsideJwt(`${wsUrl}${sep}${credParam}`, jwt);
}

/** Reload the app after an org switch. In Electron, navigates the window
 *  to the correct URL (local or remote). In the browser, just reloads. */
export function reloadForOrgSwitch() {
  if (window.electronAPI?.navigateToOrg) {
    (window.electronAPI as any)?.navigateToOrg?.();
  } else {
    window.location.reload();
  }
}

/** Get auth headers for browser UI requests.
 *
 * Prefer JWT (username/password login or setup wizard). The global
 * `X-API-Key` on the connection record is a fallback for remote clients
 * and legacy installs — scripts and automation should send the key
 * directly rather than relying on this UI store. */
export function getAuthHeaders(): Record<string, string> {
  const jwt = getJwtToken();
  if (jwt) {
    const pairing = configuredPairingToken();
    return {
      Authorization: `Bearer ${jwt}`,
      ...(pairing ? { [LOCAL_PAIRING_HEADER]: pairing } : {}),
    };
  }
  const config = getConnectionConfig();
  if (config.apiKey) {
    return { 'X-API-Key': config.apiKey };
  }
  return {};
}

type ProbeResponse = { status: number; statusText: string };

/** Raw HTTP facts from a Test Connection probe (same shape as the Electron IPC result). */
export type RemoteProbeResult =
  | { error: 'invalid-url' | 'timeout' | 'network'; message: string }
  | { health: ProbeResponse & { data: any }; auth?: ProbeResponse };

async function probeFromRenderer(base: string, apiKey: string): Promise<RemoteProbeResult> {
  try {
    const healthRes = await fetch(`${base}/api/health`, {
      headers: apiKey ? { 'X-API-Key': apiKey } : {},
      signal: AbortSignal.timeout(10000),
    });
    const data = healthRes.ok ? await healthRes.json() : null;
    const health = { status: healthRes.status, statusText: healthRes.statusText, data };
    if (!healthRes.ok || !data?.authRequired || !apiKey) return { health };
    const authRes = await fetch(`${base}/api/agents`, {
      headers: { 'X-API-Key': apiKey },
      signal: AbortSignal.timeout(10000),
    });
    return { health, auth: { status: authRes.status, statusText: authRes.statusText } };
  } catch (err: any) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return { error: 'timeout', message: 'timed out' };
    }
    return { error: 'network', message: err.message };
  }
}

/**
 * Test connection to a remote server. Returns { ok, message, serverInfo? }.
 *
 * In Electron the probe runs in the main process: the renderer is served from
 * the embedded localhost server, so a renderer fetch to a remote hub is
 * cross-origin and the hub's CORS allowlist blocks it ("Failed to fetch").
 */
export async function testConnection(url: any, apiKey: any) {
  const base = String(url ?? '')
    .trim()
    .replace(/\/+$/, '');
  const key = String(apiKey ?? '').trim();
  const ipcProbe = typeof window !== 'undefined' ? window.electronAPI?.probeRemoteConnection : null;

  let result: RemoteProbeResult;
  try {
    result = ipcProbe ? await ipcProbe(base, key) : await probeFromRenderer(base, key);
  } catch (err: any) {
    result = { error: 'network', message: err?.message || 'network error' };
  }
  return describeProbeResult(result, key);
}

export function describeProbeResult(result: RemoteProbeResult, apiKey: string) {
  if ('error' in result) {
    if (result.error === 'timeout') {
      return { ok: false, message: 'Connection timed out after 10 seconds.' };
    }
    if (result.error === 'invalid-url') return { ok: false, message: result.message };
    return { ok: false, message: `Connection failed: ${result.message}` };
  }
  const { health, auth } = result;
  if (health.status < 200 || health.status >= 300) {
    return {
      ok: false,
      message: `Server responded with ${health.status}: ${health.statusText}`,
    };
  }
  const data = health.data;
  if (!data || typeof data !== 'object') {
    return {
      ok: false,
      message: 'Connection failed: server did not return Agent Hub health data.',
    };
  }
  if (data.authRequired) {
    if (!apiKey) {
      // JWT hubs (the normal desktop case) sign the user in on the next
      // screen. Blocking Test Connection here left Connect disabled, so a
      // wiped connection could not be restored without an API key the user
      // does not have. API-key-only hubs still need a key.
      if (data.jwtAuthEnabled) {
        return {
          ok: true,
          message: `Server reachable — sign in after connecting. ${data.agents || 0} agents, uptime ${Math.round((data.uptime || 0) / 60)}m`,
          serverInfo: data,
        };
      }
      return { ok: false, message: 'Server requires an API key. Enter one above.' };
    }
    if (!auth) return { ok: false, message: 'Auth check failed: no response' };
    if (auth.status === 401 || auth.status === 403) {
      return {
        ok: false,
        message: `Server reachable but API key is invalid (${auth.status}).`,
      };
    }
    if (auth.status < 200 || auth.status >= 300) {
      return { ok: false, message: `Auth check failed: ${auth.status} ${auth.statusText}` };
    }
  }
  return {
    ok: true,
    message: `Connected — ${data.agents || 0} agents, uptime ${Math.round((data.uptime || 0) / 60)}m`,
    serverInfo: data,
  };
}
