/**
 * High-level browser operations for agent chat sessions.
 *
 * Playwright drives navigate, screenshot, selector click/type, scroll, wait,
 * and read_page. Natural-language click/type prefers Playwright getByText, then
 * falls back to Stagehand `act` when a test fake (or attached instance) provides
 * it. `extract` returns a Playwright page snapshot — the coding agent parses it;
 * there is no nested LLM.
 */

import { withBrowserDialogs, type BrowserDialogOptions } from './browser-dialogs.js';
import {
  validateBrowserNavigationUrl,
  isLocalTargetRefusal,
  BROWSER_LOCAL_TARGET_HINT,
  type BrowserNavigationPolicyOpts,
} from './browser-navigation-url.js';
import { clipUtf8StringToMaxBytes } from './utf8-clip.js';
import {
  browserNavigationPolicyFromConfig,
  getBrowserIdleTimeoutMs,
} from './browser-host-policy.js';
import { captureEmulatedScreen, currentBrowserScreen, tapIfTouch } from './browser-screen.js';
import {
  getBrowserSession,
  setBrowserSessionScreen,
  launchBrowserSession,
  closeBrowserSession,
  incrementBrowserToolOpEntered,
  notifyBrowserToolOpEnded,
  holdBrowserSessionOpen,
  subscribeBrowserSessionLifecycle,
  DEFAULT_TIMEOUT_MS,
  type BrowserSession,
  type BrowserSessionOptions,
} from './browser.js';
import {
  logBrowserToolAudit,
  redactUrlForBrowserAudit,
  sanitizeBrowserToolAuditDetail,
} from './browser-tool-audit.js';
import {
  getContextFetchGuard,
  pausedRequestResourceType,
  type CdpSessionLike,
  type FetchRequestPausedParams,
} from './browser-context-fetch-guard.js';
import {
  resolveScreenshotDataDir,
  saveBrowserScreenshot,
  screenshotObservationLines,
} from './browser-screenshot-store.js';
import {
  abortBrowserLogin,
  normalizeBrowserLoginDomain,
  requestBrowserLogin,
  BROWSER_LOGIN_HANDOFF_TIMEOUT_MS,
  type BrowserLoginRequest,
  type BrowserLoginResolution,
} from './browser-login-handoff.js';
import { parseKeyChord, shiftedKey } from '../shared/utils/devtoolsControl.js';
import { describeBrowserBlock, type BrowserDomainGate } from './browser-domain-policy.js';
import { readMainFrameOriginViaCdp } from './browser-page-origin.js';

// Types

/** Single source of truth for ReAct `tool: browser` operations (keep in sync with parseReActBlock). */
export const BROWSER_REACT_OPS = [
  'navigate',
  'click',
  'type',
  'press',
  'select',
  'extract',
  'screenshot',
  'scroll',
  'back',
  'forward',
  'wait',
  'read_page',
  'close',
  'request_login',
] as const;

export type BrowserToolOp = (typeof BROWSER_REACT_OPS)[number];

export const BROWSER_REACT_OP_SET: ReadonlySet<string> = new Set(BROWSER_REACT_OPS);

/** Max UTF-8 bytes of `data` JSON embedded in ReAct continuation markdown (per tool result). */
export const BROWSER_TOOL_MARKDOWN_DATA_MAX_BYTES = 24_000;

/** Limits pathological ReAct-supplied extract schemas (size gate only). */
export const BROWSER_EXTRACT_SCHEMA_MAX_JSON_BYTES = 24_000;
export const BROWSER_EXTRACT_SCHEMA_MAX_DEPTH = 14;
export const BROWSER_EXTRACT_SCHEMA_MAX_KEYS_PER_NODE = 80;
export const BROWSER_EXTRACT_SCHEMA_MAX_ARRAY_LENGTH = 96;
export const BROWSER_EXTRACT_SCHEMA_MAX_NODES = 400;

/**
 * Hard ceiling on an encoded capture, purely a memory guard against a
 * pathological full-page screenshot.
 *
 * This used to be a *chat context* limit (750k chars) because the capture was
 * inlined into continuation markdown as a data URL. It no longer is — captures
 * go to disk and the observation carries a path — so a large-but-reasonable
 * screenshot must not be rejected outright. Transport limits live separately in
 * {@link BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS}; keep them independent.
 */
export const BROWSER_SCREENSHOT_BASE64_MAX_CHARS = 12_000_000;

export interface BrowserToolResult {
  ok: boolean;
  op: BrowserToolOp;
  data?: unknown;
  error?: string;
  /** Present for screenshot op — image base64 (no data: prefix); typically JPEG. */
  imageBase64?: string;
}

/** Fields parsed from `<agenthub:react>` browser actions (see chat.ts). */
export interface BrowserReActActionInput extends BrowserDialogOptions {
  /** Parsed from JSON — validated in {@link runBrowserReActStep}. */
  op: string;
  url?: string;
  /** click / type / press / select target — natural language or selector string. */
  target?: string;
  /** click: mouse button (default left). */
  button?: string;
  /** press: a key or chord, e.g. `Escape`, `Shift+F10`. */
  key?: string;
  /** type: text to enter. select: option value or visible label to pick. */
  text?: string;
  instruction?: string;
  /** Optional JSON-schema–shaped object (size-gated; extract itself is a page snapshot). */
  schema?: Record<string, unknown>;
  direction?: string;
  condition?: string;
  /** request_login — site the human should sign in to (hostname or URL). */
  domain?: string;
  /** request_login — one line shown to the human on the sign-in banner. */
  reason?: string;
}

/** Host hooks for `request_login` (notification, Stop, test timeouts). */
export interface BrowserLoginHandoffDeps {
  timeoutMs?: number;
  /** Fired once the request is open, e.g. to broadcast + notify the owner. */
  onRequested?: (request: BrowserLoginRequest) => void;
  /** Fired after the wait settles, before the observation is returned. */
  onResolved?: (request: BrowserLoginRequest, resolution: BrowserLoginResolution) => void;
  /** True when the user already pressed Stop; skips opening the request. */
  isCancelled?: () => boolean;
}

const SCROLL_DELTA_PX = 720;

export function shrinkBrowserToolResultForMarkdown(
  r: BrowserToolResult,
  maxDataJsonBytes: number = BROWSER_TOOL_MARKDOWN_DATA_MAX_BYTES,
): BrowserToolResult {
  if (!r.ok || r.data === undefined) return r;
  const ser = JSON.stringify(r.data);
  if (Buffer.byteLength(ser, 'utf-8') <= maxDataJsonBytes) return r;
  return {
    ...r,
    data: {
      _browserToolDataTruncated: true,
      approxOriginalJsonBytes: Buffer.byteLength(ser, 'utf-8'),
      preview: clipUtf8StringToMaxBytes(ser, maxDataJsonBytes),
    },
  };
}

type ExtractSchemaWalkState = { nodes: number };

function walkExtractSchemaJson(
  v: unknown,
  depth: number,
  st: ExtractSchemaWalkState,
): { ok: true } | { ok: false; error: string } {
  if (depth > BROWSER_EXTRACT_SCHEMA_MAX_DEPTH) {
    return { ok: false, error: 'extract schema nesting is too deep' };
  }
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return { ok: true };
  }
  if (Array.isArray(v)) {
    st.nodes++;
    if (st.nodes > BROWSER_EXTRACT_SCHEMA_MAX_NODES) {
      return { ok: false, error: 'extract schema is too large (node budget exceeded)' };
    }
    if (v.length > BROWSER_EXTRACT_SCHEMA_MAX_ARRAY_LENGTH) {
      return { ok: false, error: 'extract schema array is too long' };
    }
    for (const item of v) {
      const r = walkExtractSchemaJson(item, depth + 1, st);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (typeof v === 'object') {
    st.nodes++;
    if (st.nodes > BROWSER_EXTRACT_SCHEMA_MAX_NODES) {
      return { ok: false, error: 'extract schema is too large (node budget exceeded)' };
    }
    const keys = Object.keys(v as object);
    if (keys.length > BROWSER_EXTRACT_SCHEMA_MAX_KEYS_PER_NODE) {
      return { ok: false, error: 'extract schema object has too many keys' };
    }
    for (const k of keys) {
      const r = walkExtractSchemaJson((v as Record<string, unknown>)[k], depth + 1, st);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  return { ok: false, error: 'extract schema has unsupported value type' };
}

/**
 * Reject oversized / pathological JSON Schema objects (legacy extract payload).
 * Uses JSON round-trip so the walk cannot chase circular structures.
 */
export function validateBrowserExtractSchema(
  schema: Record<string, unknown>,
): { ok: true; parsed: Record<string, unknown> } | { ok: false; error: string } {
  let ser: string;
  try {
    ser = JSON.stringify(schema);
  } catch {
    return { ok: false, error: 'extract schema must be JSON-serializable' };
  }
  if (Buffer.byteLength(ser, 'utf8') > BROWSER_EXTRACT_SCHEMA_MAX_JSON_BYTES) {
    return {
      ok: false,
      error: `extract schema JSON exceeds ${BROWSER_EXTRACT_SCHEMA_MAX_JSON_BYTES} UTF-8 bytes`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ser);
  } catch {
    return { ok: false, error: 'extract schema failed to parse' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'extract schema JSON must be a non-null object at the root' };
  }
  const st: ExtractSchemaWalkState = { nodes: 0 };
  const w = walkExtractSchemaJson(parsed, 0, st);
  if (!w.ok) return w;
  return { ok: true, parsed: parsed as Record<string, unknown> };
}

/**
 * Heuristic: treat as a selector when it looks like CSS/XPath/Playwright-style,
 * not a prose phrase (which goes to Stagehand `act`).
 */
export function looksLikeSelectorTarget(raw: string): boolean {
  const t = raw.trim();
  if (!t) return false;
  if (t.includes('\n')) return false;
  // Prose / natural language — spaces without selector bits
  if (/[\s\u00a0]/.test(t) && !t.includes('>>') && !/[[(]/.test(t)) return false;
  if (t.startsWith('//') || t.startsWith('(//')) return true;
  if (t.includes('>>')) return true;
  if (t.startsWith('#') || t.startsWith('.') || t.startsWith('[')) return true;
  if (/^(xpath|text|role|internal:|aria-|data-testid=)/i.test(t)) return true;
  // Alphanumeric + hyphens tag or simple compound: `div`, `button#x`
  if (/^[a-zA-Z][\w-]*([#.][\w-]+)?$/.test(t)) return true;
  return /^[#.[\w*]/.test(t);
}

/**
 * Minimal Playwright `Locator` surface. `first()` / `filter()` are optional so
 * the Stagehand-shaped test fakes (which return a bare `{ click, fill }`) still
 * satisfy the type; production Playwright locators implement both.
 */
export type LocatorLike = {
  click: (opts?: object) => Promise<void>;
  fill: (text: string, opts?: object) => Promise<void>;
  press?: (key: string, opts?: object) => Promise<void>;
  first?: () => LocatorLike;
  filter?: (opts: { visible?: boolean }) => LocatorLike;
  /** Playwright: count matches now, without waiting. */
  count?: () => Promise<number>;
  selectOption?: (
    values:
      | string
      | { value?: string; label?: string; index?: number }
      | Array<{ value?: string; label?: string; index?: number }>,
    opts?: object,
  ) => Promise<string[]>;
  evaluate?: (
    fn: string | ((el: Element) => unknown),
    arg?: unknown,
    opts?: { timeout?: number },
  ) => Promise<unknown>;
};

/**
 * Upper bound for one locator action (click / fill / selectOption). The page
 * default is the 30s navigation timeout, so a selector that never matches
 * used to stall the whole turn for 30s before the agent could correct it.
 */
export const LOCATOR_ACTION_TIMEOUT_MS = 10_000;

/** Wait for a natural-language (getByText / getByLabel) match before moving on. */
export const NATURAL_LANGUAGE_MATCH_TIMEOUT_MS = 3_000;

/**
 * True when `loc` reports zero matches right now. Unknown (no `count`, or it
 * throws) is not "empty", so the caller still tries the action.
 */
async function locatorIsEmpty(loc: { count?: () => Promise<number> }): Promise<boolean> {
  if (typeof loc.count !== 'function') return false;
  try {
    return (await loc.count()) === 0;
  } catch {
    return false;
  }
}

/**
 * Resolve a CSS/XPath selector to a single editable target. Prefer the first
 * *visible* match: login forms often carry hidden autofill mirror inputs and
 * duplicated controls, so a bare `locator(sel).fill()` either throws Playwright
 * strict-mode (multiple matches) or silently drives an off-screen mirror. When
 * the underlying locator lacks `filter`/`first` (unit fakes), fall back to the
 * bare locator so existing behavior is unchanged.
 */
export function resolveEditableLocator(page: HubPage, selector: string): LocatorLike {
  let loc: LocatorLike = page.locator(selector);
  if (typeof loc.filter === 'function') loc = loc.filter({ visible: true });
  if (typeof loc.first === 'function') loc = loc.first();
  return loc;
}

/** Playwright Page surface (production) plus the Stagehand-shaped test fakes. */
export type HubPage = {
  url(): string;
  goto(
    url: string,
    opts?: { waitUntil?: string; timeout?: number; timeoutMs?: number },
  ): Promise<unknown>;
  screenshot(opts?: { type?: string; quality?: number }): Promise<Buffer | Uint8Array>;
  locator(selector: string): LocatorLike;
  evaluate(script: string): Promise<unknown>;
  waitForLoadState?: (state: string, opts?: { timeout?: number } | number) => Promise<void>;
  waitForSelector?: (sel: string, opts?: object) => Promise<void>;
  goBack?: (opts?: object) => Promise<void>;
  goForward?: (opts?: object) => Promise<void>;
  scroll?: (a: number, b: number, c: number, d: number) => Promise<void>;
  mouse?: { wheel: (x: number, y: number) => Promise<void> };
  keyboard?: { press: (key: string) => Promise<void> };
  getByText?: (text: string, opts?: { exact?: boolean }) => NaturalLanguageLocator;
  getByLabel?: (text: string, opts?: { exact?: boolean }) => NaturalLanguageLocator;
  title?: () => Promise<string> | string;
  innerText?: (selector: string) => Promise<string>;
};

/** What `getByText` / `getByLabel` return; production Playwright locators have every field. */
export type NaturalLanguageLocator = {
  first: () => {
    click: (opts?: object) => Promise<void>;
    fill?: (text: string, opts?: object) => Promise<void>;
    press?: LocatorLike['press'];
    selectOption?: LocatorLike['selectOption'];
    evaluate?: LocatorLike['evaluate'];
  };
  count?: () => Promise<number>;
};

export const PAGE_TEXT_EXCERPT_MAX_CHARS = 2_000;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function pageFromContext(ctx: unknown): HubPage | undefined {
  const c = asRecord(ctx);
  if (!c) return undefined;
  if (typeof c.activePage === 'function') {
    const p = (c.activePage as () => HubPage | undefined)();
    if (p) return p;
  }
  if (typeof c.pages === 'function') {
    const pages = (c.pages as () => HubPage[])();
    if (pages?.[0]) return pages[0];
  }
  return undefined;
}

export function getActivePage(host: unknown): HubPage {
  const h = asRecord(host);
  if (!h) throw new Error('No active browser page — navigate first');
  if (h.page && typeof (h.page as HubPage).url === 'function') return h.page as HubPage;
  const fromCtx = pageFromContext(h.context);
  if (fromCtx) return fromCtx;
  const sh = asRecord(h.stagehand);
  const fromSh = pageFromContext(sh?.context);
  if (fromSh) return fromSh;
  throw new Error('No active browser page — navigate first');
}

function getAct(host: unknown): ((instruction: string) => Promise<unknown>) | undefined {
  const h = asRecord(host);
  if (!h) return undefined;
  if (typeof h.act === 'function') return h.act as (instruction: string) => Promise<unknown>;
  const sh = asRecord(h.stagehand);
  if (typeof sh?.act === 'function') return sh.act as (instruction: string) => Promise<unknown>;
  return undefined;
}

/** The raw Playwright context object for `host`, used to key the launch-time Fetch guard. */
function contextObjectOf(host: unknown): object | undefined {
  const h = asRecord(host);
  if (!h) return undefined;
  const ctx = asRecord(h.context) ?? asRecord(asRecord(h.stagehand)?.context);
  return ctx ?? undefined;
}

function playwrightContextOf(host: unknown): {
  newCDPSession?: (page: HubPage) => Promise<CdpSessionLike>;
} | null {
  const ctx = asRecord(contextObjectOf(host));
  if (!ctx) return null;
  if (typeof ctx.newCDPSession === 'function') {
    return ctx as { newCDPSession: (page: HubPage) => Promise<CdpSessionLike> };
  }
  return null;
}

function navOpts(timeoutMs: number): { waitUntil: 'load'; timeout: number } {
  return { waitUntil: 'load', timeout: timeoutMs };
}

export async function capturePageSnapshot(host: unknown): Promise<{
  url: string;
  title: string;
  textExcerpt: string;
}> {
  const page = getActivePage(host);
  const url = page.url();
  let title = '';
  try {
    if (typeof page.title === 'function') {
      const t = await page.title();
      title = typeof t === 'string' ? t.trim() : '';
    }
  } catch {
    title = '';
  }
  let text = '';
  try {
    if (typeof page.innerText === 'function') {
      text = await page.innerText('body');
    } else {
      const v = await page.evaluate(
        `(function(){ const b=document.body; if(!b) return ''; return b.innerText || b.textContent || ''; })()`,
      );
      text = typeof v === 'string' ? v : '';
    }
  } catch {
    text = '';
  }
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return {
    url,
    title,
    textExcerpt:
      collapsed.length > PAGE_TEXT_EXCERPT_MAX_CHARS
        ? `${collapsed.slice(0, PAGE_TEXT_EXCERPT_MAX_CHARS)}…`
        : collapsed,
  };
}

export function pageSnapshotObservationLines(snap: {
  url: string;
  title: string;
  textExcerpt: string;
}): string[] {
  const titleBit = snap.title ? ` — title "${snap.title.replace(/"/g, "'")}"` : '';
  const text = snap.textExcerpt.trim();
  return [
    '',
    `Page: ${snap.url}${titleBit}`,
    text ? `Visible text:\n${text}` : 'Visible text: (empty — the page looks blank to the DOM).',
  ];
}

/**
 * One-line trailer naming which Chromium an observation came from, so an agent
 * that uses both tools in one turn never has to guess which world a result
 * belongs to. `web` is the generic public-internet browser; `preview` is the
 * origin-pinned drive browser for this session's dev preview. Both are
 * mirrored live in the human's **Agent browser** pane.
 */
export function surfaceObservationLines(
  surface: 'web' | 'preview',
  url: string | null,
  extra?: string,
): string[] {
  const label =
    surface === 'web'
      ? 'Surface: web (agent browser: public internet and configured Hub origin; humans see it live in the Agent browser pane)'
      : `Surface: preview (this session's dev preview${extra ? `, pinned to ${extra}` : ''}; humans see it live in the Agent browser pane)`;
  return ['', `${label} · URL: ${url ?? '(no page yet)'}`];
}

export function currentPageUrlOf(host: unknown): string | null {
  try {
    return getActivePage(host).url();
  } catch {
    return null;
  }
}

type PageWithMainSession = HubPage & { mainSession?: CdpSessionLike };

/**
 * The active page's effective origin (see {@link readMainFrameOriginViaCdp}),
 * or null when it cannot be read. Only a Playwright-owned CDP session is
 * used, so detaching it afterwards never drops a session someone else holds.
 */
export async function readActivePageOrigin(host: unknown): Promise<string | null> {
  const pw = playwrightContextOf(host);
  if (!pw?.newCDPSession) return null;
  let cdp: CdpSessionLike | null = null;
  try {
    cdp = await pw.newCDPSession(getActivePage(host));
    return await readMainFrameOriginViaCdp(cdp);
  } catch {
    return null;
  } finally {
    await cdp?.detach?.().catch(() => {});
  }
}

async function resolveCdpSession(host: unknown, page: HubPage): Promise<CdpSessionLike | null> {
  const pw = playwrightContextOf(host);
  if (pw?.newCDPSession) {
    try {
      return await pw.newCDPSession(page);
    } catch {
      // Fall through to Stagehand mainSession on test fakes.
    }
  }
  const ms = (page as PageWithMainSession).mainSession;
  if (ms) return ms;
  return null;
}

/**
 * Pause main-frame document requests during navigation and apply
 * {@link validateBrowserNavigationUrl} so redirect targets cannot bypass policy.
 *
 * When the context already has the launch-time {@link installContextFetchGuard}
 * Fetch owner, we install the policy into it (no second Fetch client). Only when
 * there is no launch guard (its Fetch.enable failed, or a test fake) do we open a
 * short-lived CDP session for the duration of the navigation. Best-effort: if
 * neither is available, only post-navigation URL checks apply.
 */
const publicDocumentGuards = new WeakMap<
  object,
  { installed: boolean; check: (url: string) => boolean }
>();

async function withDocumentNavigationUrlPolicy(
  host: unknown,
  run: () => Promise<void>,
  policy?: BrowserNavigationPolicyOpts,
): Promise<void> {
  if (host && typeof host === 'object' && publicDocumentGuards.get(host)?.installed) {
    await run();
    return;
  }
  const launchGuard = getContextFetchGuard(contextObjectOf(host));
  if (launchGuard?.installed) {
    const restore = launchGuard.setDocumentPolicy(
      (url) => validateBrowserNavigationUrl(url, policy).ok,
    );
    try {
      await run();
    } finally {
      restore();
    }
    return;
  }
  const page = getActivePage(host);
  const ms = await resolveCdpSession(host, page);
  if (!ms) {
    await run();
    return;
  }
  const handler = (raw: unknown) => {
    const params = raw as FetchRequestPausedParams;
    const { requestId, request } = params;
    const continueReq = () => {
      void ms.send('Fetch.continueRequest', { requestId }).catch(() => {});
    };
    if (pausedRequestResourceType(params) !== 'Document') {
      continueReq();
      return;
    }
    const next = validateBrowserNavigationUrl(request.url, policy);
    if (!next.ok) {
      void ms
        .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        .catch(() => {});
      return;
    }
    continueReq();
  };
  // Attach BEFORE enabling: Chromium may pause in-flight requests the moment
  // Fetch.enable resolves — with no handler attached they would never be
  // continued and the page would hang.
  ms.on('Fetch.requestPaused', handler);
  let enabled = false;
  try {
    await ms.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
    enabled = true;
  } catch (err) {
    ms.off('Fetch.requestPaused', handler);
    console.warn(
      '[browser-tools] Fetch.enable failed; main-frame redirect URL policy is degraded for this navigation:',
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    await run();
  } finally {
    if (enabled) {
      ms.off('Fetch.requestPaused', handler);
      await ms.send('Fetch.disable').catch(() => {});
    }
    // Drop the per-navigation CDP session so it does not leak on the target.
    await ms.detach?.().catch(() => {});
  }
}

/** Result of {@link installPersistentDocumentNavigationGuard}. */
export interface PersistentDocumentGuardHandle {
  /** False when the CDP session is unavailable (callers keep post-op checks as backstop). */
  installed: boolean;
  uninstall: () => Promise<void>;
}

/**
 * Persistent main-frame document-request guard for a browser session whose
 * page must stay pinned to a fixed document set (preview drive). Unlike
 * {@link withDocumentNavigationUrlPolicy} — which wraps a single `page.goto`
 * — this stays installed for the session, so click/type/JS-driven document
 * navigations (and redirect hops) are policy-checked at REQUEST time: a
 * disallowed document request is failed before it egresses, instead of only
 * being reverted after the fact.
 *
 * Scope matches the navigate-time policy: only `Document` resource requests
 * are intercepted; subresources are not (see the browser egress note in the
 * ReAct prompt docs). Best-effort: returns `installed: false` when no Fetch
 * owner is available.
 *
 * When the context has the launch-time {@link installContextFetchGuard} Fetch
 * owner (the normal case), the origin pin is installed into that
 * single session's document-policy slot, so there is never a second Fetch
 * client. Only without a launch guard does this open its own persistent CDP
 * session; in that mode do not also run {@link withDocumentNavigationUrlPolicy}
 * on the same page (two transient Fetch clients would race the same requestId,
 * and one's `Fetch.disable` would silently kill the other) — which is why the
 * preview drive path issues raw `page.goto` while the pin is installed.
 */
export async function installPersistentDocumentNavigationGuard(
  host: unknown,
  isDocumentUrlAllowed: (url: string) => boolean,
): Promise<PersistentDocumentGuardHandle> {
  const noop: PersistentDocumentGuardHandle = { installed: false, uninstall: async () => {} };
  // Prefer the launch-time Fetch owner: install the origin pin into it so there
  // is never a second Fetch client on the context (which would race requestIds
  // and let a disallowed document egress before it is failed).
  const launchGuard = getContextFetchGuard(contextObjectOf(host));
  if (launchGuard?.installed) {
    const restore = launchGuard.setDocumentPolicy(isDocumentUrlAllowed);
    return {
      installed: true,
      uninstall: async () => {
        restore();
      },
    };
  }
  let ms: CdpSessionLike | null = null;
  let page: HubPage;
  try {
    page = getActivePage(host);
    ms = await resolveCdpSession(host, page);
  } catch {
    return noop;
  }
  if (!ms) {
    return noop;
  }
  const session = ms;
  const handler = (raw: unknown) => {
    const params = raw as FetchRequestPausedParams;
    const { requestId, request } = params;
    if (pausedRequestResourceType(params) !== 'Document') {
      void session.send('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    if (!isDocumentUrlAllowed(request.url)) {
      void session
        .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        .catch(() => {});
      return;
    }
    void session.send('Fetch.continueRequest', { requestId }).catch(() => {});
  };
  // Attach BEFORE enabling: Chromium may pause in-flight requests as soon as
  // Fetch.enable takes effect; an unhandled pause would hang the page.
  session.on('Fetch.requestPaused', handler);
  try {
    await session.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
  } catch (err) {
    session.off('Fetch.requestPaused', handler);
    console.warn(
      '[browser-tools] persistent document guard: Fetch.enable failed; request-time URL policy is degraded for this session:',
      err instanceof Error ? err.message : String(err),
    );
    return noop;
  }
  return {
    installed: true,
    uninstall: async () => {
      session.off('Fetch.requestPaused', handler);
      await session.send('Fetch.disable').catch(() => {});
      // Drop the CDP session so it does not leak on the target for the life of
      // the preview drive.
      await session.detach?.().catch(() => {});
    },
  };
}

export function resolveStagehandModelName(): string {
  const fromEnv = process.env.STAGEHAND_MODEL?.trim();
  if (fromEnv) return fromEnv;
  return 'anthropic/claude-sonnet-5-6';
}

/**
 * Return an existing {@link BrowserSession} for this chat session or launch one.
 */
/** Chats that have had a host browser this process lifetime (for the restart notice). */
const chatsWithBrowser = new Set<string>();

/** Vitest-only: forget which chats had a browser. */
export function __resetChatsWithBrowserForTests(): void {
  chatsWithBrowser.clear();
}

export async function getOrCreateBrowserSessionForChat(
  chatSessionId: string,
  extraOpts: BrowserSessionOptions = {},
): Promise<BrowserSession> {
  const existing = getBrowserSession(chatSessionId);
  if (existing) return existing;
  return launchBrowserSession({
    id: chatSessionId,
    ...extraOpts,
  });
}

function result(op: BrowserToolOp, ok: boolean, data?: unknown, error?: string): BrowserToolResult {
  const r: BrowserToolResult = { ok, op };
  if (data !== undefined) r.data = data;
  if (error !== undefined) r.error = error;
  return r;
}

/** The emulated screen of this step, for the agent. Empty at the browser's own size. */
export function screenObservationLines(host: unknown, changed: boolean): string[] {
  const screen = currentBrowserScreen(host);
  if (screen) return ['', `Screen: ${screen.label}. Set by the host for the current QA case.`];
  return changed ? ['', "Screen: back to the browser's default size for the current QA case."] : [];
}

/** Generic-browser refusals of local targets point the agent at the preview tool. */
function withLocalTargetHint(error: string, policyOpts?: BrowserNavigationPolicyOpts): string {
  if (policyOpts?.allowOrigins?.length) return error;
  return isLocalTargetRefusal(error) ? `${error}. ${BROWSER_LOCAL_TARGET_HINT}` : error;
}

export async function browserNavigate(
  host: unknown,
  url: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  policyOpts: BrowserNavigationPolicyOpts = browserNavigationPolicyFromConfig(),
): Promise<BrowserToolResult> {
  const u = url.trim();
  if (!u) return result('navigate', false, undefined, 'url is required');
  const policy = validateBrowserNavigationUrl(u, policyOpts);
  if (!policy.ok) {
    return result('navigate', false, undefined, withLocalTargetHint(policy.error, policyOpts));
  }
  try {
    const page = getActivePage(host);
    await withDocumentNavigationUrlPolicy(
      host,
      async () => {
        const res = await page.goto(policy.href, navOpts(timeoutMs));
        void res;
      },
      policyOpts,
    );
    const finalUrl = page.url();
    const landed = validateBrowserNavigationUrl(finalUrl, policyOpts);
    if (!landed.ok) {
      return result(
        'navigate',
        false,
        undefined,
        withLocalTargetHint(`Navigation landed on a disallowed URL: ${landed.error}`, policyOpts),
      );
    }
    return result('navigate', true, { url: finalUrl });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('navigate', false, undefined, msg);
  }
}

export const CLICK_BUTTONS = ['left', 'right', 'middle'] as const;
export type ClickButton = (typeof CLICK_BUTTONS)[number];

/** The button an action names: left when absent, null when it is not a button. */
export function parseClickButton(raw: unknown): ClickButton | null {
  if (raw === undefined || raw === null || raw === '') return 'left';
  if (typeof raw !== 'string') return null;
  const b = raw.trim().toLowerCase();
  return CLICK_BUTTONS.find((x) => x === b) ?? null;
}

const CLICK_VERBS: Record<ClickButton, string> = {
  left: 'Click',
  right: 'Right-click',
  middle: 'Middle-click',
};

/** "Click", "Right-click" or "Middle-click", for approval cards and status lines. */
export function clickVerb(button: unknown): string {
  return CLICK_VERBS[parseClickButton(button) ?? 'left'];
}

export async function browserClick(
  host: unknown,
  target: string,
  buttonRaw?: string,
): Promise<BrowserToolResult> {
  const t = target.trim();
  if (!t) return result('click', false, undefined, 'target is required');
  const button = parseClickButton(buttonRaw);
  if (!button) {
    return result('click', false, undefined, 'button must be left, right or middle');
  }
  const buttonOpt = button === 'left' ? {} : { button };
  try {
    const page = getActivePage(host);
    if (looksLikeSelectorTarget(t)) {
      const loc = resolveEditableLocator(page, t);
      const timeout = LOCATOR_ACTION_TIMEOUT_MS;
      if (button === 'left' && (await tapIfTouch(host, loc, { timeout }))) {
        return result('click', true, { method: 'tap' });
      }
      await loc.click({ timeout, ...buttonOpt });
      return result('click', true, { method: 'locator', ...buttonOpt });
    }
    if (typeof page.getByText === 'function') {
      try {
        const matches = page.getByText(t, { exact: false });
        if (!(await locatorIsEmpty(matches))) {
          const loc = matches.first();
          const timeout = NATURAL_LANGUAGE_MATCH_TIMEOUT_MS;
          if (button === 'left' && (await tapIfTouch(host, loc, { timeout }))) {
            return result('click', true, { method: 'tap' });
          }
          await loc.click({ timeout, ...buttonOpt });
          return result('click', true, { method: 'getByText', ...buttonOpt });
        }
      } catch {
        // Fall through to Stagehand act, then a selector hint.
      }
    }
    const act = getAct(host);
    if (act) {
      await act(`${CLICK_VERBS[button]} ${t}`);
      return result('click', true, { method: 'act', ...buttonOpt });
    }
    return result(
      'click',
      false,
      undefined,
      `Could not click "${t}". No visible text matches it. Run read_page to get the page's form controls and their selectors, then pass one (e.g. #save or button[type=submit]).`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('click', false, undefined, msg);
  }
}

export async function browserType(
  host: unknown,
  target: string,
  text: string,
): Promise<BrowserToolResult> {
  const t = target.trim();
  if (!t) return result('type', false, undefined, 'target is required');
  try {
    const page = getActivePage(host);
    if (looksLikeSelectorTarget(t)) {
      await resolveEditableLocator(page, t).fill(String(text), {
        timeout: LOCATOR_ACTION_TIMEOUT_MS,
      });
      return result('type', true, { method: 'locator' });
    }
    if (typeof page.getByLabel === 'function') {
      try {
        const matches = page.getByLabel(t, { exact: false });
        const loc = matches.first();
        if (typeof loc.fill === 'function' && !(await locatorIsEmpty(matches))) {
          await loc.fill(String(text), { timeout: NATURAL_LANGUAGE_MATCH_TIMEOUT_MS });
          return result('type', true, { method: 'getByLabel' });
        }
      } catch {
        // Fall through.
      }
    }
    if (typeof page.getByText === 'function') {
      try {
        const matches = page.getByText(t, { exact: false });
        const loc = matches.first();
        if (typeof loc.fill === 'function' && !(await locatorIsEmpty(matches))) {
          await loc.fill(String(text), { timeout: NATURAL_LANGUAGE_MATCH_TIMEOUT_MS });
          return result('type', true, { method: 'getByText' });
        }
      } catch {
        // Fall through to act.
      }
    }
    const act = getAct(host);
    if (act) {
      const escaped = JSON.stringify(String(text));
      await act(`Type ${escaped} into ${t}`);
      return result('type', true, { method: 'act' });
    }
    return result(
      'type',
      false,
      undefined,
      `Could not type into "${t}". No field label matches it. Run read_page to get the page's form controls and their selectors, then pass one.`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('type', false, undefined, msg);
  }
}

/**
 * Press one key or chord. With a target the element is focused first; without
 * one the key goes to whatever has focus, as it would for a person.
 */
export async function browserPress(
  host: unknown,
  keyRaw: string,
  target?: string,
): Promise<BrowserToolResult> {
  const chord = parseKeyChord(keyRaw);
  if (typeof chord === 'string') return result('press', false, undefined, chord);
  // Playwright applies Shift to key codes only: `Shift+a` would type `a`.
  const def = chord.modifiers.includes('Shift') ? shiftedKey(chord.key) : chord.key;
  const keyName = def.key === ' ' ? 'Space' : def.key;
  const key = [...chord.modifiers, keyName].join('+');
  const t = (target ?? '').trim();
  try {
    const page = getActivePage(host);
    if (!t) {
      if (!page.keyboard) {
        return result('press', false, undefined, 'This browser cannot press keys');
      }
      await page.keyboard.press(key);
      return result('press', true, { key, method: 'keyboard' });
    }
    if (looksLikeSelectorTarget(t)) {
      const loc = resolveEditableLocator(page, t);
      if (typeof loc.press !== 'function') {
        return result('press', false, undefined, 'This browser cannot press keys');
      }
      await loc.press(key, { timeout: LOCATOR_ACTION_TIMEOUT_MS });
      return result('press', true, { key, method: 'locator' });
    }
    for (const method of ['getByLabel', 'getByText'] as const) {
      const matches = page[method]?.(t, { exact: false });
      if (!matches || (await locatorIsEmpty(matches))) continue;
      const loc = matches.first();
      if (typeof loc.press !== 'function') continue;
      // Not retried on another match: the key may already have been sent.
      await loc.press(key, { timeout: NATURAL_LANGUAGE_MATCH_TIMEOUT_MS });
      return result('press', true, { key, method });
    }
    return result(
      'press',
      false,
      undefined,
      `Could not find "${t}" to press ${key} on. Pass a selector, or leave target out to press the key on the focused element.`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('press', false, undefined, msg);
  }
}

/** Options of a native `<select>`, as the page reports them. */
/**
 * Options of a native `<select>`, as the page reports them. `index` is the
 * option's position and the only identity that is always unique: values and
 * labels can repeat, so selection and verification go by index.
 */
export type SelectOptionInfo = { index: number; value: string; label: string; disabled: boolean };

// Run in the page (Playwright serializes them), so they must stay self-contained.
const readSelectOptions = (el: Element): SelectOptionInfo[] | null => {
  if (!el || el.tagName !== 'SELECT') return null;
  return Array.from((el as HTMLSelectElement).options).map((o, i) => ({
    index: i,
    value: o.value,
    label: (o.label || o.textContent || '').trim(),
    disabled: !!o.disabled,
  }));
};
/** The option the field holds now, read the same way as {@link readSelectOptions}. */
const readSelectedOption = (el: Element): SelectOptionInfo | null => {
  if (!el || el.tagName !== 'SELECT') return null;
  const sel = el as HTMLSelectElement;
  const i = sel.selectedIndex;
  const o = i >= 0 ? sel.options[i] : undefined;
  if (!o) return null;
  return {
    index: i,
    value: o.value,
    label: (o.label || o.textContent || '').trim(),
    disabled: !!o.disabled,
  };
};

/** True when `now` is the same option, with the same value and label, as `want`. */
export function isSameSelectOption(
  want: SelectOptionInfo,
  now: SelectOptionInfo | null | undefined,
): boolean {
  return !!now && now.index === want.index && now.value === want.value && now.label === want.label;
}

function normalizeOptionText(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * One option from `candidates`, or null when they name different things.
 * Exact duplicates (same value and label) are interchangeable, so the first
 * wins; anything else is ambiguous and the agent must be more specific.
 */
function onlyDistinct(candidates: SelectOptionInfo[]): SelectOptionInfo | null {
  if (candidates.length === 0) return null;
  const [first] = candidates;
  return candidates.every((o) => o.value === first.value && o.label === first.label) ? first : null;
}

/**
 * Choose the option `wanted` names, at each tier only when it names one
 * distinct option: exact value, exact label (case/whitespace-insensitive),
 * case-insensitive value, label prefix, label substring. A tier with an
 * ambiguous hit stops the search (returns null) instead of falling through
 * to a looser tier that might pick something else.
 */
export function matchSelectOption(
  options: SelectOptionInfo[],
  wanted: string,
): SelectOptionInfo | null {
  const enabled = options.filter((o) => !o.disabled);
  const w = normalizeOptionText(wanted);
  const tiers: Array<(o: SelectOptionInfo) => boolean> = [
    (o) => o.value === wanted,
    ...(w
      ? [
          (o: SelectOptionInfo) => normalizeOptionText(o.label) === w,
          (o: SelectOptionInfo) => normalizeOptionText(o.value) === w,
          (o: SelectOptionInfo) => normalizeOptionText(o.label).startsWith(w),
          (o: SelectOptionInfo) => normalizeOptionText(o.label).includes(w),
        ]
      : []),
  ];
  for (const tier of tiers) {
    const hits = enabled.filter(tier);
    if (hits.length > 0) return onlyDistinct(hits);
  }
  return null;
}

function describeOptions(options: SelectOptionInfo[], max = 40): string {
  const enabled = options.filter((o) => !o.disabled);
  const shown = enabled
    .slice(0, max)
    .map((o) =>
      o.label && o.label !== o.value
        ? `"${o.label}" (value ${JSON.stringify(o.value)})`
        : JSON.stringify(o.value),
    );
  const more = enabled.length > max ? `, … ${enabled.length - max} more` : '';
  return shown.join(', ') + more;
}

/**
 * Pick an option in a native `<select>`. `target` is a selector or the
 * field's label text; `wanted` is the option's value or visible label.
 * Custom dropdowns (a div that opens a list) are not `<select>`s: the error
 * says so, and the agent clicks the control and then the option instead.
 */
export async function browserSelect(
  host: unknown,
  target: string,
  wanted: string | undefined,
): Promise<BrowserToolResult> {
  const t = target.trim();
  if (!t) return result('select', false, undefined, 'target is required');
  // "" is a legitimate option value (clearing an optional select); only a
  // missing operand is an error.
  if (typeof wanted !== 'string') {
    return result('select', false, undefined, 'value is required (option value or label)');
  }
  try {
    const page = getActivePage(host);
    let loc: LocatorLike | ReturnType<NaturalLanguageLocator['first']> | null = null;
    let method = 'locator';
    if (looksLikeSelectorTarget(t)) {
      loc = resolveEditableLocator(page, t);
    } else if (typeof page.getByLabel === 'function') {
      const matches = page.getByLabel(t, { exact: false });
      if (!(await locatorIsEmpty(matches))) {
        loc = matches.first();
        method = 'getByLabel';
      }
    }
    if (!loc) {
      return result(
        'select',
        false,
        undefined,
        `No field labelled "${t}". Run read_page to get the page's form controls and their selectors, then pass one.`,
      );
    }
    if (typeof loc.selectOption !== 'function') {
      return result('select', false, undefined, 'This browser cannot set select options');
    }
    let options: SelectOptionInfo[] | null = null;
    if (typeof loc.evaluate === 'function') {
      let raw: unknown;
      try {
        // Bounded: the evaluate waits for the target to attach, and the page
        // default (30s) would stall a missing selector long before
        // selectOption's own timeout even starts.
        raw = await loc.evaluate(readSelectOptions, undefined, {
          timeout: LOCATOR_ACTION_TIMEOUT_MS,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return result(
          'select',
          false,
          undefined,
          `Could not find "${t}" within ${LOCATOR_ACTION_TIMEOUT_MS / 1000}s (${msg.split('\n')[0]}). Run read_page to get the page's form controls and their selectors.`,
        );
      }
      if (raw === null) {
        return result(
          'select',
          false,
          undefined,
          `"${t}" is not a native <select>. For a custom dropdown, click the control to open it, then click the option text.`,
        );
      }
      if (Array.isArray(raw)) options = raw as SelectOptionInfo[];
    }
    if (!options || typeof loc.evaluate !== 'function') {
      // Without the option list there is no way to know which option a
      // value or label names, or to confirm what got selected.
      return result('select', false, undefined, `Could not read the options of "${t}"`);
    }
    const hit = matchSelectOption(options, wanted);
    if (!hit) {
      return result(
        'select',
        false,
        undefined,
        `No single option matches "${wanted}". Options: ${describeOptions(options)}`,
      );
    }
    // By index: a value or label can repeat, and Playwright would pick the
    // first option carrying it rather than the one matched above.
    await loc.selectOption({ index: hit.index }, { timeout: LOCATOR_ACTION_TIMEOUT_MS });
    // Report what the page actually holds, not what we asked for: a change
    // handler can reset or rewrite the select.
    // The result describes the page after the select, never the pre-select
    // snapshot: a change handler can move the selection or rewrite the
    // chosen option's value / label in place.
    const now = (await loc.evaluate(readSelectedOption, undefined, {
      timeout: LOCATOR_ACTION_TIMEOUT_MS,
    })) as SelectOptionInfo | null;
    if (!isSameSelectOption(hit, now)) {
      const shows = now
        ? `"${now.label || now.value}" (value ${JSON.stringify(now.value)})`
        : 'no option';
      return result(
        'select',
        false,
        { requested: hit, now },
        `Selected "${hit.label || hit.value}" (value ${JSON.stringify(hit.value)}) but the field now shows ${shows}; the page changed it. Take a screenshot before continuing.`,
      );
    }
    return result('select', true, {
      method,
      index: now!.index,
      value: now!.value,
      label: now!.label,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('select', false, undefined, msg);
  }
}

export async function browserExtract(
  host: unknown,
  instruction?: string,
  schema?: Record<string, unknown>,
): Promise<BrowserToolResult> {
  try {
    if (schema && typeof schema === 'object' && instruction?.trim()) {
      const policy = validateBrowserExtractSchema(schema);
      if (!policy.ok) {
        return result('extract', false, undefined, policy.error);
      }
    }
    const snap = await capturePageSnapshot(host);
    return result('extract', true, {
      url: snap.url,
      title: snap.title,
      text: snap.textExcerpt,
      instruction: instruction?.trim() || undefined,
      note: 'Host extract is a Playwright page snapshot (no nested LLM). Parse this text yourself; use screenshot if you need layout.',
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('extract', false, undefined, msg);
  }
}

export async function browserScreenshot(host: unknown): Promise<BrowserToolResult> {
  try {
    const page = getActivePage(host);
    const b64 =
      (await captureEmulatedScreen(host, 72)) ??
      Buffer.from(await page.screenshot({ type: 'jpeg', quality: 72 })).toString('base64');
    if (b64.length > BROWSER_SCREENSHOT_BASE64_MAX_CHARS) {
      return result(
        'screenshot',
        false,
        undefined,
        'Screenshot exceeds the maximum capture size the host will hold in memory',
      );
    }
    return { ok: true, op: 'screenshot', data: { mime: 'image/jpeg' }, imageBase64: b64 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('screenshot', false, undefined, msg);
  }
}

async function scrollBy(page: HubPage, deltaY: number): Promise<void> {
  if (page.mouse?.wheel) {
    await page.mouse.wheel(0, deltaY);
    return;
  }
  if (typeof page.scroll === 'function') {
    await page.scroll(0, 0, 0, deltaY);
    return;
  }
  await page.evaluate(`window.scrollBy(0, ${deltaY})`);
}

export async function browserScroll(host: unknown, direction: string): Promise<BrowserToolResult> {
  const d = direction.trim().toLowerCase();
  if (!d)
    return result('scroll', false, undefined, 'direction is required (up, down, top, bottom)');
  try {
    const page = getActivePage(host);
    if (d === 'top') {
      await page.evaluate('window.scrollTo(0, 0)');
    } else if (d === 'bottom') {
      await page.evaluate(
        `window.scrollTo(0, Math.max(document.body.scrollHeight, document.documentElement.scrollHeight))`,
      );
    } else if (d === 'up') {
      await scrollBy(page, -SCROLL_DELTA_PX);
    } else if (d === 'down') {
      await scrollBy(page, SCROLL_DELTA_PX);
    } else {
      return result(
        'scroll',
        false,
        undefined,
        `Unknown direction "${direction}" — use up, down, top, or bottom`,
      );
    }
    return result('scroll', true, { direction: d });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('scroll', false, undefined, msg);
  }
}

export async function browserBack(
  host: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  policyOpts: BrowserNavigationPolicyOpts = browserNavigationPolicyFromConfig(),
): Promise<BrowserToolResult> {
  try {
    const page = getActivePage(host);
    await withDocumentNavigationUrlPolicy(
      host,
      async () => {
        await page.goBack?.(navOpts(timeoutMs));
      },
      policyOpts,
    );
    const finalUrl = page.url();
    const landed = validateBrowserNavigationUrl(finalUrl, policyOpts);
    if (!landed.ok) {
      return result(
        'back',
        false,
        undefined,
        `History navigation landed on a disallowed URL: ${landed.error}`,
      );
    }
    return result('back', true, { url: finalUrl });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('back', false, undefined, msg);
  }
}

export async function browserForward(
  host: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  policyOpts: BrowserNavigationPolicyOpts = browserNavigationPolicyFromConfig(),
): Promise<BrowserToolResult> {
  try {
    const page = getActivePage(host);
    await withDocumentNavigationUrlPolicy(
      host,
      async () => {
        await page.goForward?.(navOpts(timeoutMs));
      },
      policyOpts,
    );
    const finalUrl = page.url();
    const landed = validateBrowserNavigationUrl(finalUrl, policyOpts);
    if (!landed.ok) {
      return result(
        'forward',
        false,
        undefined,
        `History navigation landed on a disallowed URL: ${landed.error}`,
      );
    }
    return result('forward', true, { url: finalUrl });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('forward', false, undefined, msg);
  }
}

export async function browserWaitFixed(
  host: unknown,
  condition: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<BrowserToolResult> {
  const c = condition.trim();
  if (!c) return result('wait', false, undefined, 'condition is required');
  try {
    const page = getActivePage(host);
    const lower = c.toLowerCase();
    const waitState = async (state: string) => {
      if (!page.waitForLoadState) throw new Error('waitForLoadState is not available');
      await page.waitForLoadState(state, { timeout: timeoutMs });
    };
    if (lower === 'networkidle' || lower === 'network_idle' || lower === 'network-idle') {
      await waitState('networkidle');
      return result('wait', true, { kind: 'networkidle' });
    }
    if (lower === 'load') {
      await waitState('load');
      return result('wait', true, { kind: 'load' });
    }
    if (lower === 'domcontentloaded' || lower === 'dom') {
      await waitState('domcontentloaded');
      return result('wait', true, { kind: 'domcontentloaded' });
    }
    const selPrefix = /^selector:\s*/i.exec(c);
    const selector = selPrefix ? c.slice(selPrefix[0].length).trim() : c;
    if (!page.waitForSelector) throw new Error('waitForSelector is not available');
    await page.waitForSelector(selector, {
      state: 'visible',
      timeout: timeoutMs,
    });
    return result('wait', true, { kind: 'selector', selector });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('wait', false, undefined, msg);
  }
}

/** Max form controls `read_page` lists. */
export const READ_PAGE_MAX_FIELDS = 120;

/**
 * Lists visible form controls with a selector the agent can pass straight to
 * click / type / select, so it does not burn a turn guessing one. Runs in the
 * page as an expression string.
 */
const READ_PAGE_FIELDS_JS = `(function(){
  const MAX = ${READ_PAGE_MAX_FIELDS};
  const esc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/[^\\w-]/g, '\\\\$&');
  const clip = (v, n) => { const s = String(v == null ? '' : v).replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const visible = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
  const unique = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label'); if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.innerText : ''; }).join(' '); if (t.trim()) return t; }
    if (el.labels && el.labels.length) return el.labels[0].innerText;
    if (el.tagName === 'BUTTON' || el.tagName === 'A') return el.innerText;
    return el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
  };
  const selectorOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id && unique('#' + esc(el.id))) return '#' + esc(el.id);
    for (const a of ['data-testid', 'name', 'formcontrolname', 'aria-label']) {
      const v = el.getAttribute(a);
      if (v) { const s = tag + '[' + a + '="' + v.replace(/"/g, '\\\\"') + '"]'; if (unique(s)) return s; }
    }
    const all = Array.from(document.querySelectorAll(tag));
    return tag + ' >> nth=' + all.indexOf(el);
  };
  const out = [];
  const els = document.querySelectorAll('input, select, textarea, button, [role=combobox], [role=checkbox], [role=radio], [contenteditable=true]');
  for (const el of els) {
    if (out.length >= MAX) break;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden' || !visible(el)) continue;
    const f = { selector: selectorOf(el), tag: el.tagName.toLowerCase() };
    if (type) f.type = type;
    const role = el.getAttribute('role'); if (role) f.role = role;
    const label = clip(labelOf(el), 80); if (label) f.label = label;
    if (el.tagName === 'SELECT') {
      const o = el.options[el.selectedIndex];
      f.value = o ? clip(o.label || o.textContent, 80) : '';
      f.options = Array.from(el.options).slice(0, 40).map((o) => clip(o.label || o.textContent, 60));
      if (el.options.length > 40) f.options.push('… ' + (el.options.length - 40) + ' more');
    } else if (type === 'checkbox' || type === 'radio') {
      f.checked = !!el.checked;
    } else if (type !== 'password' && 'value' in el && el.value) {
      f.value = clip(el.value, 80);
    }
    if (el.required) f.required = true;
    if (el.disabled) f.disabled = true;
    out.push(f);
  }
  return out;
})()`;

export async function browserReadPage(host: unknown): Promise<BrowserToolResult> {
  try {
    const page = getActivePage(host);
    const text = await page.evaluate(`(function(){
      const b=document.body;
      if(!b) return '';
      return b.innerText || b.textContent || '';
    })()`);
    const s = typeof text === 'string' ? text : String(text ?? '');
    let fields: unknown[] | undefined;
    try {
      const raw = await page.evaluate(READ_PAGE_FIELDS_JS);
      if (Array.isArray(raw) && raw.length > 0) fields = raw;
    } catch {
      // Field listing is a convenience; the page text still answers.
    }
    return result('read_page', true, {
      ...(fields ? { fields } : {}),
      text: s.slice(0, 800_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result('read_page', false, undefined, msg);
  }
}

/** Max `data:` URL length for live WebSocket screenshot preview (browser chat UI). */
export const BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS = 120_000;

export interface BrowserStepUiExtras {
  summary: string;
  extractPreview?: string;
  screenshotWsUrl?: string;
  /** True when a screenshot op succeeded and produced image bytes (not whether a WS preview was sent). */
  screenshotCaptured?: boolean;
  targetSummary?: string;
  errorLine?: string;
}

/** Return type for chat host step + collapsible timeline copy. */
export type BrowserReActStepOutcome = {
  markdown: string;
  hostExit: number;
  hostDetail?: string;
  ui?: BrowserStepUiExtras;
  /** Absolute path Hub persisted for a successful screenshot, if any. */
  savedScreenshotPath?: string;
  /** Page snapshot captured with a successful screenshot, used for Hub traces. */
  pageSnapshot?: { url: string; title: string; textExcerpt: string };
  /** The domain policy refused this op; the rest of the ReAct batch must not run. */
  haltRemaining?: string;
};

export function summarizeJsonPreview(data: unknown, maxChars = 400): string | undefined {
  try {
    const s =
      typeof data === 'string' ? data.slice(0, maxChars + 400) : JSON.stringify(data, null, 0);
    if (s.length <= maxChars) return s;
    return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
  } catch {
    return undefined;
  }
}

/** Present-tense line for streaming browser status under the assistant turn. */
export function browserToolStartLabel(input: BrowserReActActionInput): string {
  const op = (input.op ?? '').trim().toLowerCase();
  const ell = '…';
  switch (op) {
    case 'navigate': {
      const raw = (input.url ?? '').trim();
      if (!raw) return `Navigating${ell}`;
      try {
        const h = new URL(raw).hostname;
        return h ? `Navigating to ${h}${ell}` : `Navigating${ell}`;
      } catch {
        return `Navigating${ell}`;
      }
    }
    case 'click': {
      const t = (input.target ?? '').trim();
      const one = t.replace(/\s+/g, ' ').trim();
      const short = one.length > 72 ? `${one.slice(0, 71)}…` : one;
      const verb = `${clickVerb(input.button)}ing`;
      return short ? `${verb} ${short}…` : `${verb} element…`;
    }
    case 'press': {
      const key = (input.key ?? '').trim().slice(0, 40);
      return key ? `Pressing ${key}…` : 'Pressing key…';
    }
    case 'select': {
      const tgt = (input.target ?? '').trim().replace(/\s+/g, ' ');
      const val = (input.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
      const short = tgt.length > 60 ? `${tgt.slice(0, 59)}…` : tgt;
      if (!short) return 'Choosing option…';
      return val ? `Choosing "${val}" in ${short}…` : `Choosing option in ${short}…`;
    }
    case 'type':
      if (!(input.target ?? '').trim()) return 'Typing…';
      {
        const tgt = (input.target ?? '').trim().replace(/\s+/g, ' ');
        return tgt.length > 72 ? `Typing into ${tgt.slice(0, 71)}…` : `Typing into ${tgt}…`;
      }
    case 'extract':
      if (!(input.instruction ?? '').trim()) return 'Extracting page content…';
      {
        const ins = (input.instruction ?? '').trim().replace(/\s+/g, ' ');
        return ins.length > 64 ? `Extracting ${ins.slice(0, 63)}…` : `Extracting ${ins}…`;
      }
    case 'screenshot':
      return 'Taking screenshot…';
    case 'scroll': {
      const d = (input.direction ?? '').trim();
      return d ? `Scrolling ${d}…` : 'Scrolling…';
    }
    case 'back':
      return 'Going back…';
    case 'forward':
      return 'Going forward…';
    case 'wait': {
      const c = (input.condition ?? '').trim();
      if (!c) return 'Waiting…';
      return c.length > 80 ? `Waiting for ${c.slice(0, 79)}…` : `Waiting for ${c}…`;
    }
    case 'read_page':
      return 'Reading page text…';
    case 'close':
      return 'Closing browser…';
    case 'request_login': {
      const d = normalizeBrowserLoginDomain(input.domain ?? input.url);
      return d ? `Waiting for you to sign in to ${d}…` : 'Waiting for you to sign in…';
    }
    default:
      return 'Running browser tool…';
  }
}

function hostHintFromNavigateData(data: unknown): string | undefined {
  const u = (data as { url?: string } | undefined)?.url;
  if (!u || typeof u !== 'string') return undefined;
  try {
    return new URL(u).hostname;
  } catch {
    const s = u.replace(/^https?:\/\//i, '').split('/')[0];
    return s || undefined;
  }
}

function isBlankPageUrl(url: string | null): boolean {
  return (
    !url ||
    url === 'about:blank' ||
    url.startsWith('chrome://') ||
    // Chromium's net-error interstitial (DNS failure, refused connection, …).
    url.startsWith('chrome-error://')
  );
}

/** The agent's full sign-in URL when it names the same site, else the site root. */
function loginLandingUrl(rawUrl: string | undefined, domain: string): string {
  if (rawUrl) {
    try {
      const u = new URL(rawUrl.trim());
      if (
        (u.protocol === 'https:' || u.protocol === 'http:') &&
        u.hostname.toLowerCase() === domain
      ) {
        return u.href;
      }
    } catch {
      /* not a full URL */
    }
  }
  return `https://${domain}/`;
}

/**
 * Where the chrome tool should pick up after Use my Chrome instead: the
 * current page's origin and full path, without query or fragment (they can
 * carry sign-in tokens). Falls back to the site root.
 */
export function chromeHandoffUrl(pageUrl: string | null, domain: string): string {
  if (pageUrl) {
    try {
      const u = new URL(pageUrl);
      if (u.protocol === 'https:' || u.protocol === 'http:') return `${u.origin}${u.pathname}`;
    } catch {
      /* not a URL */
    }
  }
  return `https://${domain}/`;
}

function loginSaveLine(
  host: BrowserSession,
  saved: boolean | null,
): { line: string; detail: string } {
  if (!host.profile) {
    return {
      line: 'No saved browser profile is attached, so the login lasts only until this browser closes.',
      detail: 'no_profile',
    };
  }
  if (!host.profile.writable) {
    return {
      line: "This session's browser profile is read-only (another session holds it), so the login lasts only until this browser closes.",
      detail: 'read_only',
    };
  }
  return saved
    ? { line: 'The login was saved to the browser profile for future sessions.', detail: 'saved' }
    : {
        line: 'Saving the login to the browser profile failed; it lasts until this browser closes.',
        detail: 'save_failed',
      };
}

async function runRequestLoginStep(
  chatSessionId: string,
  input: BrowserReActActionInput,
  host: BrowserSession,
  opTimeoutMs: number,
  policyOpts: BrowserNavigationPolicyOpts | undefined,
  deps: BrowserLoginHandoffDeps,
): Promise<BrowserReActStepOutcome> {
  const domain = normalizeBrowserLoginDomain(input.domain ?? input.url);
  if (!domain) {
    return {
      markdown:
        '## Browser tool error\nrequest_login needs `domain`: the site to sign in to, e.g. "github.com".',
      hostExit: 1,
      hostDetail: 'bad_domain',
      ui: { summary: 'Sign-in request rejected', errorLine: 'Missing or invalid domain' },
    };
  }
  const stoppedBeforeRequest = (): BrowserReActStepOutcome => ({
    markdown: `## Browser: request_login\nSign-in to ${domain} was not requested: the user stopped this turn.`,
    hostExit: 1,
    hostDetail: 'cancelled_before_request',
    ui: { summary: 'Sign-in not requested (stopped)' },
  });
  if (deps.isCancelled?.()) return stoppedBeforeRequest();

  // Put the human on the site rather than a blank page.
  if (isBlankPageUrl(currentPageUrlOf(host))) {
    const landing = loginLandingUrl(input.url, domain);
    const nav = await browserNavigate(host, landing, opTimeoutMs, policyOpts);
    // A Stop during the navigation found no request to abort; honour it here
    // rather than parking the stopped turn on a fresh request.
    if (deps.isCancelled?.()) return stoppedBeforeRequest();
    // Asking the human to sign in on a blank or error page leaves them staring
    // at nothing; hand the failure back so the agent can find the right URL.
    if (!nav.ok || isBlankPageUrl(currentPageUrlOf(host))) {
      const why = nav.error ?? 'the page did not load';
      return {
        markdown: [
          '## Browser tool error',
          `request_login could not open ${landing}, so no sign-in was requested: ${why}`,
          '',
          'The human was not asked to sign in. Check the site address (search the web for the real sign-in URL if unsure), `navigate` to its sign-in page, then call request_login again.',
        ].join('\n'),
        hostExit: 1,
        hostDetail: 'landing_failed',
        ui: { summary: `Could not open ${domain}`, errorLine: why },
      };
    }
  }

  const release = holdBrowserSessionOpen(chatSessionId);
  const unsubscribe = subscribeBrowserSessionLifecycle((ev) => {
    if (ev.type === 'closed' && ev.id === chatSessionId) {
      abortBrowserLogin(chatSessionId, 'browser_closed');
    }
  });
  const timeoutMs = deps.timeoutMs ?? BROWSER_LOGIN_HANDOFF_TIMEOUT_MS;
  let request: BrowserLoginRequest | null = null;
  let resolution: BrowserLoginResolution;
  try {
    const opened = requestBrowserLogin(
      chatSessionId,
      { domain, reason: input.reason },
      { timeoutMs, onRequested: deps.onRequested },
    );
    request = opened.request;
    resolution = await opened.settled;
  } finally {
    unsubscribe();
    release();
  }
  try {
    deps.onResolved?.(request, resolution);
  } catch (err) {
    console.warn(`[browser-login] onResolved failed: ${String(err)}`);
  }

  const url = currentPageUrlOf(host);
  const trailer = surfaceObservationLines(
    'web',
    resolution.detail === 'browser_closed' ? null : url,
  );
  const body = (text: string) => ['## Browser: request_login', '', text, ...trailer].join('\n');

  switch (resolution.outcome) {
    case 'done': {
      let saved: boolean | null = null;
      if (host.profile?.writable) {
        saved = await host.profile.save().catch(() => false);
      }
      const save = loginSaveLine(host, saved);
      return {
        markdown: body(
          `The human finished signing in to ${domain} in the Agent browser pane. ${save.line} Continue the task from the current page; check it is signed in before relying on that.`,
        ),
        hostExit: 0,
        hostDetail: `done:${save.detail}`,
        ui: { summary: `Signed in to ${domain}`, targetSummary: url ?? undefined },
      };
    }
    case 'cancelled':
      return {
        markdown: body(
          `The human cancelled sign-in to ${domain}. Do not request it again unless they ask. Tell them in chat what you could not finish without signing in. If they want you to sign in yourself, collect the login with an agenthub:credential-request card, not in plain chat.`,
        ),
        hostExit: 2,
        hostDetail: 'cancelled',
        ui: { summary: `Sign-in to ${domain} cancelled` },
      };
    case 'use_chrome': {
      const target = chromeHandoffUrl(url, domain);
      const newTab = JSON.stringify({ tool: 'chrome', op: 'new_tab', url: target });
      return {
        markdown: body(
          [
            `The human chose to continue in their own Chrome instead of signing in to ${domain} here; their Chrome is usually already signed in.`,
            `Continue the task with the chrome tool, starting at the same page: ${newTab}, then read it (read_page) and check it is signed in before relying on that.`,
            'The first chrome op of this session waits for their approval. Do not use the browser tool for this site again, and do not request sign-in here again unless they ask.',
          ].join(' '),
        ),
        hostExit: 0,
        hostDetail: 'use_chrome',
        ui: { summary: `Continuing ${domain} in your Chrome`, targetSummary: target },
      };
    }
    case 'timeout':
      return {
        markdown: body(
          `Nobody completed sign-in to ${domain} within ${Math.round(timeoutMs / 60000)} minutes. Tell the human in chat that the task is waiting on that sign-in; request it again only when they say they are ready.`,
        ),
        hostExit: 2,
        hostDetail: 'timeout',
        ui: { summary: `Sign-in to ${domain} timed out` },
      };
    default:
      return {
        markdown: body(
          resolution.detail === 'browser_closed'
            ? `The browser closed before sign-in to ${domain} finished.`
            : `The sign-in request for ${domain} ended (${resolution.detail ?? 'stopped'}) before the human finished.`,
        ),
        hostExit: 1,
        hostDetail: `aborted:${resolution.detail ?? 'unknown'}`,
        ui: { summary: `Sign-in to ${domain} stopped` },
      };
  }
}

const documentBlockDenyByContext = new WeakMap<object, () => void>();

/**
 * Fail document requests to sites the profile blocks for the life of the
 * browser context, so redirects, link clicks and human moves in the pane are
 * stopped before they load. Installed once per context.
 */
function installDocumentBlockDeny(host: unknown, blockedBy: (url: string) => string | null): void {
  const ctx = contextObjectOf(host);
  if (!ctx || documentBlockDenyByContext.has(ctx)) return;
  const guard = getContextFetchGuard(ctx);
  if (!guard?.installed) return;
  documentBlockDenyByContext.set(
    ctx,
    guard.addDocumentDeny((url) => blockedBy(url) !== null),
  );
}

/**
 * Run one browser tool from a parsed ReAct action. Injects markdown for the model.
 */
export async function runBrowserReActStep(
  chatSessionId: string,
  input: BrowserReActActionInput,
  sessionLaunchOpts: BrowserSessionOptions = {},
  policyOpts?: BrowserNavigationPolicyOpts,
  loginDeps: BrowserLoginHandoffDeps = {},
  domainGate?: BrowserDomainGate,
): Promise<BrowserReActStepOutcome> {
  const opRaw = typeof input.op === 'string' ? input.op.trim() : '';
  if (!opRaw || !BROWSER_REACT_OP_SET.has(opRaw)) {
    logBrowserToolAudit({
      chatSessionId,
      op: opRaw || 'missing',
      ok: false,
      hostExit: 1,
      detail: 'bad_op',
    });
    return {
      markdown: `## Browser tool error\nUnsupported or missing op "${opRaw}"`,
      hostExit: 1,
      hostDetail: 'bad_op',
      ui: {
        summary: 'Unsupported browser action',
        errorLine: opRaw ? `Unknown op "${opRaw}"` : 'Missing browser op',
      },
    };
  }
  const op = opRaw as BrowserToolOp;
  const hadLiveBrowser = !!getBrowserSession(chatSessionId);
  let session: BrowserSession;
  try {
    session = await getOrCreateBrowserSessionForChat(chatSessionId, sessionLaunchOpts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logBrowserToolAudit({
      chatSessionId,
      op: opRaw,
      ok: false,
      hostExit: 1,
      detail: 'launch_failed',
    });
    return {
      markdown: `## Browser tool error\nFailed to open browser session: ${msg}`,
      hostExit: 1,
      hostDetail: 'launch_failed',
      ui: { summary: 'Browser failed to start', errorLine: msg },
    };
  }
  const opTimeoutMs = sessionLaunchOpts.timeoutMs ?? session.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const blockedBy = domainGate?.blockedBy;
  // The only way `host` is set: every browser this step acts on carries the
  // request-time block deny, including one reopened while a wait was pending.
  let host = session;
  const attachHost = (next: BrowserSession): void => {
    host = next;
    if (blockedBy) installDocumentBlockDeny(next, blockedBy);
  };
  attachHost(session);
  const profileNotice = session.profile?.takeNotice() ?? null;
  // A browser this chat used before was closed (idle timeout, reclaimed for
  // another session, restart). Say so, or the agent acts on about:blank as if
  // its half-filled form were still there.
  const relaunchNotice =
    !hadLiveBrowser && chatsWithBrowser.has(chatSessionId) && op !== 'navigate' && op !== 'close'
      ? `**Browser restarted.** The previous browser for this chat was closed (idle for ${Math.round(getBrowserIdleTimeoutMs() / 60_000)} min, reclaimed for another session, or a server restart), so this step ran on a fresh blank page. Earlier page state, including anything typed into a form, is gone. Navigate back and redo it.`
      : null;
  chatsWithBrowser.add(chatSessionId);
  let screenChanged = false;
  let gateNotice: string | null = null;

  const finish = (b: BrowserReActStepOutcome): BrowserReActStepOutcome => {
    if (profileNotice) b = { ...b, markdown: `${b.markdown}\n\n${profileNotice}` };
    if (relaunchNotice) b = { ...b, markdown: `${relaunchNotice}\n\n${b.markdown}` };
    const screenLines = op === 'close' ? [] : screenObservationLines(host, screenChanged);
    if (screenLines.length) b = { ...b, markdown: [b.markdown, ...screenLines].join('\n') };
    if (gateNotice) b = { ...b, markdown: `${gateNotice}\n\n${b.markdown}` };
    logBrowserToolAudit({
      chatSessionId,
      op: opRaw,
      ok: b.hostExit === 0,
      hostExit: b.hostExit,
      detail: sanitizeBrowserToolAuditDetail({
        op: opRaw,
        hostExit: b.hostExit,
        hostDetail: typeof b.hostDetail === 'string' ? b.hostDetail : undefined,
        navigateUrl: input.url,
      }),
      urlSnippet: opRaw === 'navigate' ? redactUrlForBrowserAudit(input.url) : undefined,
    });
    return b;
  };

  // Never inline image bytes here: this markdown becomes pending context, which
  // is byte-capped. Image-bearing ops persist to disk and report a path.
  const fmt = (r: BrowserToolResult, title: string) => {
    const { imageBase64, ...rest } = shrinkBrowserToolResultForMarkdown(r);
    const display = { ...rest, imageBase64: imageBase64 ? '<omitted>' : undefined };
    return [
      `## ${title}`,
      '',
      '```json',
      JSON.stringify(display, null, 2),
      '```',
      ...surfaceObservationLines('web', r.op === 'close' ? null : currentPageUrlOf(host)),
    ].join('\n');
  };

  /** Leave a page the policy blocks. Returns the blocking policy domain, if any. */
  const leaveBlockedPage = async (): Promise<{ host: string; by: string } | null> => {
    if (!blockedBy) return null;
    const url = currentPageUrlOf(host);
    const by = url ? blockedBy(url) : null;
    if (!url || !by) return null;
    try {
      await getActivePage(host).goto('about:blank');
    } catch {
      // The refusal below still stops the agent using the page.
    }
    return { host: normalizeBrowserLoginDomain(url) ?? by, by };
  };
  const blockedPageOutcome = (b: { host: string; by: string }): BrowserReActStepOutcome => ({
    markdown: [
      `## Browser: ${op} refused`,
      '',
      `The page ended up on ${b.host}, which is ${describeBrowserBlock(b.by)}. The host left the page and discarded this step's result. Do not open, read or act on that site, or reach it another way. Tell the human in chat what you could not do.`,
    ].join('\n'),
    hostExit: 2,
    hostDetail: 'blocked_domain',
    haltRemaining: `browser ${op} reached ${b.host}, which the domain policy blocks`,
    ui: { summary: `Blocked: ${b.host}`, errorLine: `Blocked: ${b.host}` },
  });

  // A page already on a blocked site (a human moved there, or a navigation
  // the request-time deny could not see) is off limits to every op.
  // Close only tears the session down, so it must always run.
  if (op !== 'navigate' && op !== 'close') {
    const already = await leaveBlockedPage();
    if (already) return finish(blockedPageOutcome(already));
  }

  if (sessionLaunchOpts.screen !== undefined && op !== 'close') {
    try {
      screenChanged = await setBrowserSessionScreen(host, sessionLaunchOpts.screen);
      const url = currentPageUrlOf(host);
      // Apps read the device once, while loading, so the open document has to
      // go. Leaving it first matters for `navigate` too: a URL that differs only
      // in its hash would keep it. Opened by URL, because a reload would send a
      // submitted form a second time.
      if (screenChanged && url && /^https?:/i.test(url)) {
        await getActivePage(host).goto('about:blank');
        if (op !== 'navigate') {
          const r = await browserNavigate(host, url, opTimeoutMs, policyOpts);
          if (!r.ok) throw new Error(`the page did not load again: ${r.error}`);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return finish({
        markdown: `## Browser tool error\nThe screen size of this QA case could not be set: ${msg}`,
        hostExit: 1,
        hostDetail: 'screen_failed',
        ui: { summary: 'Screen size could not be set', errorLine: msg },
      });
    }
  }

  // Not an agent step: the human must be able to drive the pane while it waits.
  if (op === 'request_login') {
    const loginDomain = normalizeBrowserLoginDomain(input.domain ?? input.url);
    const loginBlockedBy = loginDomain && blockedBy ? blockedBy(`https://${loginDomain}/`) : null;
    if (loginDomain && loginBlockedBy) {
      return finish({
        markdown: `## Browser: request_login refused\n\n${loginDomain} is ${describeBrowserBlock(loginBlockedBy)}. Do not open it or ask for a sign-in to it. Tell the human in chat what you could not do.`,
        hostExit: 2,
        hostDetail: 'blocked_domain',
        haltRemaining: `request_login for ${loginDomain} was refused by the domain policy`,
        ui: { summary: `Blocked: ${loginDomain}`, errorLine: `Blocked: ${loginDomain}` },
      });
    }
    const login = await runRequestLoginStep(
      chatSessionId,
      input,
      host,
      opTimeoutMs,
      policyOpts,
      loginDeps,
    );
    // The human may have closed and reopened the browser while signing in.
    const live = getBrowserSession(chatSessionId);
    if (live) attachHost(live);
    const landed = await leaveBlockedPage();
    return finish(landed ? blockedPageOutcome(landed) : login);
  }

  // Runs before the op is marked in flight: an approval can wait for hours,
  // and the human must be able to use the pane meanwhile.
  if (
    domainGate &&
    (op === 'navigate' || op === 'click' || op === 'type' || op === 'press' || op === 'select')
  ) {
    const gateUrl = op === 'navigate' ? (input.url ?? null) : currentPageUrlOf(host);
    // A URL like about:blank or data: does not say whose document it is.
    const pageOrigin =
      op !== 'navigate' && gateUrl && !/^https?:/i.test(gateUrl.trim())
        ? await readActivePageOrigin(host)
        : undefined;
    let gate: Awaited<ReturnType<BrowserDomainGate>>;
    try {
      gate = await domainGate({
        op,
        url: gateUrl,
        target: input.target,
        text: input.text,
        button: input.button,
        key: input.key,
        pageOrigin,
      });
    } catch (err) {
      // Fail closed: an op the policy could not clear does not run.
      console.warn(`[browser-policy] gate failed, refusing ${op}: ${String(err)}`);
      gate = {
        proceed: false,
        markdown: `## Browser: ${op} refused\n\nThe host could not check the human's browser profile policy, so \`${op}\` was not performed. Do not retry it or reach the site another way. Tell the human in chat what you could not do.`,
        hostDetail: 'policy_unavailable',
        summary: 'Policy check failed',
        halt: `browser ${op} was refused: the domain policy could not be checked`,
      };
    }
    if (!gate.proceed) {
      return finish({
        markdown: gate.markdown,
        hostExit: 2,
        hostDetail: gate.hostDetail,
        haltRemaining: gate.halt,
        ui: { summary: gate.summary, errorLine: gate.summary },
      });
    }
    if (gate.notice) {
      // We waited on a human; the browser may have closed or moved on.
      try {
        attachHost(await getOrCreateBrowserSessionForChat(chatSessionId, sessionLaunchOpts));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return finish({
          markdown: `## Browser tool error\nFailed to reopen browser session: ${msg}`,
          hostExit: 1,
          hostDetail: 'launch_failed',
          ui: { summary: 'Browser failed to start', errorLine: msg },
        });
      }
      // The approval was for this exact page. Another page on the same site
      // (order 2 instead of order 1) is a different action.
      const nowUrl = currentPageUrlOf(host);
      if (op !== 'navigate' && nowUrl !== gateUrl) {
        return finish({
          markdown: `## Browser: ${op} not performed\n\nThe human approved \`${op}\` on ${gateUrl ?? 'the page'}, but the page is now ${nowUrl ?? 'closed'}. Nothing was done. Look at the page again; acting on it needs a fresh approval.`,
          hostExit: 1,
          hostDetail: 'page_changed_during_approval',
          ui: { summary: 'Page changed during approval', errorLine: 'Page changed' },
        });
      }
      // Re-check the policy against the page as it is now: the site may have
      // been blocked while the approval was pending.
      const nowBlocked = await leaveBlockedPage();
      if (nowBlocked) return finish(blockedPageOutcome(nowBlocked));
      gateNotice = gate.notice;
    }
  }

  const runOp = async (): Promise<BrowserReActStepOutcome> => {
    switch (op) {
      case 'close': {
        const closed = await closeBrowserSession(chatSessionId);
        const r = result('close', true, { closed });
        return {
          markdown: fmt(r, 'Browser: close'),
          hostExit: 0,
          hostDetail: 'close',
          ui: { summary: 'Browser session closed' },
        };
      }
      case 'navigate': {
        const r = await browserNavigate(host, input.url ?? '', opTimeoutMs, policyOpts);
        const openedHost = r.ok ? hostHintFromNavigateData(r.data) : undefined;
        return {
          markdown: fmt(r, 'Browser: navigate'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? input.url?.slice(0, 120) : r.error,
          ui: r.ok
            ? {
                summary: openedHost ? `Opened ${openedHost}` : 'Page loaded',
                targetSummary: input.url?.slice(0, 220),
              }
            : {
                summary: 'Navigation failed',
                errorLine: r.error,
                targetSummary: input.url?.slice(0, 220),
              },
        };
      }
      case 'click': {
        const r = await browserClick(host, input.target ?? '', input.button);
        return {
          markdown: fmt(r, 'Browser: click'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? (r.data as { method?: string })?.method : r.error,
          ui: r.ok
            ? {
                summary: `${clickVerb(input.button)} completed`,
                targetSummary: input.target?.slice(0, 220),
              }
            : {
                summary: 'Click failed',
                errorLine: r.error,
                targetSummary: input.target?.slice(0, 220),
              },
        };
      }
      case 'press': {
        const r = await browserPress(host, input.key ?? '', input.target);
        return {
          markdown: fmt(r, 'Browser: press'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? 'press' : r.error,
          ui: r.ok
            ? {
                summary: `Pressed ${(r.data as { key: string }).key}`,
                targetSummary: input.target?.slice(0, 160),
              }
            : {
                summary: 'Key press failed',
                errorLine: r.error,
                targetSummary: input.target?.slice(0, 160),
              },
        };
      }
      case 'select': {
        const r = await browserSelect(host, input.target ?? '', input.text);
        const picked = r.ok ? (r.data as { label?: string; value?: string }) : undefined;
        return {
          markdown: fmt(r, 'Browser: select'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? 'select' : r.error,
          ui: r.ok
            ? {
                summary: `Selected ${picked?.label || picked?.value || 'option'}`,
                targetSummary: input.target?.slice(0, 160),
              }
            : {
                summary: 'Select failed',
                errorLine: r.error,
                targetSummary: input.target?.slice(0, 160),
              },
        };
      }
      case 'type': {
        const r = await browserType(host, input.target ?? '', input.text ?? '');
        return {
          markdown: fmt(r, 'Browser: type'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? (r.data as { method?: string })?.method : r.error,
          ui: r.ok
            ? {
                summary: 'Typed into field',
                targetSummary: input.target?.slice(0, 160),
              }
            : {
                summary: 'Type action failed',
                errorLine: r.error,
                targetSummary: input.target?.slice(0, 160),
              },
        };
      }
      case 'extract': {
        const r = await browserExtract(host, input.instruction, input.schema);
        const preview = r.ok ? summarizeJsonPreview(r.data) : undefined;
        return {
          markdown: fmt(r, 'Browser: extract'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? 'extract' : r.error,
          ui: r.ok
            ? { summary: 'Extracted page data', extractPreview: preview }
            : { summary: 'Extract failed', errorLine: r.error },
        };
      }
      case 'screenshot': {
        const r = await browserScreenshot(host);
        const { imageBase64, ...rest } = r;
        const mime = (r.data as { mime?: string } | undefined)?.mime ?? 'image/jpeg';
        // The image goes to a file, never into continuation markdown — inlined
        // base64 blew the 128 KiB pending-context cap and evicted every other
        // observation in the turn.
        const saved =
          r.ok && imageBase64
            ? saveBrowserScreenshot({
                sessionId: chatSessionId,
                dataDir: resolveScreenshotDataDir(),
                imageBase64,
                mime,
                label: 'browser',
              })
            : null;
        const lean = {
          ...rest,
          data: r.ok ? { ...(r.data as object | undefined), savedPath: saved?.absPath } : r.data,
          imageBase64: imageBase64
            ? saved
              ? '<saved to file>'
              : '<capture not persisted>'
            : undefined,
        };
        const lines = [
          '## Browser: screenshot',
          '',
          '```json',
          JSON.stringify(lean, null, 2),
          '```',
          ...surfaceObservationLines('web', currentPageUrlOf(host)),
        ];
        let screenshotWsUrl: string | undefined;
        let pageSnapshot: { url: string; title: string; textExcerpt: string } | undefined;
        if (r.ok && imageBase64) {
          lines.push(...screenshotObservationLines(saved, mime));
          try {
            pageSnapshot = await capturePageSnapshot(host);
            lines.push(...pageSnapshotObservationLines(pageSnapshot));
          } catch {
            // Snapshot is advisory — never fail a successful capture.
          }
          const dataUrl = `data:${mime};base64,${imageBase64}`;
          if (dataUrl.length <= BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS) {
            screenshotWsUrl = dataUrl;
          }
        }
        return {
          markdown: lines.join('\n'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? 'screenshot' : r.error,
          savedScreenshotPath: saved?.absPath,
          pageSnapshot,
          ui: r.ok
            ? {
                summary: 'Screenshot captured',
                screenshotWsUrl,
                screenshotCaptured: Boolean(imageBase64),
              }
            : { summary: 'Screenshot failed', errorLine: r.error },
        };
      }
      case 'scroll': {
        const r = await browserScroll(host, input.direction ?? '');
        return {
          markdown: fmt(r, 'Browser: scroll'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? input.direction : r.error,
          ui: r.ok
            ? {
                summary: `Scrolled ${(input.direction ?? '').trim()}`,
                targetSummary: input.direction,
              }
            : { summary: 'Scroll failed', errorLine: r.error },
        };
      }
      case 'back': {
        const r = await browserBack(host, opTimeoutMs, policyOpts);
        const openedHost = r.ok ? hostHintFromNavigateData(r.data) : undefined;
        return {
          markdown: fmt(r, 'Browser: back'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? (r.data as { url?: string } | undefined)?.url : r.error,
          ui: r.ok
            ? { summary: openedHost ? `Back · ${openedHost}` : 'Navigated back' }
            : { summary: 'Back navigation failed', errorLine: r.error },
        };
      }
      case 'forward': {
        const r = await browserForward(host, opTimeoutMs, policyOpts);
        const openedHost = r.ok ? hostHintFromNavigateData(r.data) : undefined;
        return {
          markdown: fmt(r, 'Browser: forward'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? (r.data as { url?: string } | undefined)?.url : r.error,
          ui: r.ok
            ? { summary: openedHost ? `Forward · ${openedHost}` : 'Navigated forward' }
            : { summary: 'Forward navigation failed', errorLine: r.error },
        };
      }
      case 'wait': {
        const r = await browserWaitFixed(host, input.condition ?? '', opTimeoutMs);
        return {
          markdown: fmt(r, 'Browser: wait'),
          hostExit: r.ok ? 0 : 1,
          hostDetail: r.ok ? (r.data as { kind?: string } | undefined)?.kind : r.error,
          ui: r.ok
            ? { summary: `Wait finished (${input.condition ?? ''})`.slice(0, 220) }
            : { summary: 'Wait timed out', errorLine: r.error },
        };
      }
      case 'read_page': {
        const r = await browserReadPage(host);
        const body = r.data as { text?: string } | undefined;
        const pageText = body?.text ?? '';
        if (!r.ok) {
          return {
            markdown: fmt(r, 'Browser: read_page'),
            hostExit: 1,
            hostDetail: r.error,
            ui: { summary: 'Read page failed', errorLine: r.error },
          };
        }
        const maxShow = 24_000;
        const fullLen = pageText.length;
        const snippet =
          fullLen > maxShow
            ? `${pageText.slice(0, maxShow)}\n\n… [truncated, ${fullLen} chars total]`
            : pageText;
        const lean = {
          ok: true,
          op: 'read_page' as const,
          data: { text: snippet, totalChars: fullLen },
        };
        const lines = [
          '## Browser: read_page',
          '',
          '```json',
          JSON.stringify(lean, null, 2),
          '```',
          ...surfaceObservationLines('web', currentPageUrlOf(host)),
        ];
        const preview = snippet.length <= 520 ? snippet : `${snippet.slice(0, 519)}…`;
        return {
          markdown: lines.join('\n'),
          hostExit: 0,
          hostDetail: `chars:${fullLen}`,
          ui: {
            summary: `Read ${fullLen.toLocaleString()} characters from page`,
            extractPreview: preview,
          },
        };
      }
      default: {
        return {
          markdown: `## Browser tool error\nUnsupported op`,
          hostExit: 1,
          hostDetail: 'bad_op',
          ui: { summary: 'Unsupported browser op', errorLine: 'bad_op' },
        };
      }
    }
  };

  incrementBrowserToolOpEntered(chatSessionId);
  let outcome: BrowserReActStepOutcome;
  const documentPolicy = policyOpts ?? browserNavigationPolicyFromConfig();
  try {
    if (op !== 'close') {
      const check = (url: string) =>
        validateBrowserNavigationUrl(url, documentPolicy).ok && !blockedBy?.(url);
      let guard = publicDocumentGuards.get(host);
      if (!guard) {
        guard = { installed: false, check };
        publicDocumentGuards.set(host, guard);
        const state = guard;
        const installed = await installPersistentDocumentNavigationGuard(host, (url) =>
          state.check(url),
        );
        guard.installed = installed.installed;
      } else guard.check = check;
    }
    outcome = await withBrowserDialogs(host, input, async () => {
      let outcome: BrowserReActStepOutcome;
      try {
        outcome = await runOp();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        outcome = {
          markdown: `## Browser tool error\n${msg}`,
          hostExit: 1,
          hostDetail: 'threw',
          ui: { summary: 'Browser threw an error', errorLine: msg },
        };
      }
      // Catches what the request-time deny cannot: bfcache history moves, and
      // contexts where the Fetch guard is not installed.
      if (op !== 'close') {
        const landed = await leaveBlockedPage();
        if (landed) outcome = blockedPageOutcome(landed);
        const url = currentPageUrlOf(host);
        // A navigation that failed by itself keeps its own error.
        const failedLoad = outcome.hostExit !== 0 && url?.startsWith('chrome-error:');
        const allowed =
          url && url !== 'about:blank' && !failedLoad
            ? validateBrowserNavigationUrl(url, documentPolicy)
            : null;
        if (allowed && !allowed.ok) {
          await getActivePage(host)
            .goto('about:blank')
            .catch(() => {});
          outcome = {
            markdown: `## Browser: ${op} refused\nThe action reached a blocked address. Its result was discarded. ${allowed.error}`,
            hostExit: 2,
            hostDetail: 'blocked_navigation',
            ui: { summary: 'Blocked address', errorLine: allowed.error },
          };
        }
      }
      return outcome;
    });
  } finally {
    notifyBrowserToolOpEnded(chatSessionId);
  }
  return finish(outcome);
}
