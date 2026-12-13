/**
 * SessionPreviewPane state from `agenthub_preview` WS events
 * (`server/preview/preview-block.ts`). Throttle iframe-activity touches to
 * once per `intervalMs`.
 */

import { getServerBase } from './connection';

/**
 * Discriminated-union state shape consumed by SessionPreviewPane.
 *
 *   { status: 'idle' }                                  — no event yet
 *   { status: 'starting',       previewId, target, route, agentReason } — block dispatched, runtime spawning
 *   { status: 'ready',  url, port, route, target, previewId, screenshotPath, agentReason }
 *     (`url` = fullUrl || previewUrl — the canonical URL to load in the iframe)
 *   { status: 'failed', error, logTail, previewId, target, route, agentReason }
 *   { status: 'unavailable', reason, wizard, wizardUrl, target, route, agentReason }
 *
 * Callers should switch on `status` for rendering. Unknown / malformed
 * events collapse to `{ status: 'idle' }` so the pane never crashes.
 */
/**
 * Append a cache-buster query param so iframe reloads after agent edits
 * fetch a fresh document even when ng serve HMR did not run yet.
 */
export function previewIframeSrc(url: any, bustToken: any) {
  if (!url || bustToken == null) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('_ah', String(bustToken));
    return u.toString();
  } catch {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}_ah=${encodeURIComponent(String(bustToken))}`;
  }
}

/**
 * The preview URL is routed through the Hub `/api/sessions/:id/preview/proxy/`
 * mount whenever the server has `publicUrl` set (remote browser
 * deployments). Local dev iframes still load `http://localhost:<port>`
 * directly and don't need an auth ticket.
 *
 * Returns the sessionId encoded in the URL on a hit, or `null` for any
 * non-proxy URL (including local-dev URLs and malformed inputs).
 */
export function previewProxySessionIdFromUrl(url: any) {
  if (!url || typeof url !== 'string') return null;
  // Path-prefix mode: /api/sessions/<sid>/preview/proxy/...
  let pathname: any;
  try {
    pathname = url.startsWith('/') ? url.split('?')[0] : new URL(url).pathname;
  } catch {
    return null;
  }
  const m = pathname.match(/^\/api\/sessions\/([^/]+)\/preview\/proxy(?:\/|$)/);
  if (m?.[1]) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }
  // Subdomain mode: https://<sid>.preview.<base>/...
  // The session id is the first DNS label (a UUID). Parse it from the
  // hostname so the ticket-mint flow knows which session to POST to.
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const label = host.split('.')[0];
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(label)) {
      return label;
    }
  } catch {
    // not a valid URL
  }
  return null;
}

/**
 * Add `?ticket=<ticket>` to a preview-proxy iframe URL. Used by
 * `SessionPreviewPane` after `POST /api/sessions/:id/preview/ticket`
 * returns. Preserves any existing query string (e.g. the cache-buster
 * appended by `previewIframeSrc`).
 */
export function withPreviewTicket(url: any, ticket: any, { origin }: any = {}) {
  if (!url || !ticket) return url;
  try {
    const browsingOrigin = resolvePreviewBrowsingOrigin(origin);
    const u = new URL(url, browsingOrigin ?? undefined);
    u.searchParams.set('ticket', ticket);
    return u.toString();
  } catch {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}ticket=${encodeURIComponent(ticket)}`;
  }
}

/**
 * Origin the Hub SPA is using for API calls (same-origin local mode, or
 * configured remote URL). Returns `null` in non-browser test environments
 * when no `origin` override is passed.
 */
export function resolvePreviewBrowsingOrigin(originOverride?: any) {
  if (originOverride) return originOverride;
  if (typeof window === 'undefined') return null;
  const base = getServerBase();
  if (base) {
    try {
      return new URL(base).origin;
    } catch {
      return null;
    }
  }
  return window.location.origin;
}

/**
 * Loopback hostnames a direct-port preview URL may carry. The server emits
 * `http://localhost:<port>` (preview-public-url.ts) and dev-server ports come
 * out as `http://localhost:<hostPort>`, but be liberal about what counts as
 * loopback so an IPv4/IPv6 variant is handled too.
 */
function isLoopbackHostname(hostname: any) {
  if (typeof hostname !== 'string') return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Direct-port preview URLs are emitted by the server as `http://localhost:<port>`
 * (see server/preview/preview-public-url.ts). That literal only resolves to the
 * Hub host when the SPA runs on the same machine as the server. When the Hub is
 * opened from a remote host (e.g. http://192.168.50.127:8080), `localhost` points
 * at the *browser's* machine and the preview shows "localhost refused to connect".
 *
 * Swap the loopback hostname for the host the SPA is actually talking to
 * (`getServerBase()` / `window.location`), keeping the docker-published port and
 * scheme. No-op when the browsing host is itself loopback (local dev / Electron)
 * or when the URL isn't a bare loopback URL — proxy/subdomain URLs are handled by
 * `resolvePreviewBrowserUrl` and must not be touched here.
 */
export function rewriteLoopbackPreviewUrl(url: any, originOverride?: any) {
  if (!url || typeof url !== 'string') return url;
  // Only bare direct-port URLs; proxy/subdomain URLs route through
  // resolvePreviewBrowserUrl and carry a session id.
  if (previewProxySessionIdFromUrl(url)) return url;
  const browsingOrigin = resolvePreviewBrowsingOrigin(originOverride);
  if (!browsingOrigin) return url;
  let browsingHost: string;
  try {
    browsingHost = new URL(browsingOrigin).hostname;
  } catch {
    return url;
  }
  // SPA loaded on the same machine as the server — `localhost` already
  // resolves correctly, leave the URL alone.
  if (isLoopbackHostname(browsingHost)) return url;
  try {
    const u = new URL(url);
    if (!isLoopbackHostname(u.hostname)) return url;
    u.hostname = browsingHost;
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * UUID label check for subdomain-mode session ids — mirror of the server-
 * side `SESSION_ID_LABEL_RE` in `server/preview/preview-subdomain-host.ts`.
 * Kept in sync so a session id the server WILL parse out of the Host is
 * the same shape this client builds into the URL. Diverging would mean
 * the iframe loads at a host the server refuses to dispatch.
 */
const SESSION_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Scheme for a subdomain preview iframe.
 *
 * Hosted deployments always use HTTPS (wildcard ACM cert + Secure
 * cookies). An HTTP Hub — whatever hostname the operator published,
 * not a product domain — has no wildcard cert and the compose nginx
 * vhost only listens on :80, so the iframe must keep `http:`.
 *
 * A Vite client on `http://localhost:3050` talking to a hosted Hub
 * still emits `https:` unless `/api/config` says the Hub itself is
 * HTTP (`insecure: true`).
 */
export function subdomainPreviewScheme(
  origin: string | null | undefined,
  opts?: { insecure?: boolean },
): 'http' | 'https' {
  if (origin && typeof origin === 'string') {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'https:') return 'https';
      if (parsed.protocol === 'http:') {
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        const loopback = isLoopbackHostname(host);
        // Any HTTP Hub origin the browser is actually on (LAN DNS, `/etc/hosts`,
        // `*.local`, …) — do not special-case one lab hostname.
        if (!loopback) return 'http';
        // Loopback SPA (Vite / Electron) follows the Hub's published protocol
        // so `http://localhost` + a hosted wildcard stays https.
        return opts?.insecure ? 'http' : 'https';
      }
    } catch {
      return opts?.insecure ? 'http' : 'https';
    }
  }
  return opts?.insecure ? 'http' : 'https';
}

/** Non-default `:port` baked into a derived base (`preview.hub.local:8080`). */
function previewBasePortSuffix(base: string): { host: string; portSuffix: string } {
  const m = base.match(/^(.*):(\d+)$/);
  if (m) return { host: m[1], portSuffix: `:${m[2]}` };
  return { host: base, portSuffix: '' };
}

/**
 * When the derived/explicit base has no port, keep a non-default port from
 * the Hub origin (`http://hub.local:8080` → iframe `:8080`). Never take the
 * port from a loopback SPA origin — that's Vite on :3050, not the Hub.
 */
function hubOriginPortSuffix(origin: string | null | undefined): string {
  if (!origin || typeof origin !== 'string') return '';
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isLoopbackHostname(host)) return '';
    if (!parsed.port) return '';
    if (parsed.protocol === 'http:' && parsed.port === '80') return '';
    if (parsed.protocol === 'https:' && parsed.port === '443') return '';
    return `:${parsed.port}`;
  } catch {
    return '';
  }
}

/**
 * Build the subdomain iframe URL `<scheme>://<sid>.<base>/<original-path>`
 * for subdomain-mode previews. Returns `null` when `subdomainBase` is
 * unset (subdomain mode off) or when `sessionId` doesn't match the
 * UUID shape the server requires.
 *
 * The "original-path" is what's after `/api/sessions/<sid>/preview/proxy`
 * in the path-prefix URL — we strip that prefix so the dev server
 * sees `/` (its default base) and emits asset URLs accordingly.
 *
 * `origin` is the parent Hub origin. Local-docker HTTP Hubs keep `http:`;
 * everything else stays `https:`.
 *
 * Exported for testability; the higher-level `resolvePreviewBrowserUrl`
 * decides whether to call it based on the per-server config.
 */
export function buildSubdomainPreviewUrl(
  pathPrefixUrl: any,
  sessionId: any,
  subdomainBase: any,
  origin?: string | null,
  insecure?: boolean,
) {
  if (!subdomainBase) return null;
  if (!sessionId || !SESSION_ID_UUID_RE.test(sessionId)) return null;
  const cleanBase = subdomainBase
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!cleanBase) return null;
  let pathname = '/';
  let search = '';
  let hash = '';
  try {
    const u = new URL(pathPrefixUrl, 'https://placeholder.invalid');
    pathname = u.pathname;
    search = u.search;
    hash = u.hash;
  } catch {
    // Relative URL with no base — pull pieces out by hand.
    const [pathPart, rest] = pathPrefixUrl.split('?', 2);
    pathname = pathPart;
    if (rest) {
      const [q, h] = rest.split('#', 2);
      search = `?${q}`;
      if (h) hash = `#${h}`;
    }
  }
  // Strip the path-prefix mount (`/api/sessions/<sid>/preview/proxy`,
  // plus the `/p/<internalPort>` sub-mount for an extra portMap entry)
  // from the start of the pathname; what remains is what the dev server
  // should see. The captured port becomes a `<port>--` hostname prefix,
  // so an extra port gets its own origin rendering at `/` rather than
  // being flattened onto the primary's subdomain under a bogus path.
  const mountRe = new RegExp(`^/api/sessions/[^/]+/preview/proxy(?:/p/([0-9]+))?(?=/|$)`);
  const mountMatch = pathname.match(mountRe);
  const innerPath = pathname.replace(mountRe, '') || '/';
  const normalisedInner = innerPath.startsWith('/') ? innerPath : `/${innerPath}`;
  const internalPort = mountMatch?.[1] ? Number(mountMatch[1]) : null;
  if (internalPort !== null && !(internalPort >= 1 && internalPort <= 65535)) return null;
  const hostLabel =
    internalPort === null ? sessionId.toLowerCase() : `${internalPort}--${sessionId.toLowerCase()}`;
  const scheme = subdomainPreviewScheme(origin, { insecure });
  const { host, portSuffix: basePort } = previewBasePortSuffix(cleanBase);
  const portSuffix = basePort || hubOriginPortSuffix(origin);
  return `${scheme}://${hostLabel}.${host}${portSuffix}${normalisedInner}${search}${hash}`;
}

/**
 * Turn a Hub preview-proxy URL (relative or absolute) into an absolute URL
 * the iframe should actually load. Two outcomes:
 *
 *   - When `subdomainBase` is set, return the subdomain URL
 *     `<scheme>://<sid>.<base>/<inner-path>`. Scheme is `https` on hosted
 *     Hubs and the parent Hub protocol on local Docker (no wildcard cert).
 *
 *   - Otherwise, return the same Hub-origin path-prefix URL the server
 *     emitted, normalised to the browsing origin so it works even when
 *     server `publicUrl` doesn't match the host the user loaded the SPA
 *     from. This is the back-compat default.
 */
export function resolvePreviewBrowserUrl(url: any, { origin, subdomainBase, insecure }: any = {}) {
  if (!url || typeof url !== 'string') return url;
  const sessionId = previewProxySessionIdFromUrl(url);
  if (!sessionId) return url;

  const browsingOrigin = resolvePreviewBrowsingOrigin(origin);

  // Subdomain mode wins when configured. Falls back to path-prefix if
  // the helper refuses to build (non-UUID session id, bad base, etc.).
  if (subdomainBase) {
    const subUrl = buildSubdomainPreviewUrl(url, sessionId, subdomainBase, origin, insecure);
    if (subUrl) return subUrl;
  }
  if (!browsingOrigin) return url;

  try {
    const u = new URL(url, browsingOrigin);
    if (u.origin !== browsingOrigin) {
      return `${browsingOrigin}${u.pathname}${u.search}${u.hash}`;
    }
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Coerce a raw `event.ports` payload into a clean array of preview port
 * entries. Drops anything without a usable `internalPort` + `url` so the
 * selector never renders a broken option. Primary entry is floated first so
 * the default selection matches the pane's primary URL.
 */
export function normalizePreviewPorts(raw: any) {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      internalPort: typeof p.internalPort === 'number' ? p.internalPort : null,
      label: typeof p.label === 'string' && p.label ? p.label : null,
      primary: p.primary === true,
      url: typeof p.url === 'string' ? p.url : '',
    }))
    .filter((p: any) => p.internalPort != null && p.url);
  return cleaned.sort((a: any, b: any) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0));
}

/**
 * Sidebar preview indicator — the small pill on a session row that mirrors
 * the background-shell watch pill. Two live states only:
 *
 *   - `building` — the dev server is spawning/booting (optimistic
 *     `preview_starting` seed, or the `preview_starting` WS frame). Renders a
 *     pulsing icon, the preview analogue of "running shell command".
 *   - `ready`    — a dev server is attached and serving (`preview` frame).
 *
 * Error / unavailable / stopped states return null: they are transient and
 * the pane already surfaces them, so a persistent sidebar pill would be
 * misleading. Returning null (not a zeroed object) keeps call sites honest —
 * the pill should not render when there is nothing in flight or attached.
 *
 * `starting` is the optimistic flag from `previewStartingBySession[sid]`,
 * set on the Start-preview click before the first WS frame lands. It wins so
 * the pill appears immediately, matching the pane's synthetic seed.
 */
export type PreviewIndicatorStatus = 'building' | 'ready';

export interface PreviewIndicator {
  status: PreviewIndicatorStatus;
}

export function derivePreviewIndicator(event: any, starting?: boolean): PreviewIndicator | null {
  if (starting) return { status: 'building' };
  if (!event || typeof event !== 'object') return null;
  if (event.kind === 'preview_starting') return { status: 'building' };
  if (event.kind === 'preview') return { status: 'ready' };
  return null;
}

/** Tooltip copy for the sidebar preview pill. */
export function previewIndicatorTitle(indicator: PreviewIndicator): string {
  return indicator.status === 'building'
    ? 'Building preview — the dev server is starting for this session.'
    : 'Preview running — a dev server is attached to this session.';
}

export function derivePaneState(event: any) {
  if (!event || typeof event !== 'object') return { status: 'idle' };
  const { kind, target, route, agentReason, previewId } = event;
  if (kind === 'preview') {
    const url = event.fullUrl || event.previewUrl || '';
    return {
      status: 'ready',
      url,
      port: typeof event.port === 'number' ? event.port : null,
      // Multi-port dev servers ship a `ports` array (primary first); the pane
      // renders a selector when it has >1 entry. Single-port previews omit it,
      // so this defaults to [] and the pane behaves exactly as before.
      ports: normalizePreviewPorts(event.ports),
      route: route || '/',
      target: target || null,
      previewId: previewId || '',
      screenshotPath: event.screenshotPath || null,
      agentReason: agentReason || '',
      logTail: Array.isArray(event.logTail) ? event.logTail : [],
    };
  }
  if (kind === 'preview_failed') {
    return {
      status: 'failed',
      error: event.error || 'preview failed',
      logTail: Array.isArray(event.logTail) ? event.logTail : [],
      previewId: previewId || '',
      target: target || null,
      route: route || '/',
      agentReason: agentReason || '',
    };
  }
  if (kind === 'preview_unavailable') {
    return {
      status: 'unavailable',
      reason: event.unavailableReason || 'no-pr-env',
      wizard: event.wizard || null,
      wizardUrl: event.wizardUrl || null,
      target: target || null,
      route: route || '/',
      agentReason: agentReason || '',
    };
  }
  // `preview_starting` — emitted by handlePreviewBlock once after spawn
  // and then periodically while the runtime is still booting, each time
  // carrying the current stdout/stderr tail so the pane can render boot
  // output in real time instead of only on success/failure.
  if (kind === 'preview_starting') {
    return {
      status: 'starting',
      previewId: previewId || '',
      target: target || null,
      route: route || '/',
      agentReason: agentReason || '',
      logTail: Array.isArray(event.logTail) ? event.logTail : [],
      previewUrl: event.previewUrl || '',
      port: typeof event.port === 'number' ? event.port : null,
    };
  }
  return { status: 'idle' };
}

/**
 * Build a throttled activity-touch caller. The returned `notify()` invokes
 * `callback()` at most once per `intervalMs`. Subsequent calls within the
 * window are dropped. Test-friendly: pass `now` to override `Date.now`.
 *
 * Why: AC requires touch-on-activity (focus/blur/mousemove) to be
 * debounced to ~30 s so a fast-moving cursor doesn't melt the runtime.
 */
export function createActivityTouch(
  callback: any,
  intervalMs: any = 30_000,
  now: any = () => Date.now(),
) {
  // Start "infinitely far in the past" so the first call always fires
  // regardless of where the caller's clock starts.
  let last = Number.NEGATIVE_INFINITY;
  return function notify() {
    const ts = now();
    if (ts - last < intervalMs) return false;
    last = ts;
    try {
      callback();
    } catch {
      // Touch failures are non-fatal — keep the clock advanced so we
      // don't burst-retry on every mousemove after an error.
    }
    return true;
  };
}

/**
 * localStorage key for the pane open/closed state, scoped per session.
 * Exposed so tests don't have to duplicate the key format.
 */
export function paneOpenStorageKey(sessionId: any) {
  if (!sessionId) return null;
  return `previewPaneOpen:${sessionId}`;
}

/**
 * localStorage key for the pane width (px). The pane is resizable and we
 * persist the user's preferred width across reloads, scoped per session
 * so a wide multi-monitor session doesn't drag a narrow laptop one wider.
 */
export function paneWidthStorageKey(sessionId: any) {
  if (!sessionId) return null;
  return `previewPaneWidth:${sessionId}`;
}

/**
 * localStorage key for the in-session design pane width (px). Scoped per
 * session like the preview pane so each session keeps its own preferred
 * width. `variant` separates the two design surfaces — a linked Design
 * Studio canvas (`'linked'`) vs a design-mode worktree canvas (`'mode'`) —
 * so flipping a session between them doesn't share one width.
 */
export function designPaneWidthStorageKey(sessionId: any, variant = 'linked') {
  if (!sessionId) return null;
  return `designPaneWidth:${variant}:${sessionId}`;
}

/** Default width (px) for the in-session design panes. */
export const DEFAULT_DESIGN_PANE_WIDTH = 520;

/** Minimum width (px) for the in-session design panes. */
export const MIN_DESIGN_PANE_WIDTH = 320;

/**
 * Absolute maximum width (px) for the in-session design panes — the ceiling
 * for the *stored* preference. The rendered/operable width is additionally
 * capped to a fraction of the viewport by `useResizablePaneWidth`, so a width
 * persisted on a wide monitor can't overflow or crush the chat on a narrower
 * laptop/tablet. Keep this as the upper bound; the responsive cap lives in the
 * hook.
 */
export const MAX_DESIGN_PANE_WIDTH = 1200;

/** Best-effort preview id from a stored `agenthub_preview` WS payload. */
export function previewIdFromEvent(event: any) {
  if (!event || typeof event !== 'object') return '';
  const id = event.previewId;
  return typeof id === 'string' ? id : '';
}

/** Drop per-session preview pane prefs from localStorage (archive / delete). */
export function clearSessionPreviewStorage(sessionId: any) {
  if (!sessionId) return;
  try {
    const openKey = paneOpenStorageKey(sessionId);
    const widthKey = paneWidthStorageKey(sessionId);
    if (openKey) window.localStorage.removeItem(openKey);
    if (widthKey) window.localStorage.removeItem(widthKey);
    for (const variant of ['linked', 'mode']) {
      const designKey = designPaneWidthStorageKey(sessionId, variant);
      if (designKey) window.localStorage.removeItem(designKey);
    }
  } catch {
    /* storage unavailable */
  }
}

/**
 * Default pane width in pixels. Used as the `useState` initial value in
 * SessionPreviewPane and as the `fallback` in `clampPaneWidth`, so the two
 * stay in sync from a single source of truth.
 */
export const DEFAULT_PANE_WIDTH = 560;

/**
 * Device-width presets for the preview pane's snap buttons. Each width is the
 * device's CSS (logical) viewport width in portrait, matching the values Chrome
 * DevTools' device toolbar uses. Clicking a preset sets the pane width to the
 * device width (still passed through `clampPaneWidth`, so a preset outside the
 * [min, max] bounds is clamped rather than rejected). Resizing by drag is
 * unaffected — these are just shortcuts to common widths.
 *
 * Single source of truth so the component and its tests don't drift on the
 * exact pixel values.
 */
export const PREVIEW_DEVICE_PRESETS = [
  { id: 'iphone', label: 'iPhone', width: 390 },
  { id: 'ipad-mini', label: 'iPad mini', width: 768 },
  { id: 'ipad', label: 'iPad', width: 820 },
] as const;

export type PreviewDevicePreset = (typeof PREVIEW_DEVICE_PRESETS)[number];

/**
 * Whether a project can start a session preview at all.
 *
 * A preview is driven by the managed dev-server process (`prEnv.devServer`),
 * so a non-empty `startCommand` is the whole gate. This mirrors the server
 * gate in `start-session-preview.ts` / `preview-block.ts` — keep the two in
 * sync or the Start button and the runtime will disagree.
 */
export function isPreviewConfigured(project: any) {
  const startCommand = project?.prEnv?.devServer?.startCommand;
  return typeof startCommand === 'string' && startCommand.trim().length > 0;
}

/**
 * True when the project configures a `buildCommand`. Only then is the
 * Rebuild-vs-Restart-Server split meaningful — without a build step both
 * paths just re-run `startCommand`, so the launch control stays a single
 * button.
 */
export function hasDevServerBuildCommand(project: any) {
  const buildCommand = project?.prEnv?.devServer?.buildCommand;
  return typeof buildCommand === 'string' && buildCommand.trim().length > 0;
}

/**
 * Decide whether the SessionPreviewPane should be visible for the active
 * session.
 *
 * Policy (UX rule): the pane is **hidden by default** and only appears
 * once a preview is actually building (status `starting`) or available
 * (status `ready` / `failed` / `unavailable`). A bare session in a
 * preview-capable project no longer pops the pane open with an empty
 * "no app loaded here" placeholder — the user opens it by clicking the
 * Start preview button below the chat, which seeds a synthetic
 * `preview_starting` event into `activePreviewEvent`.
 *
 *   - `activeSessionId`     — current session id (falsy → hidden).
 *   - `project`             — `activeChatProject` row; we look at
 *                             `project.prEnv.devServer.startCommand`
 *                             to decide whether the project supports
 *                             previews at all.
 *   - `activePreviewEvent`  — the latest `agenthub_preview` WS payload
 *                             for this session (falsy → hidden).
 *   - `paneOpenBySession`   — the `previewPaneOpenBySession` map; an
 *                             explicit `false` keeps the pane hidden so
 *                             the user's close gesture is honored.
 */
export function shouldShowSessionPreviewPane({
  activeSessionId,
  project,
  activePreviewEvent,
  paneOpenBySession,
}: any = {}) {
  if (!activeSessionId) return false;
  // Share the Start-button gate so the two can never disagree: a project the
  // button lets you start must have a pane to render the streamed boot and
  // terminal output into. A desktop-run session's preview is an app the user
  // runs on their machine, detected by port, so it needs no project config.
  if (!isPreviewConfigured(project) && !localPreviewMachine(activePreviewEvent)) return false;
  if (!activePreviewEvent) return false;
  if (paneOpenBySession && paneOpenBySession[activeSessionId] === false) return false;
  return true;
}

/**
 * The address the Code view's Browser tab opens for a ready preview event, or
 * null while there is nothing to show. It follows the pane's iframe address:
 * a desktop-run preview as the owner's `http://localhost:<port>`, a direct-port
 * Hub preview with a bare loopback host rewritten to the browsing host, and a
 * Hub-proxied one resolved against the Hub origin (the subdomain base when the
 * Hub publishes one). The browser still applies its own address policy.
 */
export function previewUrlForCodeView(
  event: any,
  routing: { origin?: string | null; subdomainBase?: string | null; insecure?: boolean } = {},
): string | null {
  if (!event || typeof event !== 'object' || event.kind !== 'preview') return null;
  const raw =
    typeof event.fullUrl === 'string' && event.fullUrl
      ? event.fullUrl
      : typeof event.previewUrl === 'string'
        ? event.previewUrl
        : '';
  if (!raw) return null;
  if (localPreviewMachine(event)) return raw;
  const origin = routing.origin || undefined;
  const resolved = previewProxySessionIdFromUrl(raw)
    ? resolvePreviewBrowserUrl(raw, {
        origin,
        subdomainBase: routing.subdomainBase || undefined,
        insecure: routing.insecure === true,
      })
    : rewriteLoopbackPreviewUrl(raw, origin);
  return typeof resolved === 'string' && resolved ? resolved : null;
}

/**
 * The ready preview's dev server on its loopback port, with the event's route,
 * or null when the event names no port. The desktop app opens this instead of
 * `previewUrlForCodeView` when that address turns out to be this machine.
 */
export function previewLocalUrlForCodeView(event: any): string | null {
  if (!event || typeof event !== 'object' || event.kind !== 'preview') return null;
  const port = event.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const route = typeof event.route === 'string' ? event.route.trim() : '';
  const path = !route || route === '/' ? '/' : route.startsWith('/') ? route : `/${route}`;
  return `http://localhost:${port}${path}`;
}

/** The machine a desktop-run session's preview runs on, or null for a Hub preview. */
export function localPreviewMachine(
  event: any,
): { machineId: string; machineName: string | null } | null {
  const runsOn = event && typeof event === 'object' ? event.runsOn : null;
  if (!runsOn || typeof runsOn.machineId !== 'string' || !runsOn.machineId) return null;
  return {
    machineId: runsOn.machineId,
    machineName: typeof runsOn.machineName === 'string' ? runsOn.machineName : null,
  };
}

/**
 * Where this window can show a preview event from:
 * - `hub`: a normal Hub preview (proxy or rewritten loopback URL).
 * - `here`: a desktop-run session on this machine; load `http://localhost:<port>` as is.
 * - `elsewhere`: a desktop-run session on another machine, or a plain browser
 *   that cannot reach that machine's localhost.
 */
export function previewAccess(
  event: any,
  electronApi?: { desktopRunnerMachineId?: unknown } | null,
): 'hub' | 'here' | 'elsewhere' {
  const machine = localPreviewMachine(event);
  if (!machine) return 'hub';
  const here = electronApi?.desktopRunnerMachineId;
  return typeof here === 'string' && here === machine.machineId ? 'here' : 'elsewhere';
}

/**
 * Apply a polled desktop-run preview event to the per-session map: store a
 * fetched event, and clear a stored desktop preview when nothing runs any more.
 * Returns `prev` unchanged when nothing changed, so React skips the render.
 */
export function nextLocalPreviewEvents(prev: Record<string, any>, sessionId: string, fetched: any) {
  const current = prev[sessionId];
  if (fetched && typeof fetched === 'object') {
    if (current && JSON.stringify(current) === JSON.stringify(fetched)) return prev;
    return { ...prev, [sessionId]: fetched };
  }
  if (!localPreviewMachine(current)) return prev;
  const next = { ...prev };
  delete next[sessionId];
  return next;
}

/** How often an open desktop-run session re-asks for its preview (also keeps port detection on). */
export const LOCAL_PREVIEW_POLL_MS = 20_000;

/**
 * REST path (relative to the `/api` base) for the preview-state
 * hydration endpoint. The client calls this to re-request the
 * authoritative preview event for a session when its pane is stuck on
 * `preview_starting` — e.g. a live `ready` WS frame was dropped while
 * the socket stayed open, so no reconnect fired and the WS
 * connect-snapshot never replayed.
 */
export function previewStateApiPath(sessionId: any) {
  return `/sessions/${sessionId}/preview/state`;
}

/**
 * Decide how to reconcile a pane's CURRENT preview event with the
 * authoritative event returned by `GET /preview/state`. The rules are
 * deliberately conservative so hydration only ever *advances* a stuck
 * pane and never fights the live WS event stream:
 *
 *   - Only a pane currently on `preview_starting` is a candidate — a
 *     pane that already advanced (`preview` / `preview_failed` / idle)
 *     is left untouched so we never downgrade fresher live state.
 *   - The fetched event must be terminal (`preview` or `preview_failed`)
 *     to apply. A fetched `preview_starting` carries no advancement, so
 *     we keep the current event (which may hold a fresher live logTail).
 *   - Run identity is resolved by the caller and this reducer together:
 *       · When the current run already has a `previewId` (the real WS
 *         `preview_starting` has landed), require a positive match — a
 *         delayed terminal for an OLDER id is dropped. This covers
 *         WS-driven restarts that don't bump the client start-generation.
 *       · When the current run is the synthetic seed (empty `previewId`,
 *         set on the Start-preview click before any WS frame arrives), we
 *         cannot match by id, so we apply the fetched terminal to let the
 *         pane converge even when the `preview_starting` frame itself was
 *         dropped. The stale-response race for this no-id case is handled
 *         by the CALLER's start-generation guard (it discards a response
 *         issued for a run the user has since restarted away from) — see
 *         the reconcile effect in App.jsx. Without that guard this branch
 *         would be unsafe; with it, the seed converges without reopening
 *         the race.
 *
 * Returns the event that should be stored for the session — either the
 * `fetched` event (when it advances state) or the `current` reference
 * unchanged (so callers can bail without a re-render).
 */
export function reconcilePreviewEvent(current: any, fetched: any) {
  if (!current || current.kind !== 'preview_starting') return current;
  if (!fetched || typeof fetched !== 'object') return current;
  if (fetched.kind !== 'preview' && fetched.kind !== 'preview_failed') return current;
  const curId = current.previewId;
  // Identifiable current run → only a same-id terminal may apply.
  if (curId) return curId === fetched.previewId ? fetched : current;
  // Synthetic seed (no id) → apply; the caller's start-generation guard
  // owns staleness so this can't clobber a newer restart.
  return fetched;
}

/**
 * The synthetic `preview_starting` seed the UI shows between the
 * Start-preview click and the first WS frame. It has no `previewId`
 * because the group id is minted server-side during async boot. Exported
 * so the reconcile path and tests share one definition.
 */
export const SYNTHETIC_PREVIEW_STARTING_SEED = {
  type: 'agenthub_preview',
  kind: 'preview_starting',
  previewId: '',
} as Record<string, any>;

/**
 * Full decision for a `GET /preview/state` hydration response. Folds the
 * start-generation staleness guard together with `reconcilePreviewEvent`.
 * The reconcile effect in App.jsx is then a thin wiring layer.
 *
 * The start-generation (`seqAtRequest` captured before the request,
 * `currentSeq` read at apply time) is the identity signal for the no-id
 * synthetic seed: if the user (re)started the preview while the request
 * was in flight the generation advances and we discard the response, so a
 * terminal event for an older run can never clobber the newer one. When
 * the generation is unchanged the response is authoritative for the run
 * on screen, so `reconcilePreviewEvent` may safely converge the seed.
 *
 * @param {object|null|undefined} currentEvent stored WS event for the
 *   session, or null/undefined when only the synthetic seed exists.
 * @param {boolean} seeded whether the optimistic synthetic seed is set.
 * @param {*} fetched the `event` from `/preview/state` (or null).
 * @param {number} seqAtRequest start generation when the poll was issued.
 * @param {number} currentSeq start generation now (at apply time).
 * @returns {{event: object}|null} the event to store, or null to leave
 *   the session's state unchanged.
 */
export function resolvePreviewHydration({
  currentEvent,
  seeded,
  fetched,
  seqAtRequest,
  currentSeq,
}: any) {
  if (!fetched || typeof fetched !== 'object') return null;
  // Stale: the run the response describes is no longer the one on screen.
  if (seqAtRequest !== currentSeq) return null;
  const current = currentEvent ?? (seeded ? SYNTHETIC_PREVIEW_STARTING_SEED : null);
  const next = reconcilePreviewEvent(current, fetched);
  if (next === current) return null;
  return { event: next };
}

/**
 * Validate a pane width pulled from localStorage. Returns the clamped
 * number on success, or `null` if the input is unusable.
 */
export function clampPaneWidth(
  value: any,
  { min = 320, max = 1400, fallback = DEFAULT_PANE_WIDTH }: any = {},
) {
  // null / undefined / empty-string read out of localStorage means
  // "never persisted" — return the fallback rather than coercing to 0
  // and then clamping up to `min`.
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (Number.isNaN(n)) return fallback;
  // Infinity is technically out of bounds — clamp it like any other
  // too-large value so callers using `clampPaneWidth(Infinity, {max})`
  // get the ceiling, not the fallback.
  if (n === Number.POSITIVE_INFINITY) return max;
  if (n === Number.NEGATIVE_INFINITY) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Height (px) of the Terminal panel in the preview pane footer. One value for
 * every session: a preferred terminal height is a per-user habit, not a
 * per-session one.
 */
export const TERMINAL_HEIGHT_STORAGE_KEY = 'previewTerminalHeight';
export const DEFAULT_TERMINAL_HEIGHT = 352;
export const MIN_TERMINAL_HEIGHT = 160;

/**
 * Validate a stored terminal height preference without applying the viewport
 * cap, so loading in a small window never shrinks the saved choice. The cap
 * belongs to the rendered height (`clampTerminalHeight`).
 */
export function parseTerminalHeightPreference(value: unknown): number {
  if (value === null || value === undefined || value === '') return DEFAULT_TERMINAL_HEIGHT;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TERMINAL_HEIGHT;
  return Math.max(MIN_TERMINAL_HEIGHT, Math.round(n));
}

/**
 * Clamp a terminal height to [MIN_TERMINAL_HEIGHT, 85% of the viewport] so a
 * drag can never push the iframe and header off screen.
 */
export function clampTerminalHeight(value: unknown, viewportHeight?: number): number {
  const vh =
    typeof viewportHeight === 'number' && Number.isFinite(viewportHeight)
      ? viewportHeight
      : typeof window !== 'undefined'
        ? window.innerHeight
        : 0;
  const max = Math.max(MIN_TERMINAL_HEIGHT, Math.floor(vh * 0.85));
  const fallback = Math.min(DEFAULT_TERMINAL_HEIGHT, max);
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (Number.isNaN(n)) return fallback;
  return Math.round(Math.min(max, Math.max(MIN_TERMINAL_HEIGHT, n)));
}
