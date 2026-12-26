/**
 * Network gate for the desktop app's bundled server (`AGENT_HUB_MODE=local`).
 * The rules themselves live in `shared/utils/localNetwork.ts`; this module
 * holds the Node side: the settings file, the pairing token hash, the Express
 * middleware, and the guard every WebSocket upgrade passes through.
 *
 * Only loopback sockets get local mode's no-login Owner bypass for free. Any
 * other address needs network access turned on and the pairing token.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { NextFunction, Request, Response } from 'express';
import {
  LOCAL_HOST_NOT_ALLOWED_CODE,
  LOCAL_NETWORK_SETTINGS_FILE,
  LOCAL_ORIGIN_NOT_ALLOWED_CODE,
  LOCAL_PAIRING_COOKIE,
  LOCAL_PAIRING_HEADER,
  LOCAL_PAIRING_QUERY_PARAM,
  LOCAL_PAIRING_REQUIRED_CODE,
  LOCAL_PAIRING_TOKEN_PREFIX,
  defaultLocalNetworkSettings,
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  isLoopbackAddress,
  isLoopbackHostHeader,
  looksLikePairingToken,
  parseLocalNetworkSettings,
  type LocalHostPolicy,
  type LocalNetworkSettings,
} from '../shared/utils/localNetwork.js';
import { readQaVideoTicket } from './qa-run-video-ticket.js';

export function localNetworkSettingsPath(dataDir: string): string {
  return path.join(dataDir, LOCAL_NETWORK_SETTINGS_FILE);
}

/**
 * Read `local-network.json`. The desktop app writes it before starting the
 * server (that is where the upgrade decision is made, while "has a database"
 * still means an older install; see `ensureDesktopNetworkSettings`). Without
 * one, e.g. `npm run dev:local`, the server writes the fresh-install default:
 * loopback only.
 */
export function readLocalNetworkSettings(dataDir: string): LocalNetworkSettings {
  const file = localNetworkSettingsPath(dataDir);
  if (!existsSync(file)) {
    const initial = defaultLocalNetworkSettings({ existingInstall: false });
    writeLocalNetworkSettings(dataDir, initial);
    return initial;
  }
  try {
    return parseLocalNetworkSettings(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // A corrupt file must not open the server up: fall back to loopback only.
    return parseLocalNetworkSettings(null);
  }
}

export function writeLocalNetworkSettings(dataDir: string, settings: LocalNetworkSettings): void {
  mkdirSync(dataDir, { recursive: true });
  const file = localNetworkSettingsPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

const PAIRING_COOKIE_MAX_AGE_S = 60 * 60 * 24 * 365;

/** The pairing cookie: HttpOnly, SameSite=Strict, so other sites never send it. */
export function pairingCookie(token: string, secure: boolean): string {
  return [
    `${LOCAL_PAIRING_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${PAIRING_COOKIE_MAX_AGE_S}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function hashPairingToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generatePairingToken(): string {
  return `${LOCAL_PAIRING_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function pairingTokenMatches(hash: string | null, candidate: string | null): boolean {
  if (!hash || !candidate) return false;
  const a = Buffer.from(hashPairingToken(candidate), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** This machine's interface addresses and names, for the Host allowlist. */
export function localMachineIdentity(): Pick<LocalHostPolicy, 'localAddresses' | 'localHostnames'> {
  const addresses: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) addresses.push(info.address);
  }
  const name = osHostname().toLowerCase();
  const short = name.split('.')[0];
  const hostnames = [...new Set([name, short, `${short}.local`].filter(Boolean))];
  return { localAddresses: addresses, localHostnames: hostnames };
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Every pairing credential a request carries, with where it came from: the
 * pairing header, an `ahpair_` value in X-API-Key (the mobile app's and the
 * desktop app's API key field), the cookie the pair endpoint sets, and on
 * WebSocket upgrades `?pairing=` / `?apiKey=` (browsers cannot set upgrade
 * headers). All are returned so a stale copy in one place (an old token still
 * saved as the API key after rotation) cannot shadow a fresh one in another.
 */
export function extractPairingCredentials(
  req: IncomingMessage,
  opts: { allowQuery: boolean },
): Array<{ token: string; fromCookie: boolean }> {
  const out: Array<{ token: string; fromCookie: boolean }> = [];
  const header = req.headers[LOCAL_PAIRING_HEADER];
  if (typeof header === 'string' && header.trim())
    out.push({ token: header.trim(), fromCookie: false });
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && looksLikePairingToken(apiKey)) {
    out.push({ token: apiKey.trim(), fromCookie: false });
  }
  const cookie = readCookie(req.headers.cookie, LOCAL_PAIRING_COOKIE);
  if (cookie) out.push({ token: cookie, fromCookie: true });
  if (opts.allowQuery) {
    try {
      const params = new URL(req.url || '/', 'http://localhost').searchParams;
      const q = params.get(LOCAL_PAIRING_QUERY_PARAM);
      if (q) out.push({ token: q, fromCookie: false });
      const key = params.get('apiKey');
      if (key && looksLikePairingToken(key)) out.push({ token: key, fromCookie: false });
    } catch {
      /* malformed URL: no token */
    }
  }
  return out;
}

/**
 * True when the peer that the nearest local proxy saw is loopback, or no
 * proxy is involved. A proxy with `xfwd` (the dev server) appends the address
 * it actually accepted to X-Forwarded-For, so the last entry is the real
 * peer and the caller cannot forge or remove it. Earlier entries are
 * whatever the caller or upstream proxies sent: the Hub's preview proxy
 * passes on the viewer's public address from nginx while connecting to the
 * preview itself over loopback, and that viewer has already signed in to the
 * Hub, so only the last hop decides.
 */
export function lastForwardedHopIsLoopback(req: IncomingMessage): boolean {
  const xff = req.headers['x-forwarded-for'];
  const joined = Array.isArray(xff) ? xff.join(',') : (xff ?? '');
  const hops = joined
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (hops.length === 0) return true;
  return isLoopbackAddress(hops[hops.length - 1]);
}

/**
 * The one test for "this request comes from the person at this computer".
 * Both the gate's no-login bypass and the owner-only settings routes use it.
 *
 * - The socket must be loopback.
 * - The Host must be a loopback name: a local proxy relaying another device
 *   usually keeps that device's Host (a LAN or Tailscale name).
 * - The last forwarded hop must be loopback: the Host is set by the caller,
 *   so a device can send `Host: localhost` through the dev server, which
 *   listens on all interfaces and records the real peer in X-Forwarded-For.
 */
export function isLocalOwnerRequest(req: IncomingMessage): boolean {
  return (
    isLoopbackAddress(req.socket?.remoteAddress) &&
    isLoopbackHostHeader(req.headers.host) &&
    lastForwardedHopIsLoopback(req)
  );
}

function isMutatingMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS';
}

/** A request the gate admitted as a paired device. */
export interface PairedRequest {
  /** Hash of the pairing token it came with: the key for that device's tickets. */
  localPairingHash?: string;
}

export type LocalGateVerdict =
  | {
      ok: true;
      paired?: boolean;
      /** Set when pairing came from a header or API key rather than the cookie. */
      pairedToken?: string;
    }
  | { ok: false; status: 401 | 403; code: string; error: string };

export interface LocalNetworkGateDeps {
  settings: () => LocalNetworkSettings;
  identity: () => Pick<LocalHostPolicy, 'localAddresses' | 'localHostnames'>;
  /** Exact browser origins allowed besides this machine's own, e.g. the Vite dev server. */
  extraOrigins: () => readonly string[];
  serverPort: () => number;
  /** Ports the dev client serves the app on (Vite: 3050 or PORT). */
  devClientPorts?: () => number[];
}

/** Requests a non-loopback caller may make without pairing: the SPA shell, static asset mounts, health and the pair call. */
/**
 * Static file mounts that a hosted Hub also serves without credentials
 * (authMiddleware only gates /api/*): uploads, design files and repo media,
 * addressed by unguessable ids. They are loaded by things that cannot carry a
 * credential (images, video, sandboxed design iframes, the phone's browser),
 * so the pairing gate treats them the way a hosted Hub does. What pairing
 * protects is the no-login Owner bypass: the API, WebSockets and git.
 */
const STATIC_ASSET_MOUNTS = ['/uploads/', '/design-files/', '/session-files/', '/git-host-media/'];

/** OAuth redirect targets; each must stay in auth.ts PUBLIC_PATHS with a signed state. */
export const OAUTH_CALLBACKS = ['/api/auth/github/callback', '/api/auth/google/callback'];

export function isStaticAssetMount(pathname: string): boolean {
  return STATIC_ASSET_MOUNTS.some((prefix) => pathname.startsWith(prefix));
}

export function isPrePairingPath(method: string, pathname: string): boolean {
  if (pathname === '/api/health') return method === 'GET' || method === 'HEAD';
  if (pathname === '/api/local-network/pair') return method === 'POST';
  // OAuth providers redirect back here from their own site, so no pairing
  // cookie or header comes along. These routes are public on a hosted Hub
  // too: the user is identified by the signed `state` the handler verifies.
  if (OAUTH_CALLBACKS.includes(pathname)) return method === 'GET';
  // CORS preflights never carry credentials; the real request is still checked.
  if (method === 'OPTIONS') return true;
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (pathname === '/' || pathname === '/index.html') return true;
  if (pathname.startsWith('/assets/')) return true;
  if (isStaticAssetMount(pathname)) return true;
  // Top-level client files: favicon, manifest, service worker, icons.
  return /^\/[\w.-]+\.(ico|png|svg|webmanifest|js|css|txt)$/.test(pathname);
}

export function createLocalNetworkGate(deps: LocalNetworkGateDeps) {
  const policy = (settings: LocalNetworkSettings): LocalHostPolicy => ({
    networkAccess: settings.networkAccess,
    ...deps.identity(),
  });

  /** Host check plus the loopback-or-paired rule, shared by REST and upgrades. */
  function check(
    req: IncomingMessage,
    opts: { isUpgrade: boolean; pathname: string; method: string },
  ): LocalGateVerdict {
    const settings = deps.settings();
    const p = policy(settings);
    if (!isAllowedLocalHost(req.headers.host, p)) {
      return {
        ok: false,
        status: 403,
        code: LOCAL_HOST_NOT_ALLOWED_CODE,
        error:
          'Host not allowed. The desktop server only answers to localhost, this machine, and Tailscale names when network access is on.',
      };
    }
    // A visited page can open a socket or submit a form to localhost; CORS
    // only hides the response, so the request itself must be refused. Every
    // upgrade and every mutating request is held to the app's own origins.
    // No Origin (Electron main, mobile, CLI) passes.
    if (opts.isUpgrade || isMutatingMethod(opts.method)) {
      const origin = req.headers.origin;
      if (
        !isAllowedLocalOrigin(origin, {
          requestHost: req.headers.host,
          serverPort: deps.serverPort(),
          extraOrigins: deps.extraOrigins(),
          devClientPorts: deps.devClientPorts?.() ?? [],
        })
      ) {
        return {
          ok: false,
          status: 403,
          code: LOCAL_ORIGIN_NOT_ALLOWED_CODE,
          error: opts.isUpgrade ? 'WebSocket origin not allowed.' : 'Request origin not allowed.',
        };
      }
    }
    if (isLocalOwnerRequest(req)) return { ok: true };
    // With network access off the Host check already refused every other name.
    if (!settings.networkAccess) {
      return {
        ok: false,
        status: 403,
        code: LOCAL_PAIRING_REQUIRED_CODE,
        error: 'Network access is off on this desktop app.',
      };
    }
    if (!opts.isUpgrade && isPrePairingPath(opts.method, opts.pathname)) return { ok: true };
    const matches = extractPairingCredentials(req, { allowQuery: opts.isUpgrade }).filter((c) =>
      pairingTokenMatches(settings.pairingTokenHash, c.token),
    );
    if (matches.length > 0) {
      // A valid cookie needs no reissue; a header-only match gets one so a
      // WebView's own sub-requests stay paired.
      const viaCookie = matches.some((c) => c.fromCookie);
      return { ok: true, paired: true, ...(viaCookie ? {} : { pairedToken: matches[0].token }) };
    }
    // A video element cannot send the token; its URL has a ticket for one QA run.
    if (!opts.isUpgrade && settings.pairingTokenHash) {
      const query = Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams);
      const { method, pathname } = opts;
      if (readQaVideoTicket(settings.pairingTokenHash, { method, path: pathname, query })) {
        return { ok: true };
      }
    }
    return {
      ok: false,
      status: 401,
      code: LOCAL_PAIRING_REQUIRED_CODE,
      error:
        'Pairing required. Enter the pairing token from the desktop app (Settings > Network access).',
    };
  }

  /**
   * Express middleware. `cors` is the app's CORS handler: refusals go through
   * it first so a cross-origin client on an allowed origin can read the
   * `local_pairing_required` body and show the pairing screen, instead of
   * the browser hiding the response as a network error.
   */
  function middleware(cors?: (req: Request, res: Response, next: (err?: unknown) => void) => void) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const verdict = check(req, { isUpgrade: false, pathname: req.path, method: req.method });
      if (verdict.ok) {
        // A WebView or image loader sends headers on the first request only;
        // the cookie carries pairing to the page's own sub-requests.
        if (verdict.paired) {
          (req as PairedRequest).localPairingHash = deps.settings().pairingTokenHash ?? undefined;
        }
        if (verdict.pairedToken) {
          res.append('Set-Cookie', pairingCookie(verdict.pairedToken, req.secure));
        }
        next();
        return;
      }
      const refuse = () => {
        res.status(verdict.status).json({ error: verdict.error, code: verdict.code });
      };
      if (cors) cors(req, res, refuse);
      else refuse();
    };
  }

  function checkUpgrade(req: IncomingMessage): LocalGateVerdict {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      /* keep '/' */
    }
    return check(req, { isUpgrade: true, pathname, method: 'GET' });
  }

  // Sockets admitted with the pairing token. A REST request is checked again
  // each time, but a WebSocket only at upgrade, so rotating the token or
  // turning network access off must close these explicitly.
  const pairedSockets = new Set<Duplex>();

  function trackPairedSocket(socket: Duplex): void {
    pairedSockets.add(socket);
    socket.once('close', () => pairedSockets.delete(socket));
  }

  /** Close every socket admitted by pairing. Returns how many were closed. */
  function revokePairedSockets(): number {
    const count = pairedSockets.size;
    for (const socket of pairedSockets) socket.destroy();
    pairedSockets.clear();
    return count;
  }

  return { check, middleware, checkUpgrade, trackPairedSocket, revokePairedSockets };
}

const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden' };

/**
 * Run `check` on every `upgrade` event before any listener sees it. Wrapping
 * `emit` rather than adding a listener means order does not matter: listeners
 * added with `prependListener` (preview and PR environment tunnels) and any
 * WebSocket path added later still never receive a refused upgrade.
 */
export function installUpgradeGuard(
  server: Server,
  check: (req: IncomingMessage) => LocalGateVerdict,
  onPaired?: (socket: Duplex) => void,
): void {
  const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
  (server as unknown as { emit: typeof emit }).emit = (event, ...args) => {
    if (event === 'upgrade') {
      const [req, socket] = args as [IncomingMessage, Duplex];
      const verdict = check(req);
      if (!verdict.ok) {
        const body = JSON.stringify({ error: verdict.error, code: verdict.code });
        socket.end(
          `HTTP/1.1 ${verdict.status} ${STATUS_TEXT[verdict.status]}\r\n` +
            'Connection: close\r\nContent-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        return true;
      }
      if (verdict.paired) onPaired?.(socket);
    }
    return emit(event, ...args);
  };
}

/**
 * Cached settings reader so the per-request gate does not hit the disk.
 * Writers in this process call `invalidate()`; an edit from outside the
 * process is picked up when the file's mtime changes.
 */
export function createSettingsCache(dataDir: string): {
  get: () => LocalNetworkSettings;
  invalidate: () => void;
} {
  let cached: LocalNetworkSettings | null = null;
  let mtime = -1;
  const statMtime = (): number => {
    try {
      return statSync(localNetworkSettingsPath(dataDir)).mtimeMs;
    } catch {
      return -1;
    }
  };
  return {
    get: () => {
      const current = statMtime();
      if (!cached || current !== mtime) {
        cached = readLocalNetworkSettings(dataDir);
        mtime = statMtime();
      }
      return cached;
    },
    invalidate: () => {
      cached = null;
    },
  };
}

/**
 * Remove desktop pairing credentials from a request before a proxy forwards
 * it to an app it does not trust (session previews, PR environments). The
 * pairing token is an Owner credential for this desktop; a preview app that
 * saw it could reuse it. Drops the pairing cookie (other cookies stay), the
 * pairing header, and an `ahpair_` value in X-API-Key. Other credentials are
 * left alone: a previewed app may send its own Authorization or API key.
 */
export function stripPairingCredentials(
  headers: Record<string, string | string[]>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === LOCAL_PAIRING_HEADER) continue;
    if (lower === 'x-api-key') {
      const values = (Array.isArray(value) ? value : [value]).filter(
        (v) => !looksLikePairingToken(v),
      );
      if (values.length === 0) continue;
      out[key] = Array.isArray(value) ? values : values[0];
      continue;
    }
    if (lower === 'cookie') {
      const kept = (Array.isArray(value) ? value : [value])
        .flatMap((v) => v.split(';'))
        .map((part) => part.trim())
        .filter((part) => part && part.split('=')[0].trim() !== LOCAL_PAIRING_COOKIE);
      if (kept.length > 0) out[key] = kept.join('; ');
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Remove `pairing=` and an `ahpair_` `apiKey=` from a request path's query string. */
export function stripPairingFromPath(path: string): string {
  const q = path.indexOf('?');
  if (q < 0) return path;
  const params = new URLSearchParams(path.slice(q + 1));
  let changed = false;
  if (params.has(LOCAL_PAIRING_QUERY_PARAM)) {
    params.delete(LOCAL_PAIRING_QUERY_PARAM);
    changed = true;
  }
  if (looksLikePairingToken(params.get('apiKey'))) {
    params.delete('apiKey');
    changed = true;
  }
  if (!changed) return path;
  const rest = params.toString();
  return rest ? `${path.slice(0, q)}?${rest}` : path.slice(0, q);
}
