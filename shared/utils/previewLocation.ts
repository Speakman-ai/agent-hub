/**
 * The page the human is viewing in a session's preview pane.
 *
 * The preview proxy serves a script into proxied documents that posts
 * `{ type: PREVIEW_LOCATION_MESSAGE_TYPE, href, title }` to the embedding
 * Hub page; the web and mobile panes turn the href into an app route with
 * {@link previewRouteFromHref} and report it to the Hub.
 */

export const PREVIEW_LOCATION_MESSAGE_TYPE = 'agent-hub:preview-location';

/** Query parameters the Hub adds to the iframe URL; never part of the app's route. */
const HUB_QUERY_PARAMS = ['ticket', '_ah'];

const PROXY_MOUNT_RE = /^\/api\/sessions\/[^/]+\/preview\/proxy(?:\/p\/\d+)?(?=\/|$)/;

/**
 * The route within the preview app for an iframe href: the path-prefix
 * proxy mount and the Hub's own query parameters are removed. Null for a
 * non-http document such as `about:blank`.
 */
export function previewRouteFromHref(href: unknown): string | null {
  if (typeof href !== 'string' || !href) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname.replace(PROXY_MOUNT_RE, '') || '/';
  for (const name of HUB_QUERY_PARAMS) url.searchParams.delete(name);
  const search = url.searchParams.toString();
  return `${path}${search ? `?${search}` : ''}${url.hash}`;
}

export interface PreviewLocationMessage {
  route: string;
  title: string | null;
}

/** Parse a postMessage payload from the preview location script. */
export function parsePreviewLocationMessage(data: unknown): PreviewLocationMessage | null {
  if (!data || typeof data !== 'object') return null;
  const msg = data as { type?: unknown; href?: unknown; title?: unknown };
  if (msg.type !== PREVIEW_LOCATION_MESSAGE_TYPE) return null;
  const route = previewRouteFromHref(msg.href);
  if (!route) return null;
  return { route, title: typeof msg.title === 'string' && msg.title ? msg.title : null };
}

/** One report as sent to `PUT /api/sessions/:id/preview/viewing`. */
export interface PreviewViewingPayload {
  route: string | null;
  title?: string;
  viewerId: string;
  seq: number;
}

export interface PreviewViewingReporterOptions {
  /** Deliver one report; resolve true only when the Hub accepted it. */
  send: (payload: PreviewViewingPayload) => Promise<boolean>;
  debounceMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  /** Re-send the current page this often so the Hub knows the pane is still open. */
  renewMs?: number;
  /** Pane instance id; random by default. */
  viewerId?: string;
}

export interface PreviewViewingReporter {
  /** The human is now on this page. */
  report: (loc: PreviewLocationMessage) => void;
  /** The preview went away: stop, and clear the report if one may have landed. */
  dispose: () => void;
}

/** Matches the server's renewal window (`PREVIEW_VIEWING_RENEW_MS`). */
export const PREVIEW_VIEWING_RENEW_MS = 5 * 60 * 1000;

function locationKey(loc: PreviewLocationMessage): string {
  return `${loc.route}\n${loc.title ?? ''}`;
}

function randomViewerId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Keeps the Hub's record of the human's page in step with the latest
 * location. Every report carries this pane's id and a sequence number that
 * only grows, and the Hub ignores a report older than one it already has from
 * the pane, so arrival order never matters: a clear sent on dispose wins over
 * a page still in flight, and a fresh pane instance has its own id. A page
 * counts as delivered only when `send` says so; a failed delivery is retried
 * with backoff until it lands or a newer location replaces it. The current
 * page is re-sent every `renewMs` so the Hub keeps it while the pane is open.
 */
export function createPreviewViewingReporter(
  opts: PreviewViewingReporterOptions,
): PreviewViewingReporter {
  const debounceMs = opts.debounceMs ?? 400;
  const retryMinMs = opts.retryMinMs ?? 2000;
  const retryMaxMs = opts.retryMaxMs ?? 30000;
  const renewMs = opts.renewMs ?? PREVIEW_VIEWING_RENEW_MS;
  const viewerId = opts.viewerId ?? randomViewerId();
  let seq = 0;
  let desired: PreviewLocationMessage | null = null;
  /**
   * The page the Hub is known to hold for this pane, or null when unknown.
   * A request that was sent may have been applied even if its answer was
   * lost, so it is unknown from the moment a request starts until one
   * succeeds; anything compared against it is then sent again.
   */
  let delivered: string | null = null;
  let anySent = false;
  let inFlight = false;
  let disposed = false;
  let retryMs = retryMinMs;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush(false);
    }, ms);
  };

  const renew = setInterval(() => {
    if (!disposed && delivered !== null && !inFlight) void flush(true);
  }, renewMs);

  const flush = async (force: boolean) => {
    if (disposed || inFlight || !desired) return;
    const loc = desired;
    const key = locationKey(loc);
    if (key === delivered && !force) return;
    inFlight = true;
    anySent = true;
    delivered = null;
    let ok = false;
    try {
      ok = await opts.send({
        route: loc.route,
        ...(loc.title ? { title: loc.title } : {}),
        viewerId,
        seq: ++seq,
      });
    } catch {
      ok = false;
    }
    inFlight = false;
    if (disposed) return;
    if (ok) {
      delivered = key;
      retryMs = retryMinMs;
      if (desired && locationKey(desired) !== delivered) schedule(0);
      return;
    }
    if (desired && locationKey(desired) !== key) {
      schedule(0);
      return;
    }
    schedule(retryMs);
    retryMs = Math.min(retryMs * 2, retryMaxMs);
  };

  return {
    report(loc) {
      if (disposed) return;
      desired = loc;
      retryMs = retryMinMs;
      if (locationKey(loc) === delivered && !inFlight) {
        if (timer) clearTimeout(timer);
        timer = null;
        return;
      }
      schedule(debounceMs);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(renew);
      if (timer) clearTimeout(timer);
      timer = null;
      // Its seq is above every report this pane sent, so the Hub applies the
      // clear even if one of those lands after it.
      if (anySent) void opts.send({ route: null, viewerId, seq: ++seq }).catch(() => false);
    },
  };
}
