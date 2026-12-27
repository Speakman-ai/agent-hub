/**
 * The agent's `preview` tool in a desktop-run session.
 *
 * A desktop-run turn runs in the desktop app's local server, so its ReAct
 * actions are executed there, not on the Hub. The Hub's preview runtime and
 * its Chromium cannot see the user's localhost, so for these sessions chat
 * routes `tool: preview` here instead of `preview-react.ts`:
 *
 * - `start` runs the project's `prEnv.devServer` in the linked folder.
 * - `state` / `logs` read the detected ports and the dev server's output.
 * - Drive ops (screenshot, navigate by route, click, type, select, scroll,
 *   wait, read_page, extract, close) run in a hidden Electron window
 *   pinned to `http://localhost:<port>`. Electron refuses navigation off that
 *   origin; this module re-checks the landed URL and drops captured content
 *   from a foreign page, with the same message as the cloud tool.
 *
 * - `verify` / `verify_status` read the feature map and the diff in the
 *   linked folder, and record or read the evidence on the Hub over the
 *   runner connection (the Hub keeps it; this machine has the code).
 *
 * Observations keep the cloud tool's format and `Surface: preview (...)`
 * trailer, so prompts and clients need no changes.
 */
import type { BrowserReActStepOutcome, BrowserToolResult } from '../browser-tools.js';
import {
  BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS,
  shrinkBrowserToolResultForMarkdown,
  surfaceObservationLines,
} from '../browser-tools.js';
import { PREVIEW_OFF_ORIGIN_HINT } from '../browser-navigation-url.js';
import { clipUtf8StringToMaxBytes } from '../utf8-clip.js';
import {
  resolveScreenshotDataDir,
  saveBrowserScreenshot,
  screenshotObservationLines,
} from '../browser-screenshot-store.js';
import type {
  LocalPreviewContext,
  LocalPreviewDriveFn,
  LocalPreviewDriveResult,
  LocalPreviewManager,
  LocalPreviewSnapshot,
} from './local-preview.js';
import type { PreviewReActActionInput } from '../preview/preview-react.js';
import {
  localPreviewOriginForPort,
  localPreviewPort,
  VERIFY_FEATURES_MAX,
  VERIFY_SCREENSHOT_MAX_BASE64,
  type RunnerVerifyRecordFrame,
  type VerifyEvidenceEntry,
  type VerifyFeatureRef,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { HostWorktreeIo } from '../session-env/worktree-io.js';
import {
  evaluateVerificationGate,
  formatVerificationGateMarkdown,
  parseVerifyAction,
  resolveVerificationTarget,
  skippedGate,
  touchedFeaturesInWorktree,
  type TouchedFeature,
  type VerificationGate,
  type VerificationEvidence,
  type VerificationResult,
  type VerificationWorktreeIo,
  verifyRecordedHeader,
} from '../verification-evidence.js';
import type { LocalVerifyClient } from './local-host.js';

export const LOCAL_PREVIEW_LOGS_DEFAULT_TAIL = 200;
const LOGS_MARKDOWN_MAX_BYTES = 48_000;
/** Any loopback origin passes Electron's check; close ignores it. */
const CLOSE_ORIGIN = 'http://localhost';

/** Ops Electron runs in the pinned preview window. */
export const LOCAL_PREVIEW_DRIVE_OPS: ReadonlySet<string> = new Set([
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
]);

export interface LocalPreviewReActDeps {
  manager: Pick<LocalPreviewManager, 'refresh' | 'snapshot' | 'start'>;
  drive: LocalPreviewDriveFn;
  /** Persist a screenshot; returns the observation lines describing where it went. */
  saveScreenshot?: (imageBase64: string, mime: string) => string[];
  /** Verify evidence on the Hub. Absent: `verify` / `verify_status` report unavailable. */
  verification?: LocalVerifyClient;
  /** Git and file access for the linked folder (test seam). */
  worktreeIo?: (folder: string) => VerificationWorktreeIo;
}

/** What the Hub needs to return the gate's rows: each touched feature and its fingerprint. */
export function featureRefs(touched: TouchedFeature[]): VerifyFeatureRef[] {
  return touched.map((t) => ({ featureId: t.feature.id, fingerprint: t.fingerprint }));
}

/**
 * The evidence the gate reads for every touched feature. One request carries
 * at most `VERIFY_FEATURES_MAX` features, so a larger scope is asked for in
 * batches and merged. Each feature's rows come from one batch, newest first,
 * which is the order the gate reads them in.
 */
export async function gateEvidence(
  verification: LocalVerifyClient,
  sessionId: string,
  touched: TouchedFeature[],
): Promise<{ ok: true; evidence: VerificationEvidence[] } | { ok: false; error: string }> {
  const refs = featureRefs(touched);
  const rows: VerificationEvidence[] = [];
  for (let i = 0; i < refs.length; i += VERIFY_FEATURES_MAX) {
    const reply = await verification.evidence(sessionId, refs.slice(i, i + VERIFY_FEATURES_MAX));
    if (!reply.ok) return reply;
    rows.push(...evidenceFromHub(sessionId, reply.evidence));
  }
  return { ok: true, evidence: rows };
}

/** The Hub's evidence rows in the gate's shape. */
export function evidenceFromHub(
  sessionId: string,
  rows: VerifyEvidenceEntry[],
): VerificationEvidence[] {
  return rows.map((e) => ({
    ...e,
    sessionId,
    artifactUrl: e.artifactId
      ? `/api/sessions/${sessionId}/artifacts/${e.artifactId}/content`
      : null,
  }));
}

const VERIFY_UNAVAILABLE_MARKDOWN = [
  '## Preview tool',
  '',
  "This session runs on the user's computer, and its Hub connection cannot record verification evidence.",
  'Describe what you checked in your reply instead.',
].join('\n');

function outcome(
  markdown: string,
  hostExit: number,
  hostDetail: string,
  summary: string,
  extra?: Partial<NonNullable<BrowserReActStepOutcome['ui']>>,
): BrowserReActStepOutcome {
  return { markdown, hostExit, hostDetail, ui: { summary, ...(extra ?? {}) } };
}

/** The port the preview tool drives: the configured one when it listens, else the lowest. */
/**
 * The port the preview is on, or null when it is not ready. This is the one
 * readiness rule every op uses: with a configured dev-server port, only that
 * port counts (an API on another port is not the preview); without one, the
 * lowest detected port.
 */
export function primaryLocalPort(
  snap: Pick<LocalPreviewSnapshot, 'ports' | 'configuredPort'>,
): number | null {
  return localPreviewPort(snap.ports, snap.configuredPort);
}

export function localPreviewOrigin(port: number): string {
  return localPreviewOriginForPort(port);
}

function sameOrigin(url: string | null | undefined, origin: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Status as the cloud tool reports it: ready once a port listens. */
function statusOf(snap: LocalPreviewSnapshot | null): string {
  if (!snap) return 'none';
  if (primaryLocalPort(snap) !== null) return 'ready';
  if (snap.server === 'starting' || snap.server === 'failed') return snap.server;
  return 'none';
}

const NO_LOCAL_PREVIEW_MARKDOWN = [
  '## Preview tool',
  '',
  "No app is listening yet from this session's folder on the user's computer. Start the",
  'project dev server with `{"tool":"preview","op":"start"}` (when the project configures one),',
  'or run your dev server in the folder, then poll `{"tool":"preview","op":"state"}` until it',
  'reports a port. Every port a process in the folder listens on is detected automatically.',
].join('\n');

function fmtResult(
  r: BrowserToolResult,
  title: string,
  url: string | null,
  origin: string,
): string {
  const display = shrinkBrowserToolResultForMarkdown(r);
  return [
    `## ${title}`,
    '',
    '```json',
    JSON.stringify(display, null, 2),
    '```',
    ...surfaceObservationLines('preview', url, origin),
  ].join('\n');
}

function asToolResult(r: LocalPreviewDriveResult): BrowserToolResult {
  const { url: _url, ...rest } = r;
  return rest as BrowserToolResult;
}

/**
 * Run one `tool: preview` action for a desktop-run session. Never throws for
 * expected states; those come back as hostExit 1/2 with guidance.
 */
export async function runLocalPreviewReActStep(
  sessionId: string,
  input: PreviewReActActionInput,
  deps: LocalPreviewReActDeps,
): Promise<BrowserReActStepOutcome> {
  const op = typeof input.op === 'string' ? input.op.trim().toLowerCase() : '';

  if (op === 'verify_status') {
    const v = deps.verification;
    const folder = v?.folderOf(sessionId) ?? null;
    if (!v || !folder) {
      return outcome(
        VERIFY_UNAVAILABLE_MARKDOWN,
        2,
        'verify_unavailable_desktop',
        'Verification unavailable on the desktop',
      );
    }
    const io = (deps.worktreeIo ?? ((f: string) => new HostWorktreeIo(f)))(folder);
    const scope = await touchedFeaturesInWorktree(io);
    let gate: VerificationGate;
    if (!scope.ok) {
      gate = skippedGate(scope.reason, [], scope.headSha, scope.detail);
    } else {
      const reply = await gateEvidence(v, sessionId, scope.touched);
      if (!reply.ok) {
        return outcome(
          `## Verification status\nCould not read the recorded evidence: ${reply.error}`,
          1,
          'verify_status_failed',
          'Verification status unavailable',
          { errorLine: reply.error },
        );
      }
      gate = evaluateVerificationGate({
        touched: scope.touched,
        evidence: reply.evidence,
        headSha: scope.headSha,
      });
    }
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
    const v = deps.verification;
    const folder = v?.folderOf(sessionId) ?? null;
    if (!v || !folder) {
      return outcome(
        VERIFY_UNAVAILABLE_MARKDOWN,
        2,
        'verify_unavailable_desktop',
        'Verification unavailable on the desktop',
      );
    }
    return runLocalVerify(sessionId, input, parsed.result, v, folder, deps);
  }

  if (op === 'start') {
    const snap = await deps.manager.refresh(sessionId);
    const port = snap ? primaryLocalPort(snap) : null;
    if (snap && port !== null) {
      return outcome(
        [
          '## Preview: start',
          '',
          `An app is already listening on ${localPreviewOrigin(port)}; no new dev server was started.`,
          '',
          '```json',
          JSON.stringify(
            { status: 'ready', url: localPreviewOrigin(port), ports: snap.ports },
            null,
            2,
          ),
          '```',
        ].join('\n'),
        0,
        'start:already_ready',
        'Preview already ready',
      );
    }
    const r = deps.manager.start(sessionId);
    if (!r.ok) {
      return outcome(
        `## Preview tool\nFailed to start the preview on this computer: ${r.error}`,
        2,
        'start_failed:local',
        'Preview start failed',
        { errorLine: r.error },
      );
    }
    return outcome(
      [
        '## Preview: start',
        '',
        "The project's dev server is starting in the linked folder on this computer.",
        'Poll `{"tool":"preview","op":"state"}` until `status` is `"ready"`, and',
        '`{"tool":"preview","op":"logs"}` to watch its output.',
      ].join('\n'),
      0,
      'start:requested',
      'Preview start requested',
    );
  }

  if (op === 'state') {
    const snap = await deps.manager.refresh(sessionId);
    const port = snap ? primaryLocalPort(snap) : null;
    const state = {
      status: statusOf(snap),
      url: port !== null ? localPreviewOrigin(port) : null,
      port,
      ports: snap?.ports ?? [],
      devServer: snap?.server ?? 'idle',
      message: snap?.message ?? null,
      runsOn: 'local',
    };
    return outcome(
      ['## Preview: state', '', '```json', JSON.stringify(state, null, 2), '```'].join('\n'),
      0,
      `state:${state.status}`,
      `Preview is ${state.status}`,
    );
  }

  if (op === 'logs') {
    const snap = deps.manager.snapshot(sessionId);
    const tailRaw =
      typeof input.tail === 'number' && Number.isFinite(input.tail) ? input.tail : NaN;
    const tail = Number.isNaN(tailRaw)
      ? LOCAL_PREVIEW_LOGS_DEFAULT_TAIL
      : Math.min(Math.max(Math.floor(tailRaw), 1), LOCAL_PREVIEW_LOGS_DEFAULT_TAIL);
    const lines = (snap?.logTail ?? []).slice(-tail);
    const body =
      lines.length > 0
        ? clipUtf8StringToMaxBytes(lines.join('\n'), LOGS_MARKDOWN_MAX_BYTES)
        : '(no dev server output captured; output of servers started outside the preview is not captured)';
    return outcome(
      [
        `## Preview: logs (last ${lines.length} line${lines.length === 1 ? '' : 's'}, status: ${statusOf(snap)})`,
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

  if (!LOCAL_PREVIEW_DRIVE_OPS.has(op)) {
    return outcome(
      `## Preview tool error\nUnsupported or missing op "${op}"`,
      1,
      'bad_op',
      'Unsupported preview action',
      { errorLine: op ? `Unknown op "${op}"` : 'Missing preview op' },
    );
  }

  // Close needs no running app: the window may outlive the server it showed.
  if (op === 'close') {
    const r = await deps.drive({ sessionId, origin: CLOSE_ORIGIN, op: 'close', args: {} });
    return outcome(
      fmtResult(asToolResult(r), 'Preview: close', null, CLOSE_ORIGIN),
      r.ok ? 0 : 1,
      r.ok ? 'close' : (r.error ?? 'close_failed'),
      r.ok ? 'Preview drive browser closed' : 'Preview close failed',
      r.ok ? {} : { errorLine: r.error },
    );
  }

  const snap = await deps.manager.refresh(sessionId);
  const port = snap ? primaryLocalPort(snap) : null;
  if (port === null) {
    const waiting =
      snap && snap.configuredPort !== null && snap.ports.length > 0
        ? `\n\nPorts ${snap.ports.join(', ')} are listening, but the project's dev server is configured for port ${snap.configuredPort}, which is not.`
        : '';
    return outcome(NO_LOCAL_PREVIEW_MARKDOWN + waiting, 2, 'no_preview', 'No preview running');
  }
  const origin = localPreviewOrigin(port);

  if (op === 'navigate') {
    const route = (input.route ?? '').trim();
    if (!route.startsWith('/')) {
      return outcome(
        `## Preview tool error\n\`navigate\` requires a \`route\` starting with \`/\` (a path within the preview app; full URLs are not accepted). ${PREVIEW_OFF_ORIGIN_HINT}`,
        1,
        'bad_route',
        'Invalid preview route',
      );
    }
  }

  const args: Record<string, unknown> = {};
  if (input.route !== undefined) args.route = input.route;
  if (input.target !== undefined) args.target = input.target;
  if (input.button !== undefined) args.button = input.button;
  if (input.key !== undefined) args.key = input.key;
  if (input.text !== undefined) args.text = input.text;
  if (input.direction !== undefined) args.direction = input.direction;
  if (input.condition !== undefined) args.condition = input.condition;
  if (input.instruction !== undefined) args.instruction = input.instruction;

  let r = await deps.drive({ sessionId, origin, op, args });
  // Electron pins the window to the origin; this is the backstop. Content
  // captured from a foreign page never reaches the agent.
  if (r.ok && r.url && !sameOrigin(r.url, origin)) {
    let landed: string;
    try {
      landed = new URL(r.url).origin;
    } catch {
      landed = r.url.slice(0, 120);
    }
    r = {
      ok: false,
      op,
      url: r.url,
      error:
        `Action navigated off the preview origin (to ${landed}); the preview drive ` +
        'browser is pinned to the preview app, so the navigation was reverted to the preview root. ' +
        PREVIEW_OFF_ORIGIN_HINT,
    };
    void deps.drive({ sessionId, origin, op: 'navigate', args: { route: '/' } });
  }
  const url = r.url ?? null;
  const label = op === 'read_page' ? 'read_page' : op;

  if (op === 'screenshot') {
    const { imageBase64, ...rest } = asToolResult(r);
    const mime = (r.data as { mime?: string } | undefined)?.mime ?? 'image/jpeg';
    const captured = r.ok && imageBase64 ? imageBase64 : undefined;
    const lines = [
      '## Preview: screenshot',
      '',
      '```json',
      JSON.stringify({ ...rest, imageBase64: captured ? '<saved to file>' : undefined }, null, 2),
      '```',
      ...surfaceObservationLines('preview', url, origin),
    ];
    if (captured && deps.saveScreenshot) lines.push(...deps.saveScreenshot(captured, mime));
    const dataUrl = captured ? `data:${mime};base64,${captured}` : undefined;
    const screenshotWsUrl =
      dataUrl && dataUrl.length <= BROWSER_ACTIVITY_SCREENSHOT_WS_MAX_CHARS ? dataUrl : undefined;
    return outcome(
      lines.join('\n'),
      r.ok ? 0 : 1,
      r.ok ? 'screenshot' : (r.error ?? 'screenshot_failed'),
      r.ok ? 'Preview screenshot captured' : 'Preview screenshot failed',
      r.ok ? { screenshotWsUrl, screenshotCaptured: Boolean(captured) } : { errorLine: r.error },
    );
  }

  return outcome(
    fmtResult(asToolResult(r), `Preview: ${label}`, url, origin),
    r.ok ? 0 : 1,
    r.ok
      ? op === 'navigate'
        ? `navigate:${(input.route ?? '').slice(0, 120)}`
        : op
      : (r.error ?? `${op}_failed`),
    r.ok ? `Preview ${op.replace('_', ' ')} done` : `Preview ${op.replace('_', ' ')} failed`,
    r.ok
      ? input.target
        ? { targetSummary: input.target.slice(0, 220) }
        : {}
      : { errorLine: r.error },
  );
}

function offOriginError(url: string, origin: string): string | null {
  if (sameOrigin(url, origin)) return null;
  let landed: string;
  try {
    landed = new URL(url).origin;
  } catch {
    landed = url.slice(0, 120);
  }
  return (
    `Action navigated off the preview origin (to ${landed}); the preview drive ` +
    'browser is pinned to the preview app, so the navigation was reverted to the preview root. ' +
    PREVIEW_OFF_ORIGIN_HINT
  );
}

/**
 * `verify` for a desktop-run session: resolve and fingerprint the feature in
 * the linked folder, screenshot the preview window, and record both on the
 * Hub, which answers with the session's evidence. The gate and observation
 * match the cloud tool's.
 */
async function runLocalVerify(
  sessionId: string,
  input: PreviewReActActionInput,
  result: VerificationResult,
  verification: LocalVerifyClient,
  folder: string,
  deps: LocalPreviewReActDeps,
): Promise<BrowserReActStepOutcome> {
  const io = (deps.worktreeIo ?? ((f: string) => new HostWorktreeIo(f)))(folder);
  const target = await resolveVerificationTarget(io, input.feature!.trim());
  if (!target.ok) {
    return outcome(
      `## Preview: verify\nEvidence not recorded: ${target.error}`,
      1,
      'verify_failed',
      'Verification not recorded',
      { errorLine: target.error },
    );
  }
  // An unverifiable feature records without a capture: the usual reason is
  // that the preview cannot show it, or is not running at all.
  let screenshot: RunnerVerifyRecordFrame['screenshot'] = null;
  let trailer: string[] = [];
  if (result !== 'unverifiable') {
    const snap = await deps.manager.refresh(sessionId);
    const port = snap ? primaryLocalPort(snap) : null;
    if (port === null)
      return outcome(NO_LOCAL_PREVIEW_MARKDOWN, 2, 'no_preview', 'No preview running');
    const origin = localPreviewOrigin(port);

    // Capture what the preview shows right now; that image is the evidence.
    const r = await deps.drive({ sessionId, origin, op: 'screenshot', args: {} });
    const escaped = r.ok && r.url ? offOriginError(r.url, origin) : null;
    if (escaped) void deps.drive({ sessionId, origin, op: 'navigate', args: { route: '/' } });
    let error = escaped ?? (r.ok && r.imageBase64 ? null : (r.error ?? 'screenshot failed'));
    if (!error && r.imageBase64!.length > VERIFY_SCREENSHOT_MAX_BASE64) {
      error = 'the screenshot is too large to send to the Hub';
    }
    if (error) {
      return outcome(
        `## Preview: verify\nCould not capture the preview, so nothing was recorded: ${error}`,
        1,
        r.error ?? 'verify_screenshot_failed',
        'Verification screenshot failed',
        { errorLine: error },
      );
    }
    const mime =
      (r.data as { mime?: string } | undefined)?.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    screenshot = { mime, data: r.imageBase64! };
    trailer = surfaceObservationLines('preview', r.url ?? null, origin);
  }
  const reply = await verification.record(sessionId, {
    // The gate's evidence is read back below, in batches, for the whole scope.
    features: [{ featureId: target.feature.id, fingerprint: target.fingerprint }],
    featureId: target.feature.id,
    featureName: target.feature.name,
    proof: target.feature.proof,
    result,
    headSha: target.headSha,
    fingerprint: target.fingerprint,
    note: input.note?.trim().slice(0, 2000) || null,
    screenshot,
  });
  if (!reply.ok) {
    return outcome(
      `## Preview: verify\nEvidence not recorded: ${reply.error}`,
      1,
      'verify_failed',
      'Verification not recorded',
      { errorLine: reply.error },
    );
  }
  const name = target.feature.name;
  const scope = await touchedFeaturesInWorktree(io);
  let gate: VerificationGate;
  if (!scope.ok) {
    gate = skippedGate(scope.reason, [], scope.headSha, scope.detail);
  } else {
    const read = await gateEvidence(verification, sessionId, scope.touched);
    if (!read.ok) {
      return outcome(
        `## Preview: verify\nRecorded **${result}** for ${name}, but could not read the verification status back: ${read.error}`,
        1,
        `verify:${target.feature.id}:${result}`,
        `Verification ${result}: ${name}`,
        { errorLine: read.error },
      );
    }
    gate = evaluateVerificationGate({
      touched: scope.touched,
      evidence: read.evidence,
      headSha: scope.headSha,
    });
  }
  return outcome(
    [
      '## Preview: verify',
      '',
      verifyRecordedHeader(result, name),
      '',
      formatVerificationGateMarkdown(gate),
      ...trailer,
    ].join('\n'),
    result === 'fail' ? 1 : 0,
    `verify:${target.feature.id}:${result}`,
    `Verification ${result}: ${name}`,
  );
}

/**
 * Chat's entry point: the local preview step when `sessionId` is a cloud
 * session this desktop app runs turns for, else null (use the normal tool).
 */
export function desktopRunPreviewStep(
  sessionId: string,
  input: PreviewReActActionInput,
  ctx: {
    isCloudRunSession: (sessionId: string) => boolean;
    context: LocalPreviewContext | null;
  },
): Promise<BrowserReActStepOutcome> | null {
  if (!ctx.isCloudRunSession(sessionId) || !ctx.context) return null;
  const { manager, drive, verification } = ctx.context;
  return runLocalPreviewReActStep(sessionId, input, {
    manager,
    drive,
    ...(verification ? { verification } : {}),
    saveScreenshot: (imageBase64, mime) =>
      screenshotObservationLines(
        saveBrowserScreenshot({
          sessionId,
          dataDir: resolveScreenshotDataDir(),
          imageBase64,
          mime,
          label: 'preview',
        }),
        mime,
      ),
  });
}
