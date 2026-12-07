/**
 * The agent's `chrome` ReAct tool: read the tabs of the session owner's own
 * Chrome, through the Agent Hub extension (chrome-extension/ in the repo).
 *
 * The tool reuses the devtools op surface. Op names and arguments are
 * shared/utils/devtoolsTool.ts; site policy, masking, ask-approvals, refusals
 * and observation text are `runDevtoolsReActStep`'s, with a surface naming
 * this tool. Only the transport differs: each op goes to the extension over
 * its WebSocket (registry.ts), which answers from the tabs of this session's
 * tab group and nothing else.
 *
 * Who may reach which browser: the caller passes a transport bound to the
 * session's owner. On the Hub that is `chromeExtensionRegistry.drive` with
 * the owner from the session row; a desktop-run session's machine relays the
 * op to its Hub, which checks the owner again (hub-relay.ts). No request
 * field names a user.
 */
import { logBrowserToolAudit, redactUrlForBrowserAudit } from '../browser-tool-audit.js';
import {
  originOf,
  refusalMarkdown,
  runDevtoolsReActStep,
  siteRefusal,
  type DevtoolsStepOutcome,
  type DevtoolsSurface,
} from '../devtools/devtools-react.js';
import { NO_SITE_POLICY, type DevtoolsSitePolicy } from '../devtools/devtools-site-policy.js';
import {
  DEVTOOLS_DESKTOP_ONLY_OP_SET,
  DEVTOOLS_READ_OPS,
  isDevtoolsPerfOp,
  parseDevtoolsAction,
  type DevtoolsAction,
  type DevtoolsRequest,
  type DevtoolsResult,
  type DevtoolsTabInfo,
} from '../../shared/utils/devtoolsTool.js';
import { isDevtoolsControlOp } from '../../shared/utils/devtoolsControl.js';
import { isDevtoolsDebuggerOp } from '../../shared/utils/devtoolsDebugger.js';
import { isDevtoolsFlowOp } from '../../shared/utils/devtoolsFlows.js';
import { CHROME_NOT_CONNECTED_ERROR } from '../../shared/utils/chromeExtensionProtocol.js';

const READ_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_READ_OPS);

/** Ops the extension does not offer; they work in the desktop Code mode debug browser. */
const ADVANCED_CONTROL_OPS: ReadonlySet<string> = new Set([
  'intercept',
  'intercept_list',
  'intercept_remove',
]);

export type ChromeOpClass = 'read' | 'open' | 'drive' | 'desktop_only' | 'unknown';

export function chromeOpClass(op: string): ChromeOpClass {
  if (READ_OP_SET.has(op)) return 'read';
  if (op === 'new_tab') return 'open';
  if (
    DEVTOOLS_DESKTOP_ONLY_OP_SET.has(op) ||
    isDevtoolsPerfOp(op) ||
    isDevtoolsDebuggerOp(op) ||
    isDevtoolsFlowOp(op) ||
    ADVANCED_CONTROL_OPS.has(op)
  ) {
    return 'desktop_only';
  }
  if (isDevtoolsControlOp(op)) return 'drive';
  return 'unknown';
}

export type ChromeAction = DevtoolsAction | { op: string };

/** Validate a `chrome` action from the agent's ReAct block. */
export function parseChromeAction(
  raw: Record<string, unknown>,
): { ok: true; action: ChromeAction } | { ok: false; detail: string } {
  const op = typeof raw.op === 'string' ? raw.op.trim().toLowerCase() : '';
  const cls = chromeOpClass(op);
  if (cls === 'unknown') {
    return {
      ok: false,
      detail: `chrome action requires op, one of: new_tab, ${DEVTOOLS_READ_OPS.join(', ')}`,
    };
  }
  if (cls !== 'read' && cls !== 'open') return { ok: true, action: { op } };
  const parsed = parseDevtoolsAction({ ...raw, op });
  if (!parsed.ok) return { ok: false, detail: parsed.detail.replace(/^devtools\b/, 'chrome') };
  if (cls === 'open' && !(parsed.action as { url?: string }).url) {
    return { ok: false, detail: 'chrome new_tab requires url (a web address, http or https)' };
  }
  return { ok: true, action: parsed.action };
}

export const CHROME_SURFACE: DevtoolsSurface = {
  tool: 'chrome',
  title: 'Chrome',
  place: "the human's Chrome",
  trailer: (tab: DevtoolsTabInfo | null) =>
    tab
      ? [
          '',
          `Surface: chrome (the human's own Chrome, signed in as them; only this session's tab group is visible) · tab ${tab.id} · URL: ${redactUrlForBrowserAudit(tab.url) ?? (tab.url || 'blank')}`,
        ]
      : [],
};

export function chromeNotConnectedMarkdown(op: string): string {
  return [`## Chrome: ${op} unavailable`, '', CHROME_NOT_CONNECTED_ERROR].join('\n');
}

export function chromeDesktopOnlyMarkdown(op: string): string {
  return [
    `## Chrome: ${op} is not available in your Chrome`,
    '',
    `\`${op}\` (request interception, the JavaScript debugger, performance and memory, recorded flows) works only in the debug browser of the Agent Hub desktop app's Code mode window, through the \`devtools\` tool. The chrome tool can read ${DEVTOOLS_READ_OPS.join(', ')}. Nothing was done.`,
  ].join('\n');
}

export function chromeDriveUnavailableMarkdown(op: string): string {
  return [
    `## Chrome: ${op} is not available`,
    '',
    `The chrome tool opens pages in this session's tab group (new_tab with a url) and reads its tabs (${DEVTOOLS_READ_OPS.join(', ')}); it cannot drive them. Nothing was done.`,
  ].join('\n');
}

export type ChromeDriveFn = (
  sessionId: string,
  action: DevtoolsRequest['action'],
  opts?: { expectOrigin?: string | null; expectRequestUrl?: string; timeoutMs?: number },
) => Promise<DevtoolsResult>;

/** The owner's browser, bound to the session's owner by the caller. */
export interface ChromeTransport {
  /** Whether the owner has a connected extension; null when only an op can tell (a relay). */
  connected(): boolean | null;
  drive: ChromeDriveFn;
}

/** Whether a drive result means the owner's browser is not connected. */
export function isNotConnected(r: DevtoolsResult): boolean {
  return !r.ok && r.code === 'no_window' && r.error === CHROME_NOT_CONNECTED_ERROR;
}

/**
 * Resolve the transport's connection state. A relay can only tell by asking,
 * so it sends a `probe`, which the Hub answers with the not-connected result
 * when the owner has no browser there.
 */
export async function chromeConnected(t: ChromeTransport, sessionId: string): Promise<boolean> {
  const known = t.connected();
  if (known !== null) return known;
  return !isNotConnected(await t.drive(sessionId, { op: 'probe' }, { timeoutMs: 10_000 }));
}

/**
 * Whether this session may use the owner's Chrome at all, asked before every
 * op. The per-session approval (Allow once / Allow for this session / Deny)
 * plugs in here; without a gate every op proceeds to the site policy.
 */
export type ChromeSessionGate = (
  sessionId: string,
  op: string,
) => Promise<{ allow: true } | { allow: false; markdown: string; hostDetail: string }>;

export interface ChromeStepDeps {
  transport: ChromeTransport;
  sitePolicy?: DevtoolsSitePolicy;
  sessionGate?: ChromeSessionGate;
  saveScreenshot?: (imageBase64: string, mime: string) => string[];
  audit?: typeof logBrowserToolAudit;
}

export async function runChromeReActStep(
  sessionId: string,
  action: ChromeAction,
  deps: ChromeStepDeps,
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const op = action.op;
  const plain = (markdown: string, hostExit: number, hostDetail: string): DevtoolsStepOutcome => {
    audit({
      chatSessionId: sessionId,
      op: `chrome:${op}`,
      ok: false,
      hostExit,
      detail: hostDetail,
    });
    return { markdown, hostExit, hostDetail };
  };
  const cls = chromeOpClass(op);
  // Every op answers "not connected" first, whatever it is.
  if (!(await chromeConnected(deps.transport, sessionId))) {
    return plain(chromeNotConnectedMarkdown(op), 2, 'chrome_not_connected');
  }
  if (cls === 'desktop_only') return plain(chromeDesktopOnlyMarkdown(op), 1, 'desktop_only');
  if (cls !== 'read' && cls !== 'open') {
    return plain(chromeDriveUnavailableMarkdown(op), 1, 'not_supported');
  }
  if (deps.sessionGate) {
    const gate = await deps.sessionGate(sessionId, op);
    if (!gate.allow) {
      return { ...plain(gate.markdown, 1, gate.hostDetail), haltRemaining: gate.hostDetail };
    }
  }
  if (cls === 'open') {
    return runChromeOpenStep(sessionId, action as { op: 'new_tab'; url: string }, deps, plain);
  }
  return runDevtoolsReActStep(sessionId, action as DevtoolsAction, {
    context: { drive: deps.transport.drive },
    ...(deps.sitePolicy ? { sitePolicy: deps.sitePolicy } : {}),
    ...(deps.saveScreenshot ? { saveScreenshot: deps.saveScreenshot } : {}),
    surface: CHROME_SURFACE,
    audit,
  });
}

/**
 * `new_tab`: open a page in a new background tab in this session's group.
 * The destination is judged like any page the agent reads: a site the
 * profile blocks is refused, and when the policy cannot be read only
 * loopback opens. What the page then shows is read through the read ops,
 * which judge it again wherever it ended up.
 */
async function runChromeOpenStep(
  sessionId: string,
  action: { op: 'new_tab'; url: string },
  deps: ChromeStepDeps,
  plain: (markdown: string, hostExit: number, hostDetail: string) => DevtoolsStepOutcome,
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const policy = deps.sitePolicy ? await deps.sitePolicy.snapshot() : NO_SITE_POLICY;
  const refusal = siteRefusal(action.url, policy);
  if (refusal) {
    return {
      ...plain(
        refusalMarkdown('new_tab', `Opening ${hostOf(action.url)}`, refusal, CHROME_SURFACE),
        1,
        refusal.reason === 'blocked' ? 'blocked_domain' : refusal.reason,
      ),
      haltRemaining: `chrome new_tab to ${refusal.site} (${refusal.reason})`,
    };
  }
  const r = await deps.transport.drive(sessionId, action as DevtoolsRequest['action']);
  if (!r.ok) {
    const notConnected = isNotConnected(r);
    return plain(
      notConnected
        ? chromeNotConnectedMarkdown('new_tab')
        : [`## Chrome: new_tab failed`, '', `${r.error} (${r.code})`].join('\n'),
      notConnected ? 2 : 1,
      notConnected ? 'chrome_not_connected' : r.code,
    );
  }
  const tab = r.tab;
  audit({
    chatSessionId: sessionId,
    op: 'chrome:new_tab',
    ok: true,
    hostExit: 0,
    detail: 'opened',
    urlSnippet: originOf(action.url) ?? undefined,
  });
  return {
    markdown: [
      `## Chrome: new_tab`,
      '',
      `Opened ${redactUrlForBrowserAudit(action.url) ?? hostOf(action.url)} in a background tab${tab ? ` (tab ${tab.id})` : ''} in this session's tab group. Read it with {"tool":"chrome","op":"screenshot"} or another read op once it has loaded.`,
      ...CHROME_SURFACE.trailer(tab),
    ].join('\n'),
    hostExit: 0,
    hostDetail: 'new_tab',
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 60);
  }
}
