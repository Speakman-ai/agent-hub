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
  LocalPreviewDriveFn,
  LocalPreviewDriveResult,
  LocalPreviewManager,
  LocalPreviewSnapshot,
} from './local-preview.js';
import type { PreviewReActActionInput } from '../preview/preview-react.js';
import {
  localPreviewOriginForPort,
  localPreviewPort,
} from '../../shared/utils/desktopRunnerProtocol.js';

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
}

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

  if (op === 'verify' || op === 'verify_status') {
    return outcome(
      [
        '## Preview tool',
        '',
        "This session runs on the user's computer, where verification evidence is not recorded.",
        'Describe what you checked in your reply instead.',
      ].join('\n'),
      2,
      'verify_unavailable_desktop',
      'Verification unavailable on the desktop',
    );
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

/**
 * Chat's entry point: the local preview step when `sessionId` is a cloud
 * session this desktop app runs turns for, else null (use the normal tool).
 */
export function desktopRunPreviewStep(
  sessionId: string,
  input: PreviewReActActionInput,
  ctx: {
    isCloudRunSession: (sessionId: string) => boolean;
    context: { manager: LocalPreviewManager; drive: LocalPreviewDriveFn } | null;
  },
): Promise<BrowserReActStepOutcome> | null {
  if (!ctx.isCloudRunSession(sessionId) || !ctx.context) return null;
  const { manager, drive } = ctx.context;
  return runLocalPreviewReActStep(sessionId, input, {
    manager,
    drive,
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
