/**
 * Host-mediated `tool: preview` ReAct actions.
 *
 * Lets an agent OBSERVE (state / logs / screenshot), START (`start`), and
 * DRIVE (navigate by route, click, type, scroll, wait, read_page, extract)
 * the preview — managed dev server — for the agent's own session.
 *
 * Invariants:
 * - **Start is agent-callable; stop stays human-only.** `op: "start"` invokes
 *   the same boot path as the toolbar (`startSessionPreview`). There is no
 *   stop op — tearing down a live preview mid-turn is reserved for the human
 *   **Stop preview** control.
 * - **Origin-pinned egress.** The agent's regular `browser` tool blocks
 *   loopback targets (SSRF policy), so previews on `localhost:<port>` are
 *   unreachable from it. The preview drive browser session relaxes that block
 *   for exactly ONE origin — the session's own preview origin — via
 *   `BrowserNavigationPolicyOpts.allowOrigins`. Navigation input is a `route`
 *   (path), never a URL, so the agent cannot point this tool anywhere else.
 *   The pin is enforced at REQUEST time by a persistent CDP document guard
 *   (off-origin main-frame requests are failed before they egress — covers
 *   click/type-driven navigations, form submits, client-side redirects, and
 *   redirect hops) and re-checked post-op by `guardEscape`, which reverts to
 *   the preview root and withholds any captured content.
 * - **Own session only.** The preview group is resolved from the chat session
 *   id; there is no way to address another session's preview.
 */

import { withBrowserDialogs, type BrowserDialogOptions } from '../browser-dialogs.js';
import type { BrowserSessionOptions } from '../browser.js';
import {
  closeBrowserSession,
  getBrowserSession,
  setBrowserSessionScreen,
  DEFAULT_TIMEOUT_MS,
  incrementBrowserToolOpEntered,
  notifyBrowserToolOpEnded,
} from '../browser.js';
import {
  browserClick,
  browserPress,
  clickVerb,
  browserExtract,
  browserNavigate,
  browserReadPage,
  browserScreenshot,
  browserScroll,
  browserSelect,
  browserType,
  browserWaitFixed,
  capturePageSnapshot,
  getActivePage,
  getOrCreateBrowserSessionForChat,
  pageSnapshotObservationLines,
  installPersistentDocumentNavigationGuard,
  screenObservationLines,
  shrinkBrowserToolResultForMarkdown,
  surfaceObservationLines,
  BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS,
  type BrowserReActStepOutcome,
  type BrowserToolResult,
} from '../browser-tools.js';
import {
  PREVIEW_OFF_ORIGIN_HINT,
  type BrowserNavigationPolicyOpts,
} from '../browser-navigation-url.js';
import {
  resolveScreenshotDataDir,
  saveBrowserScreenshot,
  screenshotObservationLines,
} from '../browser-screenshot-store.js';
import { clipUtf8StringToMaxBytes } from '../utf8-clip.js';
import {
  ackPreviewFollow,
  getPreviewViewing,
  peekPreviewRouteToFollow,
} from './preview-viewing.js';
import {
  formatVerificationGateMarkdown,
  parseVerifyAction,
  verifyRecordedHeader,
  type RecordVerificationOutcome,
  type VerificationGate,
  type VerificationResult,
} from '../verification-evidence.js';

// Ops

/** Single source of truth for ReAct `tool: preview` operations (keep in sync with parseReActBlock). */
export const PREVIEW_REACT_OPS = [
  'start',
  'state',
  'logs',
  'screenshot',
  'navigate',
  'click',
  'type',
  'press',
  'select',
  'scroll',
  'wait',
  'read_page',
  'extract',
  'close',
  'verify',
  'verify_status',
] as const;

export type PreviewReActOp = (typeof PREVIEW_REACT_OPS)[number];

export const PREVIEW_REACT_OP_SET: ReadonlySet<string> = new Set(PREVIEW_REACT_OPS);

/**
 * Ops that need a server-side Chromium pointed at the preview. These are
 * origin-pinned to this session's preview (not the public web), so they stay
 * available even when the generic `browser` tool is off — every engine can
 * screenshot the running app. `start` / `state` / `logs` are host-side and
 * always on.
 *
 * These are also exactly the ops that must register as in-flight browser tool
 * ops on `preview:<sessionId>`, so the Agent browser pane routes to the preview
 * surface and human viewer input is excluded while an agent step runs.
 */
export const PREVIEW_DRIVE_OPS: ReadonlySet<string> = new Set([
  'screenshot',
  'navigate',
  'click',
  'type',
  'press',
  'select',
  'scroll',
  'wait',
  'read_page',
  'extract',
  'close',
  'verify',
]);

/**
 * Ops that first move the drive browser to the page the human is viewing in
 * the preview pane (when they moved since the last follow). Input ops act on
 * the page the agent already looked at, and `verify` on the page the agent
 * chose, so neither follows.
 */
export const PREVIEW_FOLLOW_OPS: ReadonlySet<string> = new Set([
  'screenshot',
  'read_page',
  'extract',
]);

function isOnRoute(current: string | null | undefined, origin: string, route: string): boolean {
  if (!current) return false;
  try {
    const here = new URL(current);
    const want = new URL(route, origin);
    return (
      here.origin === want.origin &&
      here.pathname === want.pathname &&
      here.search === want.search &&
      here.hash === want.hash
    );
  } catch {
    return false;
  }
}

export const PREVIEW_LOGS_DEFAULT_TAIL = 200;
export const PREVIEW_LOGS_MAX_TAIL = 1000;
/** Byte cap for the log fence injected into continuation markdown. */
export const PREVIEW_LOGS_MARKDOWN_MAX_BYTES = 48_000;

// Inputs / deps

/** Fields parsed from `<agenthub:react>` preview actions (see chat.ts). */
export interface PreviewReActActionInput extends BrowserDialogOptions {
  op: string;
  /** navigate / start — path within the preview app; must start with `/`. */
  route?: string;
  /** start — optional reason recorded on the preview task. */
  reason?: string;
  /** logs — number of tail lines (default 200, max 1000). */
  tail?: number;
  target?: string;
  /** click: mouse button (default left). */
  button?: string;
  /** press: a key or chord, e.g. `Escape`. */
  key?: string;
  text?: string;
  instruction?: string;
  schema?: Record<string, unknown>;
  direction?: string;
  condition?: string;
  /** verify — feature id, name or alias from the feature map. */
  feature?: string;
  /** verify — what the agent observed against the feature's proof. */
  result?: string;
  /** verify — short description of what the screenshot shows. */
  note?: string;
}

/**
 * Evidence recorder behind `verify` / `verify_status`. Wired in chat.ts to
 * server/verification-evidence.ts; tests pass a fake.
 */
export interface PreviewVerificationDeps {
  record(input: {
    feature: string;
    result: VerificationResult;
    note?: string;
    screenshot: { body: Buffer; contentType: string } | null;
  }): Promise<RecordVerificationOutcome>;
  status(): Promise<VerificationGate | null>;
}

/**
 * Structural minimum of a preview group row the tool reads.
 */
export interface PreviewReactRow {
  id: string;
  status: string;
  url: string;
  port: number;
  started_at: string;
  last_active_at: string;
  /** Every port of a multi-port app and the path it is served under. */
  ports?: ReadonlyArray<{ port: number; label: string; path: string }>;
}

/**
 * Structural subset of the dev-server runtime used here (test seam).
 */
export interface PreviewRuntimeForReact {
  getActiveBySessionId(sessionId: string): PreviewReactRow | null;
  getLogTail(groupId: string): string[];
  touchPreview(groupId: string): void;
  /**
   * `sessionId` resolves the session's own dial host — required for a
   * container-routed env, which answers on its own address rather than
   * anywhere on the Hub's host.
   */
  serverReachableUrlForPort(port: number, sessionId?: string): string;
}

export type PreviewStartResult =
  | { ok: true; started: true }
  | { ok: false; error: string; statusCode?: number };

export interface PreviewReActDeps {
  /** Null when the dev-server runtime is not wired (some tests). */
  runtime: PreviewRuntimeForReact | null;
  /** Agent/project browser tuning (viewport, timeout) for the drive session. */
  launchOpts?: BrowserSessionOptions;
  /**
   * Boot (or replace) this session's preview. Same path as the toolbar
   * `POST …/preview/start`. Optional so unit tests of observe/drive ops
   * need not wire boot; when missing, `op: "start"` tells the model to
   * ask the human.
   */
  startPreview?: (opts: { route?: string; reason?: string }) => Promise<PreviewStartResult>;
  /**
   * Session whose preview this chat session drives, when it is not its own
   * (a QA run testing another session's preview). Only the preview lookups
   * use it; the drive browser, screenshots, and activity stay on the chat
   * session so its Agent browser pane shows the run.
   */
  previewOwnerSessionId?: string;
  /** Verification evidence store; when absent `verify` / `verify_status` report unavailable. */
  verification?: PreviewVerificationDeps;
}

/**
 * Pick the runtime serving `chatSessionId`'s preview. Compose and
 * dev-server share the backing table but own disjoint row sets, so at
 * most one runtime has an active group for a session — ownership is
 * resolved eagerly, right here, and the winner is returned as-is (a
 * plain runtime, no stateful wrapper to misuse across sessions or call
 * out of order). When no runtime owns an active group, the first wired
 * runtime is returned so `runPreviewReActStep`'s own
 * `getActiveBySessionId` probe yields the standard "no preview running"
 * outcome. Nulls (unwired runtimes) are skipped; all-null collapses to
 * `null`, which the step reports as "runtime unavailable".
 */
const additionalRuntimes = new Set<PreviewRuntimeForReact>();

/** Attach an in-process sample app to its own session, without a dev-server process. */
export function registerPreviewReactRuntime(runtime: PreviewRuntimeForReact): () => void {
  additionalRuntimes.add(runtime);
  return () => {
    additionalRuntimes.delete(runtime);
  };
}

export function resolvePreviewReactRuntime(
  chatSessionId: string,
  runtimes: ReadonlyArray<PreviewRuntimeForReact | null | undefined>,
): PreviewRuntimeForReact | null {
  const live = [...runtimes, ...additionalRuntimes].filter(
    (r): r is PreviewRuntimeForReact => r != null,
  );
  if (live.length === 0) return null;
  return live.find((rt) => rt.getActiveBySessionId(chatSessionId) != null) ?? live[0];
}

/**
 * The origin the session's preview drive browser is pinned to: the ready
 * preview's server-reachable URL. Drive ops and inspection reads both use
 * this, so they never disagree about which site is the preview.
 */
export function resolvePreviewDriveOrigin(
  runtime: PreviewRuntimeForReact | null,
  ownerSessionId: string,
): { ok: true; origin: string } | { ok: false; reason: 'no_preview' | 'not_ready' | 'bad_origin' } {
  const row = runtime?.getActiveBySessionId(ownerSessionId);
  if (!runtime || !row) return { ok: false, reason: 'no_preview' };
  if (row.status !== 'ready') return { ok: false, reason: 'not_ready' };
  try {
    return {
      ok: true,
      origin: new URL(runtime.serverReachableUrlForPort(row.port, ownerSessionId)).origin,
    };
  } catch {
    return { ok: false, reason: 'bad_origin' };
  }
}

/** Stable browser-registry id for a session's preview drive browser. */
export function previewBrowserSessionId(chatSessionId: string): string {
  return `preview:${chatSessionId}`;
}

// Request-time origin pin (persistent CDP document guard)

interface PreviewDocumentGuardEntry {
  /** Identity of the live BrowserSession the guard was installed on. */
  sessionObj: unknown;
  origin: string;
  installed: boolean;
  uninstall: () => Promise<void>;
}

const previewDocumentGuards = new Map<string, PreviewDocumentGuardEntry>();

/**
 * Install (or refresh) the persistent document-request guard pinning the
 * drive browser's page to the preview origin. The guard fails any main-frame
 * document request that leaves the origin BEFORE it egresses — covering
 * click/type-driven navigations, form submits, client-side redirects, and
 * redirect hops, none of which pass through `browserNavigate`'s per-goto
 * interception. Re-installs when the underlying browser session was
 * relaunched or the preview origin changed (e.g. the human restarted the
 * preview on a new port). Returns whether request-time interception is
 * active; when false (CDP unavailable), the caller's post-op `guardEscape`
 * checks are the only enforcement.
 */
async function ensurePreviewOriginDocumentGuard(
  browserSessionId: string,
  sessionObj: unknown,
  origin: string,
): Promise<boolean> {
  const existing = previewDocumentGuards.get(browserSessionId);
  if (existing && existing.sessionObj === sessionObj && existing.origin === origin) {
    return existing.installed;
  }
  if (existing) {
    await existing.uninstall().catch(() => {});
    previewDocumentGuards.delete(browserSessionId);
  }
  const res = await installPersistentDocumentNavigationGuard(sessionObj, (url) =>
    isOnOrigin(url, origin),
  );
  previewDocumentGuards.set(browserSessionId, {
    sessionObj,
    origin,
    installed: res.installed,
    uninstall: res.uninstall,
  });
  return res.installed;
}

/** Uninstall + forget the request guard (drive browser closing). */
async function releasePreviewDocumentGuard(browserSessionId: string): Promise<void> {
  const entry = previewDocumentGuards.get(browserSessionId);
  if (!entry) return;
  previewDocumentGuards.delete(browserSessionId);
  await entry.uninstall().catch(() => {});
}

export function __resetPreviewDocumentGuardsForTests(): void {
  previewDocumentGuards.clear();
}

const VERIFICATION_UNAVAILABLE_MARKDOWN =
  '## Preview tool\nVerification evidence is not available on this server, so `verify` / `verify_status` cannot run.';

async function recordVerifyOutcome(
  verification: PreviewVerificationDeps,
  feature: string,
  result: VerificationResult,
  note: string | undefined,
  screenshot: { body: Buffer; contentType: string } | null,
  trailer: string[],
): Promise<BrowserReActStepOutcome> {
  let rec: RecordVerificationOutcome;
  try {
    rec = await verification.record({ feature, result, note, screenshot });
  } catch (e) {
    rec = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!rec.ok) {
    return outcome(
      `## Preview: verify\nEvidence not recorded: ${rec.error}`,
      1,
      'verify_failed',
      'Verification not recorded',
      { errorLine: rec.error },
    );
  }
  return outcome(
    [
      '## Preview: verify',
      '',
      verifyRecordedHeader(result, rec.evidence.featureName),
      '',
      formatVerificationGateMarkdown(rec.gate),
      ...trailer,
    ].join('\n'),
    result === 'fail' ? 1 : 0,
    `verify:${rec.evidence.featureId}:${result}`,
    `Verification ${result}: ${rec.evidence.featureName}`,
  );
}

function outcome(
  markdown: string,
  hostExit: number,
  hostDetail: string,
  summary: string,
  extra?: Partial<NonNullable<BrowserReActStepOutcome['ui']>>,
): BrowserReActStepOutcome {
  return {
    markdown,
    hostExit,
    hostDetail,
    ui: { summary, ...(extra ?? {}) },
  };
}

function fmtResult(
  r: BrowserToolResult,
  title: string,
  surface?: { host: unknown; origin: string },
): string {
  const display = shrinkBrowserToolResultForMarkdown(r);
  return [
    `## ${title}`,
    '',
    '```json',
    JSON.stringify(display, null, 2),
    '```',
    ...(surface
      ? surfaceObservationLines('preview', currentPageUrl(surface.host), surface.origin)
      : []),
  ].join('\n');
}

function currentPageUrl(host: unknown): string | null {
  try {
    return getActivePage(host).url();
  } catch {
    return null;
  }
}

function isOnOrigin(pageUrl: string | null, origin: string): boolean {
  if (!pageUrl) return false;
  try {
    return new URL(pageUrl).origin === origin;
  } catch {
    return false;
  }
}

const NO_PREVIEW_MARKDOWN = [
  '## Preview tool',
  '',
  'No preview is running for this session. Start one with',
  '`{"tool":"preview","op":"start"}` (first boot can take several minutes),',
  'then poll `{"tool":"preview","op":"state"}` / `"op":"logs"` until status is',
  '**ready** before screenshot/click/type. The human can also press **Start preview**',
  'in the chat toolbar.',
].join('\n');

/**
 * Markdown for the `launch_failed` outcome. The drive browser is the bundled
 * Playwright Chromium, so a launch failure is an environment/launch problem —
 * NOT a missing tool. The message says so explicitly to stop the model from
 * concluding "screenshots aren't available here" and reporting a false
 * limitation; `msg` already carries the resolved executable path / `[MISSING ON
 * DISK]` / `PLAYWRIGHT_BROWSERS_PATH` diagnostic from browser.ts.
 */
export function formatPreviewLaunchFailedMarkdown(msg: string): string {
  return [
    '## Preview tool error',
    '',
    'Failed to open the preview drive browser. The drive browser is the',
    '**bundled Playwright Chromium** — this is an environment/launch failure,',
    'not a missing capability. Do not report that screenshots are unavailable:',
    'the preview `screenshot` tool exists and works whenever Chromium can launch.',
    '',
    'Launch diagnostic:',
    '',
    '```',
    msg,
    '```',
  ].join('\n');
}

// Main entry

/**
 * Run one `tool: preview` action for `chatSessionId`. Mirrors the
 * {@link BrowserReActStepOutcome} contract used by the `browser` tool so the
 * chat dispatcher can treat both uniformly. Never throws for expected states
 * (no preview, not ready, bad op) — those return hostExit 1/2 with markdown
 * the model can act on.
 */
export async function runPreviewReActStep(
  chatSessionId: string,
  input: PreviewReActActionInput,
  deps: PreviewReActDeps,
): Promise<BrowserReActStepOutcome> {
  const opRaw = typeof input.op === 'string' ? input.op.trim().toLowerCase() : '';
  // Only the browser-driving ops must register as in-flight against the
  // preview registry id: that is what routes the Agent browser pane onto the
  // preview surface and blocks human viewer input mid-step. Lifecycle/observe
  // ops (start/state/logs) run without touching the counter. Pair entry/exit
  // in a finally so a thrown drive op still decrements (routing/input recover).
  if (!PREVIEW_DRIVE_OPS.has(opRaw)) {
    return runPreviewReActStepInner(chatSessionId, input, deps, { screenChanged: false });
  }
  const previewRegistryId = previewBrowserSessionId(chatSessionId);
  incrementBrowserToolOpEntered(previewRegistryId);
  try {
    const step = { screenChanged: false };
    const done = await runPreviewReActStepInner(chatSessionId, input, deps, step);
    const screen = screenObservationLines(
      getBrowserSession(previewRegistryId) ?? null,
      step.screenChanged,
    );
    return screen.length ? { ...done, markdown: [done.markdown, ...screen].join('\n') } : done;
  } finally {
    notifyBrowserToolOpEnded(previewRegistryId);
  }
}

async function runPreviewReActStepInner(
  chatSessionId: string,
  input: PreviewReActActionInput,
  deps: PreviewReActDeps,
  /** Set when this step gave the browser another screen size. */
  step: { screenChanged: boolean },
): Promise<BrowserReActStepOutcome> {
  const opRaw = typeof input.op === 'string' ? input.op.trim().toLowerCase() : '';
  if (!opRaw || !PREVIEW_REACT_OP_SET.has(opRaw)) {
    return outcome(
      `## Preview tool error\nUnsupported or missing op "${opRaw}"`,
      1,
      'bad_op',
      'Unsupported preview action',
      { errorLine: opRaw ? `Unknown op "${opRaw}"` : 'Missing preview op' },
    );
  }
  const op = opRaw as PreviewReActOp;
  const ownerSessionId = deps.previewOwnerSessionId ?? chatSessionId;

  // Gate status is host-side and must answer even with no preview running:
  // that is how a project without a preview learns it can skip the step.
  if (op === 'verify_status') {
    if (!deps.verification) {
      return outcome(
        VERIFICATION_UNAVAILABLE_MARKDOWN,
        2,
        'verify_unwired',
        'Verification unavailable',
      );
    }
    const gate = await deps.verification.status();
    if (!gate)
      return outcome(
        '## Verification status\nSession not found.',
        1,
        'no_session',
        'Session not found',
      );
    return outcome(
      formatVerificationGateMarkdown(gate),
      0,
      `verify_status:${gate.status}`,
      gate.message,
    );
  }
  if (op === 'verify') {
    const parsed = parseVerifyAction(input);
    if (!parsed.ok) {
      return outcome(
        `## Preview tool error\n${parsed.error}`,
        1,
        'bad_verify',
        'Invalid verify action',
      );
    }
    if (!deps.verification) {
      return outcome(
        VERIFICATION_UNAVAILABLE_MARKDOWN,
        2,
        'verify_unwired',
        'Verification unavailable',
      );
    }
    // Nothing on screen proves an unverifiable feature, and the usual reason
    // is that the preview cannot show it, so it records without a capture.
    if (parsed.result === 'unverifiable') {
      return recordVerifyOutcome(
        deps.verification,
        parsed.feature,
        parsed.result,
        input.note,
        null,
        [],
      );
    }
  }

  if (!deps.runtime) {
    return outcome(
      '## Preview tool\nNo preview runtime is available on this server, so preview observations cannot be served.',
      2,
      'runtime_unwired',
      'Preview runtime unavailable',
    );
  }
  const runtime = deps.runtime;

  // Start before requiring an active row — that's the whole point of `start`.
  if (op === 'start') {
    const existing = runtime.getActiveBySessionId(ownerSessionId);
    if (existing && (existing.status === 'ready' || existing.status === 'starting')) {
      runtime.touchPreview(existing.id);
      const state = {
        status: existing.status,
        url: existing.url || null,
        port: existing.port || null,
        startedAt: existing.started_at,
        lastActiveAt: existing.last_active_at,
      };
      return outcome(
        [
          '## Preview: start',
          '',
          `Preview is already **${existing.status}** — no new boot was requested.`,
          '',
          '```json',
          JSON.stringify(state, null, 2),
          '```',
          '',
          existing.status === 'starting'
            ? 'Poll `{"tool":"preview","op":"state"}` or `"op":"logs"` until status is **ready**.'
            : 'You can drive it with screenshot / navigate / click / type.',
        ].join('\n'),
        0,
        `start:already_${existing.status}`,
        `Preview already ${existing.status}`,
      );
    }

    if (!deps.startPreview) {
      return outcome(
        [
          '## Preview tool',
          '',
          'Preview start is not wired on this server. Ask the human to press **Start preview**.',
        ].join('\n'),
        2,
        'start_unwired',
        'Preview start unavailable',
      );
    }

    const route =
      typeof input.route === 'string' && input.route.trim().startsWith('/')
        ? input.route.trim()
        : undefined;
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : 'Started by agent via ReAct preview tool';

    const result = await deps.startPreview({ route, reason });
    if (!result.ok) {
      return outcome(
        `## Preview tool\nFailed to start preview: ${result.error}`,
        2,
        `start_failed:${result.statusCode ?? 'error'}`,
        'Preview start failed',
        { errorLine: result.error },
      );
    }

    return outcome(
      [
        '## Preview: start',
        '',
        'Preview boot has been requested (same path as the toolbar **Start preview**).',
        'First boot can take several minutes. Poll with:',
        '- `{"tool":"preview","op":"state"}` until `status` is `"ready"`',
        '- `{"tool":"preview","op":"logs"}` to watch install/compile output',
        '',
        'Do **not** screenshot/click until status is ready.',
      ].join('\n'),
      0,
      'start:requested',
      'Preview start requested',
    );
  }

  const row = runtime.getActiveBySessionId(ownerSessionId);
  if (!row) {
    return outcome(NO_PREVIEW_MARKDOWN, 2, 'no_preview', 'No preview running');
  }

  // Reads that work regardless of status
  if (op === 'state') {
    const state = {
      status: row.status,
      url: row.url || null,
      port: row.port || null,
      ...(row.ports?.length ? { ports: row.ports } : {}),
      startedAt: row.started_at,
      lastActiveAt: row.last_active_at,
      humanViewing: getPreviewViewing(ownerSessionId)?.route ?? null,
    };
    runtime.touchPreview(row.id);
    return outcome(
      ['## Preview: state', '', '```json', JSON.stringify(state, null, 2), '```'].join('\n'),
      0,
      `state:${row.status}`,
      `Preview is ${row.status}`,
    );
  }

  if (op === 'logs') {
    const tailRaw =
      typeof input.tail === 'number' && Number.isFinite(input.tail) ? input.tail : NaN;
    const tail = Number.isNaN(tailRaw)
      ? PREVIEW_LOGS_DEFAULT_TAIL
      : Math.min(Math.max(Math.floor(tailRaw), 1), PREVIEW_LOGS_MAX_TAIL);
    const lines = runtime.getLogTail(row.id).slice(-tail);
    runtime.touchPreview(row.id);
    const body =
      lines.length > 0
        ? clipUtf8StringToMaxBytes(lines.join('\n'), PREVIEW_LOGS_MARKDOWN_MAX_BYTES)
        : '(no log lines captured yet)';
    return outcome(
      [
        `## Preview: logs (last ${lines.length} line${lines.length === 1 ? '' : 's'}, status: ${row.status})`,
        '',
        '```text',
        body,
        '```',
      ].join('\n'),
      0,
      `logs:${lines.length}`,
      `Read ${lines.length} preview log line(s)`,
    );
  }

  // Drive ops need a ready preview
  if (row.status !== 'ready') {
    const hint =
      row.status === 'starting'
        ? 'The preview is still starting — retry shortly, or use `{"tool":"preview","op":"logs"}` to watch boot progress.'
        : 'The preview failed to boot. Use `{"tool":"preview","op":"logs"}` to inspect the failure, then retry with `{"tool":"preview","op":"start"}` (or ask the human to press **Start preview**).';
    return outcome(
      `## Preview tool\nPreview status is **${row.status}**, so browser ops are unavailable. ${hint}`,
      2,
      `not_ready:${row.status}`,
      `Preview not ready (${row.status})`,
    );
  }

  if (op === 'close') {
    await releasePreviewDocumentGuard(previewBrowserSessionId(chatSessionId));
    const closed = await closeBrowserSession(previewBrowserSessionId(chatSessionId));
    return outcome(
      fmtResult({ ok: true, op: 'close', data: { closed } }, 'Preview: close'),
      0,
      'close',
      'Preview drive browser closed',
    );
  }

  const pinned = resolvePreviewDriveOrigin(runtime, ownerSessionId);
  if (!pinned.ok) {
    const serverUrl = runtime.serverReachableUrlForPort(row.port, ownerSessionId);
    return outcome(
      `## Preview tool error\nCould not resolve a server-reachable preview origin from "${serverUrl}".`,
      1,
      'bad_origin',
      'Preview origin unresolvable',
    );
  }
  const origin = pinned.origin;
  const policy: BrowserNavigationPolicyOpts = { allowOrigins: [origin] };

  let session;
  try {
    session = await getOrCreateBrowserSessionForChat(
      previewBrowserSessionId(chatSessionId),
      deps.launchOpts ?? {},
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return outcome(
      formatPreviewLaunchFailedMarkdown(msg),
      1,
      'launch_failed',
      'Preview browser failed to start',
      { errorLine: msg },
    );
  }
  const host = session;
  if (deps.launchOpts?.screen !== undefined) {
    try {
      step.screenChanged = await setBrowserSessionScreen(session, deps.launchOpts.screen);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return outcome(
        `## Preview tool error\nThe screen size of this QA case could not be set: ${msg}`,
        1,
        'screen_failed',
        'Screen size could not be set',
        { errorLine: msg },
      );
    }
  }
  const opTimeoutMs = deps.launchOpts?.timeoutMs ?? session.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Keep the idle reaper from tearing the preview down mid-drive.
  runtime.touchPreview(row.id);

  // Request-time origin pin: persistent CDP interception fails any
  // main-frame document request that leaves the preview origin BEFORE it
  // egresses — click/type-driven navigations, form submits, client-side
  // redirects, and redirect hops included. guardEscape below stays as the
  // post-op backstop (and the only enforcement when CDP is unavailable).
  const requestGuardInstalled = await ensurePreviewOriginDocumentGuard(
    previewBrowserSessionId(chatSessionId),
    session,
    origin,
  );

  return withBrowserDialogs(host, input, async () => {
    // Apps read the device once, while loading, so the open document has to go
    // after a change. Leaving it first matters for `navigate` too: a route that
    // differs only in its hash would keep it. Other steps open it again below.
    let resumeRoute = '/';
    if (step.screenChanged && isOnOrigin(currentPageUrl(host), origin)) {
      resumeRoute = currentPageUrl(host)!.slice(origin.length) || '/';
      await getActivePage(host).goto('about:blank');
    }

    /** Navigate within the pinned session. With the persistent guard active we
     *  drive `page.goto` directly — `browserNavigate`'s per-goto interception
     *  would race the guard on the same requestIds and its `Fetch.disable`
     *  would silently kill it. Without the guard (CDP unavailable) we keep
     *  `browserNavigate` so its per-goto interception + URL policy still
     *  apply. Callers wrap the result in `guardEscape` either way. */
    const navigateOnPin = async (url: string): Promise<BrowserToolResult> => {
      if (!requestGuardInstalled) {
        return browserNavigate(host, url, opTimeoutMs, policy);
      }
      try {
        const page = getActivePage(host);
        await page.goto(url, { waitUntil: 'load', timeout: opTimeoutMs });
        return { ok: true, op: 'navigate', data: { url: page.url() } };
      } catch (e) {
        return { ok: false, op: 'navigate', error: e instanceof Error ? e.message : String(e) };
      }
    };

    /** Post-op origin pin, applied to EVERY browser-backed op. The page can
     *  leave the pinned preview origin through any of: click/type in-page
     *  transitions, explicit/auto `navigate` via server-side redirects
     *  (`browserNavigate` only re-checks the general URL policy after
     *  redirects, which public origins pass), or a client-side redirect the
     *  app schedules between the pre-op origin check and an observe op like
     *  `screenshot`/`read_page`/`extract` (TOCTOU). ANY off-origin landing —
     *  public web included, not just policy-blocked private/loopback targets —
     *  is an escape: recover back to the preview root and report failure. The
     *  replacement result intentionally carries no `data`/`imageBase64`, so
     *  content captured from a foreign page is never returned to the agent. */
    const guardEscape = async (r: BrowserToolResult): Promise<BrowserToolResult> => {
      if (!r.ok) return r;
      const landed = currentPageUrl(host);
      if (!landed || isOnOrigin(landed, origin)) return r;
      await navigateOnPin(`${origin}/`).catch(() => undefined);
      let landedOrigin: string;
      try {
        landedOrigin = new URL(landed).origin;
      } catch {
        landedOrigin = landed.slice(0, 120);
      }
      return {
        ok: false,
        op: r.op,
        error:
          `Action navigated off the preview origin (to ${landedOrigin}); the preview drive ` +
          'browser is pinned to the preview app, so the navigation was reverted to the preview root. ' +
          PREVIEW_OFF_ORIGIN_HINT,
      };
    };

    if (op === 'navigate') {
      const route = (input.route ?? '').trim();
      if (!route.startsWith('/')) {
        return outcome(
          `## Preview tool error\n\`navigate\` requires a \`route\` starting with \`/\` (a path within the preview app — full URLs are not accepted). ${PREVIEW_OFF_ORIGIN_HINT}`,
          1,
          'bad_route',
          'Invalid preview route',
        );
      }
      // With the request guard active, an off-origin redirect hop is failed at
      // request time (the goto errors); guardEscape backstops the landed URL
      // either way.
      // The agent chose a page: the human's current one is not followed again
      // until the human moves.
      ackPreviewFollow(chatSessionId, peekPreviewRouteToFollow(chatSessionId, ownerSessionId));
      const r = await guardEscape(await navigateOnPin(origin + route));
      return outcome(
        fmtResult(r, 'Preview: navigate', { host, origin }),
        r.ok ? 0 : 1,
        r.ok ? `navigate:${route.slice(0, 120)}` : (r.error ?? 'navigate_failed'),
        r.ok ? `Preview opened ${route.slice(0, 120)}` : 'Preview navigation failed',
        r.ok ? { targetSummary: route.slice(0, 220) } : { errorLine: r.error },
      );
    }

    // All remaining ops act on the current page — make sure we're on the
    // preview first (fresh browser sessions sit on about:blank). Same
    // origin-pin applies: a preview root that redirects off-origin is an error,
    // not a page the op may run against. An observe op first follows the human
    // to the page they moved to in the preview pane, so "this page" is the page
    // the agent sees.
    const follow = PREVIEW_FOLLOW_OPS.has(op)
      ? peekPreviewRouteToFollow(chatSessionId, ownerSessionId)
      : null;
    const followRoute = follow?.route ?? null;
    const onOrigin = isOnOrigin(currentPageUrl(host), origin);
    if (!onOrigin || (followRoute && !isOnRoute(currentPageUrl(host), origin, followRoute))) {
      const nav = await guardEscape(await navigateOnPin(`${origin}${followRoute ?? resumeRoute}`));
      if (!nav.ok) {
        // Not acknowledged, so the next observe op retries the follow.
        return outcome(
          `## Preview tool error\nCould not open the preview app before running \`${op}\`: ${nav.error ?? 'navigation failed'}`,
          1,
          'auto_navigate_failed',
          'Preview unreachable',
          { errorLine: nav.error },
        );
      }
    }
    // The browser is on the human's page now (or already was).
    ackPreviewFollow(chatSessionId, follow);

    switch (op) {
      case 'click': {
        const r = await guardEscape(await browserClick(host, input.target ?? '', input.button));
        return outcome(
          fmtResult(r, 'Preview: click', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'click' : (r.error ?? 'click_failed'),
          r.ok
            ? `Preview ${clickVerb(input.button).toLowerCase()} completed`
            : `Preview ${clickVerb(input.button).toLowerCase()} failed`,
          { targetSummary: input.target?.slice(0, 220), ...(r.ok ? {} : { errorLine: r.error }) },
        );
      }
      case 'type': {
        const r = await guardEscape(await browserType(host, input.target ?? '', input.text ?? ''));
        return outcome(
          fmtResult(r, 'Preview: type', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'type' : (r.error ?? 'type_failed'),
          r.ok ? 'Typed into preview field' : 'Preview type failed',
          { targetSummary: input.target?.slice(0, 160), ...(r.ok ? {} : { errorLine: r.error }) },
        );
      }
      case 'press': {
        const r = await guardEscape(await browserPress(host, input.key ?? '', input.target));
        return outcome(
          fmtResult(r, 'Preview: press', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'press' : (r.error ?? 'press_failed'),
          r.ok ? `Preview pressed ${(r.data as { key: string }).key}` : 'Preview key press failed',
          { targetSummary: input.target?.slice(0, 160), ...(r.ok ? {} : { errorLine: r.error }) },
        );
      }
      case 'select': {
        const r = await guardEscape(await browserSelect(host, input.target ?? '', input.text));
        return outcome(
          fmtResult(r, 'Preview: select', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'select' : (r.error ?? 'select_failed'),
          r.ok ? 'Preview option selected' : 'Preview select failed',
          { targetSummary: input.target?.slice(0, 160), ...(r.ok ? {} : { errorLine: r.error }) },
        );
      }
      case 'scroll': {
        const r = await guardEscape(await browserScroll(host, input.direction ?? ''));
        return outcome(
          fmtResult(r, 'Preview: scroll', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? `scroll:${input.direction ?? ''}` : (r.error ?? 'scroll_failed'),
          r.ok ? `Preview scrolled ${(input.direction ?? '').trim()}` : 'Preview scroll failed',
          r.ok ? {} : { errorLine: r.error },
        );
      }
      case 'wait': {
        const r = await guardEscape(
          await browserWaitFixed(host, input.condition ?? '', opTimeoutMs),
        );
        return outcome(
          fmtResult(r, 'Preview: wait', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'wait' : (r.error ?? 'wait_failed'),
          r.ok ? 'Preview wait finished' : 'Preview wait timed out',
          r.ok ? {} : { errorLine: r.error },
        );
      }
      case 'read_page': {
        // guardEscape AFTER the read: a client-side redirect between the pre-op
        // origin check and the read (TOCTOU) means the captured text may belong
        // to the foreign page — the escape result drops it.
        const r = await guardEscape(await browserReadPage(host));
        return outcome(
          fmtResult(r, 'Preview: read_page', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'read_page' : (r.error ?? 'read_page_failed'),
          r.ok ? 'Read preview page text' : 'Preview read_page failed',
          r.ok ? {} : { errorLine: r.error },
        );
      }
      case 'extract': {
        const r = await guardEscape(await browserExtract(host, input.instruction, input.schema));
        return outcome(
          fmtResult(r, 'Preview: extract', { host, origin }),
          r.ok ? 0 : 1,
          r.ok ? 'extract' : (r.error ?? 'extract_failed'),
          r.ok ? 'Extracted preview page data' : 'Preview extract failed',
          r.ok ? {} : { errorLine: r.error },
        );
      }
      case 'screenshot': {
        // Same TOCTOU note as read_page — an off-origin landing voids the
        // capture; guardEscape's replacement result carries no imageBase64.
        const r = await guardEscape(await browserScreenshot(host));
        const { imageBase64, ...rest } = r;
        const mime = (r.data as { mime?: string } | undefined)?.mime ?? 'image/jpeg';
        const captured = r.ok && imageBase64 ? imageBase64 : undefined;
        // Every successful capture is persisted. The WS cap below is a transport
        // limit for the live thumbnail only — it must never gate what reaches
        // disk, or a large screenshot would be silently discarded again.
        const saved = captured
          ? saveBrowserScreenshot({
              sessionId: chatSessionId,
              dataDir: resolveScreenshotDataDir(),
              imageBase64: captured,
              mime,
              label: 'preview',
            })
          : null;
        const lean = {
          ...rest,
          data: r.ok ? { ...(r.data as object | undefined), savedPath: saved?.absPath } : r.data,
          imageBase64: captured
            ? saved
              ? '<saved to file>'
              : '<capture not persisted>'
            : undefined,
        };
        const lines = [
          '## Preview: screenshot',
          '',
          '```json',
          JSON.stringify(lean, null, 2),
          '```',
          ...surfaceObservationLines('preview', currentPageUrl(host), origin),
        ];
        let screenshotWsUrl: string | undefined;
        if (captured) {
          lines.push(...screenshotObservationLines(saved, mime));
          try {
            lines.push(...pageSnapshotObservationLines(await capturePageSnapshot(host)));
          } catch {
            // Snapshot is advisory — never fail a successful capture.
          }
          const dataUrl = `data:${mime};base64,${captured}`;
          if (dataUrl.length <= BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS) {
            screenshotWsUrl = dataUrl;
          }
        }
        return outcome(
          lines.join('\n'),
          r.ok ? 0 : 1,
          r.ok ? 'screenshot' : (r.error ?? 'screenshot_failed'),
          r.ok ? 'Preview screenshot captured' : 'Preview screenshot failed',
          r.ok
            ? { screenshotWsUrl, screenshotCaptured: Boolean(imageBase64) }
            : { errorLine: r.error },
        );
      }
      case 'verify': {
        // Capture what the preview shows right now; that image is the evidence.
        const r = await guardEscape(await browserScreenshot(host));
        const mime = (r.data as { mime?: string } | undefined)?.mime ?? 'image/jpeg';
        const screenshot =
          r.ok && r.imageBase64
            ? { body: Buffer.from(r.imageBase64, 'base64'), contentType: mime }
            : null;
        if (!screenshot) {
          return outcome(
            `## Preview: verify\nCould not capture the preview, so nothing was recorded: ${r.error ?? 'screenshot failed'}`,
            1,
            r.error ?? 'verify_screenshot_failed',
            'Verification screenshot failed',
            { errorLine: r.error },
          );
        }
        const parsed = parseVerifyAction(input);
        if (!parsed.ok) {
          return outcome(
            `## Preview tool error\n${parsed.error}`,
            1,
            'bad_verify',
            'Invalid verify action',
          );
        }
        return recordVerifyOutcome(
          deps.verification!,
          parsed.feature,
          parsed.result,
          input.note,
          screenshot,
          surfaceObservationLines('preview', currentPageUrl(host), origin),
        );
      }
      default: {
        const _exhaustive: never = op;
        return outcome(
          `## Preview tool error\nUnhandled op "${String(_exhaustive)}"`,
          1,
          'unhandled_op',
          'Unhandled preview action',
        );
      }
    }
  });
}
