/**
 * What a DevTools protocol recorder keeps about a page, independent of the
 * browser it runs in: record shapes, default limits, the masking rules applied
 * before an agent reads a record, and how console arguments (protocol
 * RemoteObjects) become text. The Electron debug browser records with these
 * today; the Hub's cloud browser can offer the same records from its own
 * protocol session.
 *
 * Masking covers headers, cookies and URLs only. Console text, WebSocket
 * payloads and request or response bodies are passed through as the page
 * produced them; nothing parses them for secrets.
 */

/** Buffers a recorder keeps per tab. */
export type CaptureBufferName = 'console' | 'exceptions' | 'network' | 'websocket' | 'navigations';

export const CAPTURE_BUFFERS: readonly CaptureBufferName[] = [
  'console',
  'exceptions',
  'network',
  'websocket',
  'navigations',
];

export interface CaptureBufferLimit {
  maxEntries: number;
  /** Estimated bytes (JSON length) of the entries kept. */
  maxBytes: number;
}

export interface CaptureLimits {
  buffers: Record<CaptureBufferName, CaptureBufferLimit>;
  /** Every buffer of every tab together; the oldest entries of the fullest buffer go first. */
  maxTotalBytes: number;
  /** One rendered console argument. */
  maxArgChars: number;
  /** Arguments kept per console message. */
  maxArgs: number;
  /** A console message's text after formatting. */
  maxMessageChars: number;
  maxStackFrames: number;
  /** One header value; longer values are cut. */
  maxHeaderValueChars: number;
  maxHeaders: number;
  maxUrlChars: number;
  /** Characters of a WebSocket text frame kept as a preview. */
  maxFramePreviewChars: number;
  /** Redirect hops kept per request. */
  maxRedirects: number;
  /** Default cap of a body fetched on demand. */
  maxBodyBytes: number;
}

export const DEFAULT_CAPTURE_LIMITS: CaptureLimits = Object.freeze({
  buffers: Object.freeze({
    console: { maxEntries: 1000, maxBytes: 1_000_000 },
    exceptions: { maxEntries: 200, maxBytes: 400_000 },
    network: { maxEntries: 1000, maxBytes: 3_000_000 },
    websocket: { maxEntries: 1000, maxBytes: 1_000_000 },
    navigations: { maxEntries: 200, maxBytes: 200_000 },
  }),
  maxTotalBytes: 32_000_000,
  maxArgChars: 1000,
  maxArgs: 20,
  maxMessageChars: 4000,
  maxStackFrames: 20,
  maxHeaderValueChars: 4096,
  maxHeaders: 100,
  maxUrlChars: 4096,
  maxFramePreviewChars: 1024,
  maxRedirects: 20,
  maxBodyBytes: 256 * 1024,
}) as CaptureLimits;

/** Where in the page a record came from: the page itself or a child target. */
export interface CaptureTarget {
  /** Protocol session of a child target; null for the page. */
  sessionId: string | null;
  /** page, iframe, worker, service_worker, shared_worker, ... */
  type: string;
  url: string;
}

export interface CaptureStackFrame {
  functionName: string;
  url: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  /**
   * The first frame of an async parent stack (the code that scheduled the
   * call), with what scheduled it: `Promise.then`, `setTimeout`, ...
   */
  asyncBoundary?: string;
  /**
   * Where the frame is in the session worktree, through the script's source
   * map. Added at read time, never recorded; absent when it does not map.
   */
  source?: CaptureFrameSource;
  /** Library code (node_modules, bundler runtime, not in the worktree), added at read time. */
  library?: boolean;
}

/** A stack frame's place in the session worktree. */
export interface CaptureFrameSource {
  /** Worktree-relative, with `/` separators. */
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  /** The original name at that position, when the map has one. */
  name: string | null;
}

interface RecordBase {
  /** Increases across every buffer of a recorder, so "since id" spans them all. */
  id: number;
  /** Epoch milliseconds. */
  ts: number;
  /** The tab's page URL when the record was made. */
  pageUrl: string;
}

/** A boundary in a buffer: a page navigation, or a stretch where nothing was recorded. */
export interface CaptureMarkerRecord extends RecordBase {
  kind: 'marker';
  marker: 'navigation' | 'gap' | 'resumed';
  /** For a gap: why recording stopped (paused, devtools, target closed, ...). */
  reason: string | null;
  /** For a navigation: where the page went. */
  url: string | null;
}

export type ConsoleLevel = 'verbose' | 'debug' | 'log' | 'info' | 'warning' | 'error';

export interface ConsoleRecord extends RecordBase {
  kind: 'console';
  level: ConsoleLevel;
  /** The console method (log, error, table, assert, ...) or, for browser messages, the Log source. */
  type: string;
  /** console.* calls, or messages the browser itself logs (blocked requests, CSP, deprecations). */
  source: 'console' | 'browser';
  text: string;
  /** Each argument rendered to text. */
  args: string[];
  /** Arguments, text or stack were cut to the limits. */
  truncated: boolean;
  stack: CaptureStackFrame[] | null;
  /** Where a browser message points, when it does. */
  url: string | null;
  /**
   * Security origin of the JavaScript context that logged it (a frame or
   * worker), as Chromium reported it when the context was created. Null for
   * browser messages and when the context was not known.
   */
  contextOrigin: string | null;
  target: CaptureTarget;
}

export interface ExceptionRecord extends RecordBase {
  kind: 'exception';
  type: 'uncaught' | 'unhandled-rejection';
  message: string;
  stack: CaptureStackFrame[] | null;
  url: string | null;
  line: number | null;
  column: number | null;
  /** Where `url`, `line` and `column` are in the worktree; added at read time. */
  source?: CaptureFrameSource;
  /** A rejection that got a handler later. */
  handledLater: boolean;
  /** Security origin of the context that threw; null when not known. */
  contextOrigin: string | null;
  target: CaptureTarget;
}

export type CaptureHeaders = Record<string, string>;

export interface NetworkTiming {
  /** Milliseconds from the request start; null when the protocol did not report the phase. */
  queued: number | null;
  dns: number | null;
  connect: number | null;
  ssl: number | null;
  send: number | null;
  /** Waiting for the first byte of the response. */
  wait: number | null;
  receive: number | null;
  total: number | null;
}

export interface NetworkInitiator {
  type: string;
  url: string | null;
  line: number | null;
  column: number | null;
  stack: CaptureStackFrame[] | null;
  /** Where `url`, `line` and `column` are in the worktree; added at read time. */
  source?: CaptureFrameSource;
}

export interface NetworkRedirect {
  url: string;
  /** Of the request that was redirected; the next one can have another. */
  method?: string;
  status: number;
  responseHeaders: CaptureHeaders;
}

export interface NetworkFailure {
  errorText: string;
  canceled: boolean;
  /** Why the browser blocked it (csp, mixed-content, inspector, ...); null when not blocked. */
  blockedReason: string | null;
  corsError: string | null;
}

export interface NetworkRecord extends RecordBase {
  kind: 'network';
  requestId: string;
  method: string;
  url: string;
  resourceType: string;
  state: 'pending' | 'finished' | 'failed';
  status: number | null;
  statusText: string;
  protocol: string | null;
  mimeType: string | null;
  requestHeaders: CaptureHeaders;
  responseHeaders: CaptureHeaders;
  initiator: NetworkInitiator | null;
  timing: NetworkTiming | null;
  fromCache: boolean;
  fromServiceWorker: boolean;
  /** Bytes over the wire, when finished. */
  encodedSize: number | null;
  hasPostData: boolean;
  failure: NetworkFailure | null;
  redirects: NetworkRedirect[];
  /** The document the request was made for (Network.requestWillBeSent documentURL). */
  documentUrl: string | null;
  /**
   * A frame's document load (a navigation): type Document with the request
   * id equal to its loader id, as Chromium reports it at capture. Its tab and
   * target URLs are the page being left, not where it came from. Kept across
   * redirects, which reuse the request id. Absent on other requests.
   */
  navigation?: true;
  target: CaptureTarget;
}

export interface WebSocketRecord extends RecordBase {
  kind: 'websocket';
  requestId: string;
  url: string;
  event: 'created' | 'handshake' | 'frame' | 'error' | 'closed';
  direction: 'sent' | 'received' | null;
  /** 1 text, 2 binary, 8 close, 9 ping, 10 pong. */
  opcode: number | null;
  /** Payload bytes of a frame. */
  size: number | null;
  /** Start of a text frame, or a note for binary ones; never parsed for secrets. */
  preview: string | null;
  truncated: boolean;
  /** Handshake status or error message. */
  detail: string | null;
  target: CaptureTarget;
}

export interface NavigationRecord extends RecordBase {
  kind: 'navigation';
  url: string;
  /** A history or fragment change with no new document. */
  sameDocument: boolean;
  status: number | null;
}

export type CaptureRecord =
  | CaptureMarkerRecord
  | ConsoleRecord
  | ExceptionRecord
  | NetworkRecord
  | WebSocketRecord
  | NavigationRecord;

/** Per tab: is the recorder listening right now. */
export type CaptureAttachState =
  | { state: 'recording'; since: number }
  | { state: 'paused'; since: number }
  /** Not by choice (DevTools took over, the target went away); the recorder retries. */
  | { state: 'detached'; since: number; reason: string }
  | { state: 'closed'; since: number };

/** A body fetched on demand. */
export type CaptureBodyResult =
  | {
      status: 'ok';
      /** Text, cut to the cap; ends with `truncationMarker` when cut. */
      body: string;
      mimeType: string | null;
      /** Full size in bytes. */
      size: number;
      truncated: boolean;
    }
  | {
      /** Binary content is described, not returned, unless asked for. */
      status: 'binary';
      mimeType: string | null;
      size: number;
      notice: string;
      /** Base64 of at most the cap, only when binary was asked for. */
      base64?: string;
      truncated?: boolean;
    }
  | {
      status: 'unavailable';
      reason:
        | 'unknown-request'
        | 'pending'
        | 'failed'
        | 'no-body'
        | 'evicted'
        | 'navigated'
        | 'not-recording'
        | 'error';
      message: string;
    };

/** The line a cut body ends with: how much of how much is shown. */
export function truncationMarker(shownBytes: number, totalBytes: number): string {
  return `\n[truncated: showing the first ${shownBytes} of ${totalBytes} bytes]`;
}

// ---------------------------------------------------------------- masking

export const MASK = '[masked]';

/** Headers whose whole value is a credential. Lower case. */
const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-id-token',
  'x-session-token',
  'x-session-id',
  'x-csrf-token',
  'x-xsrf-token',
  'csrf-token',
  'x-amz-security-token',
  'x-goog-api-key',
  'x-hub-signature',
  'x-hub-signature-256',
  'private-token',
  'x-agent-hub-api-key',
]);

/** Any other header whose name says it carries a token, key, secret or password. */
const SECRET_HEADER_PATTERN =
  /(^|[-_])(token|secret|password|passwd|api[-_]?key|apikey|auth)($|[-_])/i;

/** Query parameters that carry credentials. Lower case. */
const SECRET_PARAMS = new Set([
  'access_token',
  'id_token',
  'refresh_token',
  'token',
  'auth',
  'auth_token',
  'authorization',
  'api_key',
  'apikey',
  'api-key',
  'key',
  'client_secret',
  'secret',
  'password',
  'passwd',
  'pwd',
  'code',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
]);

const SECRET_PARAM_PATTERN = /(^|[-_])(token|secret|password|api[-_]?key|signature)($|[-_])/i;

/** The secret parameter rules as data, for code generated elsewhere (flow exports) to apply the same check. */
export const SECRET_PARAM_NAMES: readonly string[] = [...SECRET_PARAMS];
export const SECRET_PARAM_PATTERN_SOURCE = SECRET_PARAM_PATTERN.source;

export function isSecretHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_HEADERS.has(lower) || SECRET_HEADER_PATTERN.test(lower);
}

export function isSecretParam(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_PARAMS.has(lower) || SECRET_PARAM_PATTERN.test(lower);
}

/** `Bearer abc` keeps its scheme: `Bearer [masked]`. */
function maskCredential(value: string): string {
  const scheme = /^([A-Za-z][A-Za-z0-9-]*)\s+\S/.exec(value.trim());
  return scheme ? `${scheme[1]} ${MASK}` : MASK;
}

/** `a=1; b=2` to `a=[masked]; b=[masked]`: cookie names stay, values go. */
export function maskCookieHeader(value: string): string {
  return value
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      return eq < 0 ? MASK : `${pair.slice(0, eq).trim()}=${MASK}`;
    })
    .join('; ');
}

/**
 * One or more Set-Cookie lines (the protocol joins several with newlines):
 * the cookie name and its attributes stay, the value goes.
 */
export function maskSetCookie(value: string): string {
  return value
    .split('\n')
    .map((line) => {
      const [first, ...attrs] = line.split(';');
      const eq = first.indexOf('=');
      const masked = eq < 0 ? MASK : `${first.slice(0, eq).trim()}=${MASK}`;
      return [masked, ...attrs.map((a) => a.trim())].filter(Boolean).join('; ');
    })
    .join('\n');
}

/**
 * Whether the person let the agent see credentials of `site` (an origin, see
 * `captureSiteOf`). Each credential is judged by the site it belongs to: headers by
 * the URL of the request or response they were sent with, a URL by its own
 * host. A record that spans sites (a redirect, a cross-origin request) is
 * never unmasked as a whole.
 */
export type UnmaskedSite = (site: string) => boolean;

const NONE_UNMASKED: UnmaskedSite = () => false;

/** Headers whose value is a URL that can carry tokens in its query or fragment. */
const URL_HEADERS = new Set([
  'location',
  'content-location',
  'referer',
  'referrer',
  // HTTP/2 and HTTP/3 carry the request target here, query included.
  ':path',
]);

/**
 * Any other header whose value is a URL or a path with a query or fragment
 * (x-original-url, x-forwarded-uri, ...) is masked like one, whatever its name.
 */
function looksLikeUrl(value: string): boolean {
  return /^(https?|wss?):\/\//i.test(value) || /^\/[^\s]*[?#]/.test(value);
}

/** Mask secret `name=value` pairs in a query or fragment string; null when none. */
function maskParams(text: string): string | null {
  let hit = false;
  const out = text
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name.replace(/\+/g, ' '));
      } catch {
        // keep the raw name
      }
      if (!isSecretParam(name)) return pair;
      hit = true;
      return `${pair.slice(0, eq)}=${encodeURIComponent(MASK)}`;
    })
    .join('&');
  return hit ? out : null;
}

/** A relative reference (`/cb?code=x`, `?token=y`) with its query and fragment masked. */
function maskRelativeUrl(ref: string): string {
  const hashAt = ref.indexOf('#');
  const beforeHash = hashAt < 0 ? ref : ref.slice(0, hashAt);
  const hash = hashAt < 0 ? null : ref.slice(hashAt + 1);
  const queryAt = beforeHash.indexOf('?');
  const path = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt < 0 ? null : beforeHash.slice(queryAt + 1);
  const q = query === null ? null : (maskParams(query) ?? query);
  const h = hash === null ? null : (maskParams(hash) ?? hash);
  return `${path}${q === null ? '' : `?${q}`}${h === null ? '' : `#${h}`}`;
}

/**
 * A URL with the values of secret-looking query (and fragment) parameters and
 * any password in it masked, unless its site is unmasked. A relative
 * reference is judged by the site of `base`. Other text is returned unchanged.
 */
export function maskUrl(
  url: string,
  unmasked: UnmaskedSite = NONE_UNMASKED,
  base?: string,
): string {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    if (!url || /^\/\//.test(url)) {
      if (!url) return url;
      // Scheme-relative: the host is in the reference, the scheme comes from
      // `base`. With no known scheme the site is unknown, so nothing is unmasked.
      const scheme = /^(https?|wss?):/i.exec(base ?? '')?.[0].toLowerCase();
      return maskUrl(`${scheme ?? 'https:'}${url}`, scheme ? unmasked : NONE_UNMASKED).slice(
        (scheme ?? 'https:').length,
      );
    }
    if (base && unmasked(captureSiteOf(base))) return url;
    return maskRelativeUrl(url);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!/^(https?|wss?):$/.test(parsed.protocol)) return url;
  if (unmasked(captureSiteOf(url))) return url;
  let changed = false;
  if (parsed.password) {
    parsed.password = 'masked';
    changed = true;
  }
  if (parsed.search.length > 1) {
    const next = maskParams(parsed.search.slice(1));
    if (next !== null) {
      parsed.search = `?${next}`;
      changed = true;
    }
  }
  // OAuth implicit flows put tokens in the fragment.
  if (parsed.hash.length > 1 && parsed.hash.includes('=')) {
    const next = maskParams(parsed.hash.slice(1));
    if (next !== null) {
      parsed.hash = `#${next}`;
      changed = true;
    }
  }
  return changed ? parsed.href : url;
}

/**
 * One header value masked. `ownerUrl` is the URL of the request or response
 * the header came with: its site decides credential headers, and relative
 * URLs in Location and similar headers resolve against it.
 */
export function maskHeaderValue(
  name: string,
  value: string,
  ownerUrl = '',
  unmasked: UnmaskedSite = NONE_UNMASKED,
): string {
  const lower = name.toLowerCase();
  const isCredential = lower === 'cookie' || lower === 'set-cookie' || isSecretHeader(lower);
  if (!isCredential && (URL_HEADERS.has(lower) || looksLikeUrl(value.trim()))) {
    return maskUrl(value.trim(), unmasked, ownerUrl);
  }
  if (lower === 'refresh') {
    return value.replace(
      /(url\s*=\s*['"]?)([^'"\s;]+)/i,
      (_m, lead: string, target: string) => `${lead}${maskUrl(target, unmasked, ownerUrl)}`,
    );
  }
  if (lower === 'link') {
    return value.replace(
      /<([^>]*)>/g,
      (_m, target: string) => `<${maskUrl(target, unmasked, ownerUrl)}>`,
    );
  }
  if (!isCredential || (ownerUrl && unmasked(captureSiteOf(ownerUrl)))) return value;
  if (lower === 'cookie') return maskCookieHeader(value);
  if (lower === 'set-cookie') return maskSetCookie(value);
  return maskCredential(value);
}

export function maskHeaders(
  headers: CaptureHeaders,
  ownerUrl = '',
  unmasked: UnmaskedSite = NONE_UNMASKED,
): CaptureHeaders {
  const out: CaptureHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = maskHeaderValue(name, value, ownerUrl, unmasked);
  }
  return out;
}

/**
 * A copy of `record` with credentials in headers and URLs masked, each by the
 * site it belongs to; `unmasked` names sites the person opted out.
 */
export function maskCaptureRecord<T extends CaptureRecord>(
  record: T,
  unmasked: UnmaskedSite = NONE_UNMASKED,
): T {
  const url = (u: string) => maskUrl(u, unmasked);
  const optUrl = (u: string | null) => (u === null ? null : url(u));
  const stack = (frames: CaptureStackFrame[] | null) =>
    frames ? frames.map((f) => ({ ...f, url: url(f.url) })) : null;
  const target = (t: CaptureTarget) => ({ ...t, url: url(t.url) });
  const pageUrl = url(record.pageUrl);
  switch (record.kind) {
    case 'marker':
      return { ...record, pageUrl, url: optUrl(record.url) };
    case 'navigation':
      return { ...record, pageUrl, url: url(record.url) };
    case 'console':
    case 'exception':
      return {
        ...record,
        pageUrl,
        url: optUrl(record.url),
        stack: stack(record.stack),
        target: target(record.target),
      };
    case 'websocket':
      return { ...record, pageUrl, url: url(record.url), target: target(record.target) };
    case 'network':
      return {
        ...record,
        pageUrl,
        url: url(record.url),
        documentUrl: optUrl(record.documentUrl),
        // The kept request headers are the last hop's, sent to `record.url`.
        requestHeaders: maskHeaders(record.requestHeaders, record.url, unmasked),
        responseHeaders: maskHeaders(record.responseHeaders, record.url, unmasked),
        initiator: record.initiator
          ? {
              ...record.initiator,
              url: optUrl(record.initiator.url),
              stack: stack(record.initiator.stack),
            }
          : null,
        redirects: record.redirects.map((r) => ({
          ...r,
          url: url(r.url),
          responseHeaders: maskHeaders(r.responseHeaders, r.url, unmasked),
        })),
        target: target(record.target),
      };
  }
}

const SITE_SCHEME: Record<string, string> = {
  'http:': 'http:',
  'https:': 'https:',
  'ws:': 'http:',
  'wss:': 'https:',
};

/**
 * The site key for the masking setting: the origin (scheme, lower-case host
 * and port, default port left out), so two dev servers on different ports
 * are different sites and a subdomain is its own site. A WebSocket URL counts
 * as the http(s) origin it shares a host and port with. '' for anything that
 * is not an http(s) or ws(s) URL.
 */
export function captureSiteOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const scheme = SITE_SCHEME[parsed.protocol];
  if (!scheme || !parsed.hostname) return '';
  // ws and http share default port 80, wss and https 443, so `host` carries over.
  return `${scheme}//${parsed.host.toLowerCase()}`;
}

// ------------------------------------------------------- console arguments

/** The subset of a protocol RemoteObject the renderer reads. */
export interface RemoteObjectLike {
  type?: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
  preview?: {
    type?: string;
    subtype?: string;
    description?: string;
    overflow?: boolean;
    properties?: Array<{ name?: string; type?: string; subtype?: string; value?: string }>;
    entries?: unknown[];
  };
}

export function capText(text: string, max: number): { text: string; cut: boolean } {
  return text.length > max
    ? { text: `${text.slice(0, Math.max(0, max - 3))}...`, cut: true }
    : { text, cut: false };
}

function previewValue(p: { type?: string; subtype?: string; value?: string }): string {
  if (p.type === 'string') return JSON.stringify(p.value ?? '');
  if (p.type === 'object' && p.subtype !== 'null') return p.value ?? 'Object';
  return p.value ?? String(p.type ?? '');
}

/** One console argument as text, shallow: no remote property lookups. */
export function renderRemoteObject(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return String(obj);
  const o = obj as RemoteObjectLike;
  if (o.unserializableValue !== undefined) return String(o.unserializableValue);
  switch (o.type) {
    case 'string':
      return typeof o.value === 'string' ? o.value : String(o.description ?? '');
    case 'number':
    case 'boolean':
    case 'bigint':
      return o.value !== undefined ? String(o.value) : String(o.description ?? '');
    case 'undefined':
      return 'undefined';
    case 'symbol':
      return String(o.description ?? 'Symbol()');
    case 'function':
      return String(o.description ?? 'function').split('\n')[0];
  }
  if (o.subtype === 'null') return 'null';
  if (o.subtype === 'error') return String(o.description ?? 'Error');
  const props = o.preview?.properties;
  if (Array.isArray(props)) {
    const more = o.preview?.overflow ? ', ...' : '';
    if (o.subtype === 'array' || o.subtype === 'typedarray') {
      const items = props.map((p) => previewValue(p ?? {}));
      return `${o.description ?? 'Array'} [${items.join(', ')}${more}]`;
    }
    const items = props.map((p) => `${p?.name ?? '?'}: ${previewValue(p ?? {})}`);
    const name = o.className && o.className !== 'Object' ? `${o.className} ` : '';
    return `${name}{${items.join(', ')}${more}}`;
  }
  if (o.value !== undefined) {
    try {
      return JSON.stringify(o.value) ?? String(o.value);
    } catch {
      return String(o.value);
    }
  }
  return String(o.description ?? o.className ?? o.type ?? 'object');
}

/**
 * A console call's text the way DevTools shows it: a leading format string
 * takes its %s %d %i %f %o %O %c arguments (styles are dropped), the rest are
 * joined with spaces.
 */
export function formatConsoleArgs(rendered: string[]): string {
  if (rendered.length === 0) return '';
  const [first, ...rest] = rendered;
  if (!/%[sdifoOc]/.test(first)) return rendered.join(' ');
  let i = 0;
  const text = first.replace(/%([sdifoOc%])/g, (whole, spec: string) => {
    if (spec === '%') return '%';
    if (i >= rest.length) return whole;
    const arg = rest[i++];
    if (spec === 'c') return '';
    if (spec === 'd' || spec === 'i') {
      const n = Number(arg);
      return Number.isFinite(n) ? String(Math.trunc(n)) : 'NaN';
    }
    if (spec === 'f') return String(Number(arg));
    return arg;
  });
  return [text, ...rest.slice(i)].join(' ');
}

/**
 * A protocol StackTrace (0-based positions) as at most `max` 1-based frames,
 * its async parents (the code that scheduled it) included in order. The
 * first frame of each parent carries `asyncBoundary`.
 */
export function toCaptureStack(stack: unknown, max: number): CaptureStackFrame[] | null {
  const out: CaptureStackFrame[] = [];
  let segment = stack as { callFrames?: unknown; description?: unknown; parent?: unknown } | null;
  let boundary: string | null = null;
  // Bounded both by frames and by depth: a parent chain is not trusted to end.
  for (let depth = 0; segment && out.length < max && depth < 32; depth++) {
    const frames = Array.isArray(segment.callFrames) ? segment.callFrames : [];
    frames.slice(0, max - out.length).forEach((f, i) => {
      const frame = (f ?? {}) as Record<string, unknown>;
      out.push({
        functionName: typeof frame.functionName === 'string' ? frame.functionName : '',
        url: typeof frame.url === 'string' ? frame.url : '',
        line: typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : 0,
        column: typeof frame.columnNumber === 'number' ? frame.columnNumber + 1 : 0,
        ...(i === 0 && boundary !== null ? { asyncBoundary: boundary } : {}),
      });
    });
    const parent = segment.parent as typeof segment | undefined;
    if (!parent || typeof parent !== 'object') break;
    boundary =
      typeof parent.description === 'string' && parent.description
        ? parent.description.slice(0, 60)
        : 'async';
    segment = parent;
  }
  return out.length ? out : null;
}

/** The status class filter of a network query: 1xx..5xx, or failed requests. */
export type StatusClass = 1 | 2 | 3 | 4 | 5 | 'failed';

export function matchesStatusClass(record: NetworkRecord, cls: StatusClass): boolean {
  if (cls === 'failed') return record.state === 'failed';
  return record.status !== null && Math.floor(record.status / 100) === cls;
}
