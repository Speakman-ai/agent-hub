/**
 * Network rules for the desktop app's bundled server (`AGENT_HUB_MODE=local`).
 *
 * Local mode gives every caller an Owner identity with no login, so who can
 * reach the server is the whole security boundary:
 *
 * - The server binds loopback unless the owner turns on network access.
 * - With network access on, only loopback sockets keep the no-login bypass;
 *   any other address must present the pairing token.
 * - The Host header must name this machine (blocks DNS rebinding).
 * - A WebSocket upgrade carrying a foreign Origin is refused (WebSockets are
 *   not covered by CORS, so any page the user visits could otherwise drive
 *   agents through ws://localhost).
 *
 * Pure functions only: server, Electron main, web client and mobile share them.
 */

/** File under the server data dir holding the network-access setting and token hash. */
export const LOCAL_NETWORK_SETTINGS_FILE = 'local-network.json';

/** REST and WebSocket header carrying the pairing token. */
export const LOCAL_PAIRING_HEADER = 'x-agent-hub-pairing';

/** WebSocket query parameter carrying the pairing token (browsers cannot set upgrade headers). */
export const LOCAL_PAIRING_QUERY_PARAM = 'pairing';

/** Cookie set by the pair endpoint so iframes, images and same-origin sockets carry the token. */
export const LOCAL_PAIRING_COOKIE = 'ahub_pairing';

/** Error code on the 401 a non-loopback caller gets without a valid pairing token. */
export const LOCAL_PAIRING_REQUIRED_CODE = 'local_pairing_required';

/** Error code on the 403 for a Host header that does not name this machine. */
export const LOCAL_HOST_NOT_ALLOWED_CODE = 'local_host_not_allowed';

/** Error code on the 403 for a WebSocket upgrade from a foreign Origin. */
export const LOCAL_ORIGIN_NOT_ALLOWED_CODE = 'local_origin_not_allowed';

const LOOPBACK_HOST = '127.0.0.1';
const ALL_INTERFACES = '0.0.0.0';

/**
 * Address the bundled server listens on. In local mode the network-access
 * setting wins over `AGENT_HUB_HOST`: off means loopback even when the env
 * asks for `0.0.0.0`. Elsewhere the configured host is used unchanged.
 */
export function resolveLocalBindHost(opts: {
  localMode: boolean;
  networkAccess: boolean;
  configuredHost: string | null | undefined;
}): string {
  const configured = opts.configuredHost?.trim() || '';
  if (!opts.localMode) return configured || ALL_INTERFACES;
  if (!opts.networkAccess) return LOOPBACK_HOST;
  if (!configured || isLoopbackAddress(configured)) return ALL_INTERFACES;
  return configured;
}

/** Strip an IPv4-mapped IPv6 prefix and IPv6 brackets/zone ids. */
export function normalizeAddress(address: string | null | undefined): string {
  let a = (address ?? '').trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice('::ffff:'.length);
  return a;
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (octets.some((o) => !Number.isInteger(o) || o > 255)) return null;
  return octets;
}

/** 127.0.0.0/8, ::1 and their IPv4-mapped forms. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  const a = normalizeAddress(address);
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  const v4 = parseIpv4(a);
  return v4 !== null && v4[0] === 127;
}

/** Tailscale's CGNAT range, 100.64.0.0/10. */
export function isTailscaleAddress(address: string | null | undefined): boolean {
  const v4 = parseIpv4(normalizeAddress(address));
  return v4 !== null && v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
}

/** Tailscale MagicDNS names: `<machine>.<tailnet>.ts.net`. */
export function isTailscaleHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h.endsWith('.ts.net') && h.length > '.ts.net'.length;
}

/**
 * Split a Host header (or URL host) into hostname and port. Handles
 * `[::1]:3051` and bare IPv6. Returns null for an empty or malformed value.
 */
export function parseHostHeader(
  host: string | null | undefined,
): { hostname: string; port: string | null } | null {
  const raw = (host ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return null;
    const hostname = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return { hostname, port: rest ? rest.slice(1) : null };
  }
  const colons = raw.split(':').length - 1;
  if (colons > 1) return { hostname: raw, port: null };
  const [hostname, port] = raw.split(':');
  if (!hostname) return null;
  if (port !== undefined && !/^\d+$/.test(port)) return null;
  return { hostname: hostname.replace(/\.$/, ''), port: port ?? null };
}

export interface LocalHostPolicy {
  networkAccess: boolean;
  /** This machine's own interface addresses (LAN and Tailscale). */
  localAddresses: readonly string[];
  /** This machine's hostnames, e.g. `os.hostname()` and `<name>.local`. */
  localHostnames: readonly string[];
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

/** True when a Host header names this machine under the current policy. */
export function isAllowedLocalHost(
  host: string | null | undefined,
  policy: LocalHostPolicy,
): boolean {
  const parsed = parseHostHeader(host);
  if (!parsed) return false;
  const hostname = parsed.hostname;
  if (LOOPBACK_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) return true;
  if (!policy.networkAccess) return false;
  if (isTailscaleAddress(hostname) || isTailscaleHostname(hostname)) return true;
  const own = new Set(policy.localAddresses.map((a) => normalizeAddress(a)));
  if (own.has(normalizeAddress(hostname))) return true;
  return policy.localHostnames.some((n) => n.toLowerCase().replace(/\.$/, '') === hostname);
}

export interface LocalOriginPolicy {
  /** Host header of the upgrade request; it has already passed `isAllowedLocalHost`. */
  requestHost: string | null | undefined;
  /** Port the server listens on. */
  serverPort: number;
  /** Extra exact origins allowed, e.g. the Vite dev server in development. */
  extraOrigins: readonly string[];
  /**
   * Ports a dev client (Vite) serves the app on. Its page opens sockets
   * straight to the API port on the same hostname, so an origin on one of
   * these ports with the request's own hostname is the app too.
   */
  devClientPorts?: readonly number[];
}

function defaultPort(protocol: string): string {
  return protocol === 'https:' ? '443' : '80';
}

/**
 * True when a WebSocket upgrade may proceed given its Origin header.
 *
 * - No Origin: a non-browser client (Electron main, mobile, CLI). Allowed.
 * - Same origin as the request: the page was served by this server under the
 *   name the socket targets, and that name already passed the Host allowlist.
 * - A loopback origin on the server port when the request also names
 *   loopback (a page on localhost opening a socket to 127.0.0.1).
 * - One of the configured extra origins (dev client).
 *
 * Everything else is refused, including pages on other LAN or Tailscale
 * machines: being in the same tailnet says nothing about who served the page.
 */
export function isAllowedLocalOrigin(
  origin: string | null | undefined,
  policy: LocalOriginPolicy,
): boolean {
  if (origin === undefined || origin === null || origin === '') return true;
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (policy.extraOrigins.some((o) => o.trim().replace(/\/+$/, '') === trimmed)) return true;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const originHost = parseHostHeader(url.host);
  if (!originHost) return false;
  const originPort = url.port || defaultPort(url.protocol);
  const request = parseHostHeader(policy.requestHost);
  if (
    request &&
    request.hostname === originHost.hostname &&
    (request.port ?? defaultPort(url.protocol)) === originPort
  ) {
    return true;
  }
  if (
    request &&
    request.hostname === originHost.hostname &&
    (policy.devClientPorts ?? []).some((p) => String(p) === originPort)
  ) {
    return true;
  }
  return (
    isLoopbackHostHeader(url.host) &&
    isLoopbackHostHeader(policy.requestHost) &&
    originPort === String(policy.serverPort)
  );
}

/** Host header names this machine by a loopback name (localhost, 127.x, ::1). */
export function isLoopbackHostHeader(host: string | null | undefined): boolean {
  const parsed = parseHostHeader(host);
  if (!parsed) return false;
  const h = parsed.hostname;
  return h === 'localhost' || h.endsWith('.localhost') || isLoopbackAddress(h);
}

/** Pairing tokens carry this prefix so they can ride in the API key field. */
export const LOCAL_PAIRING_TOKEN_PREFIX = 'ahpair_';

export function looksLikePairingToken(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().startsWith(LOCAL_PAIRING_TOKEN_PREFIX);
}

/**
 * Loopback origins of a dev client served on another port (Vite on `PORT`,
 * e.g. 3050 for `npm run dev:client` or a pool port in a session preview).
 * Empty when the port is missing, invalid, or the server's own.
 */
export function devClientOrigins(clientPort: string | undefined, serverPort: number): string[] {
  const port = Number(clientPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === serverPort) return [];
  return [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
}

/** Append the pairing token to a WebSocket URL when one is set. */
export function withPairingQuery(wsUrl: string, token: string | null | undefined): string {
  const t = token?.trim();
  if (!t) return wsUrl;
  const sep = wsUrl.includes('?') ? '&' : '?';
  return `${wsUrl}${sep}${LOCAL_PAIRING_QUERY_PARAM}=${encodeURIComponent(t)}`;
}

/** Contents of `local-network.json`. The pairing token itself is never stored, only its hash. */
export interface LocalNetworkSettings {
  networkAccess: boolean;
  /** sha256 hex of the pairing token, or null before one is generated. */
  pairingTokenHash: string | null;
  pairingTokenCreatedAt: string | null;
  /** Set when an upgrade kept network access on; cleared once the owner dismisses the notice. */
  upgradeNoticePending: boolean;
}

/**
 * Settings for an install with no `local-network.json` yet. Fresh installs
 * start loopback-only. An install that already has a database was reachable
 * from the network before this setting existed, so it keeps network access
 * (now behind pairing) and gets a one-time notice explaining the change.
 */
export function defaultLocalNetworkSettings(opts: {
  existingInstall: boolean;
}): LocalNetworkSettings {
  return {
    networkAccess: opts.existingInstall,
    pairingTokenHash: null,
    pairingTokenCreatedAt: null,
    upgradeNoticePending: opts.existingInstall,
  };
}

/** Parse `local-network.json`; malformed fields fall back to the safe value. */
export function parseLocalNetworkSettings(raw: unknown): LocalNetworkSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const hash = typeof o.pairingTokenHash === 'string' ? o.pairingTokenHash : '';
  return {
    networkAccess: o.networkAccess === true,
    pairingTokenHash: /^[0-9a-f]{64}$/.test(hash) ? hash : null,
    pairingTokenCreatedAt:
      typeof o.pairingTokenCreatedAt === 'string' ? o.pairingTokenCreatedAt : null,
    upgradeNoticePending: o.upgradeNoticePending === true,
  };
}
