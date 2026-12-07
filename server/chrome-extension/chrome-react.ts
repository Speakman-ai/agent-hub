/**
 * The agent's `chrome` ReAct tool: read the tabs of the session owner's own
 * Chrome, through the Agent Hub extension (chrome-extension/ in the repo).
 *
 * The tool reuses the devtools op surface. Op names and arguments are
 * shared/utils/devtoolsTool.ts and shared/utils/devtoolsControl.ts; site
 * policy, masking, ask-approvals, refusals and observation text are
 * `runDevtoolsReActStep`'s for reads and `runDevtoolsControlStep`'s for the
 * drive ops (`CHROME_DRIVE_OPS`), with a surface naming this tool. Only the
 * transport differs: each op goes to the extension over its WebSocket
 * (registry.ts), which answers from the tabs of this session's tab group and
 * nothing else.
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
import {
  NO_SITE_POLICY,
  authorizeWithGate,
  type DevtoolsSitePolicy,
} from '../devtools/devtools-site-policy.js';
import { runDevtoolsControlStep } from '../devtools/devtools-control-react.js';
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
import {
  isDevtoolsControlOp,
  type DevtoolsControlAction,
} from '../../shared/utils/devtoolsControl.js';
import { isDevtoolsDebuggerOp } from '../../shared/utils/devtoolsDebugger.js';
import { isDevtoolsFlowOp } from '../../shared/utils/devtoolsFlows.js';
import {
  CHROME_DRIVE_OPS,
  CHROME_DRIVE_OP_SET,
  CHROME_NOT_CONNECTED_ERROR,
} from '../../shared/utils/chromeExtensionProtocol.js';

const READ_OP_SET: ReadonlySet<string> = new Set(DEVTOOLS_READ_OPS);

export type ChromeOpClass = 'connect' | 'read' | 'open' | 'drive' | 'desktop_only' | 'unknown';

export function chromeOpClass(op: string): ChromeOpClass {
  if (op === 'connect') return 'connect';
  if (READ_OP_SET.has(op)) return 'read';
  if (op === 'new_tab') return 'open';
  if (CHROME_DRIVE_OP_SET.has(op)) return 'drive';
  // Interception, script, storage writes, uploads, emulation, the debugger,
  // performance and recorded flows: the desktop Code mode browser's alone.
  if (
    DEVTOOLS_DESKTOP_ONLY_OP_SET.has(op) ||
    isDevtoolsPerfOp(op) ||
    isDevtoolsDebuggerOp(op) ||
    isDevtoolsFlowOp(op) ||
    isDevtoolsControlOp(op)
  ) {
    return 'desktop_only';
  }
  return 'unknown';
}

export type ChromeAction = DevtoolsAction | { op: 'connect'; reason: string } | { op: string };

/** Validate a `chrome` action from the agent's ReAct block. */
export function parseChromeAction(
  raw: Record<string, unknown>,
): { ok: true; action: ChromeAction } | { ok: false; detail: string } {
  const op = typeof raw.op === 'string' ? raw.op.trim().toLowerCase() : '';
  const cls = chromeOpClass(op);
  if (cls === 'unknown') {
    return {
      ok: false,
      detail: `chrome action requires op, one of: connect, new_tab, ${CHROME_DRIVE_OPS.join(', ')}, ${DEVTOOLS_READ_OPS.join(', ')}`,
    };
  }
  if (cls === 'connect') {
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
    return { ok: true, action: { op: 'connect', reason } };
  }
  if (cls === 'desktop_only') return { ok: true, action: { op } };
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
    `\`${op}\` (request interception, the JavaScript debugger, performance and memory, recorded flows, running script, writing cookies or storage, uploads, emulation and throttling) works only in the debug browser of the Agent Hub desktop app's Code mode window, through the \`devtools\` tool. In the human's Chrome the chrome tool can open pages (new_tab), drive them (${CHROME_DRIVE_OPS.join(', ')}) and read them (${DEVTOOLS_READ_OPS.join(', ')}). Nothing was done.`,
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
 * so it sends a `probe`, which the Hub answers itself: connected only when it
 * says so. A timeout, an error or a Hub too old to answer reads as not
 * connected, so nothing is offered or run on a browser nobody confirmed.
 */
export async function chromeConnected(t: ChromeTransport, sessionId: string): Promise<boolean> {
  const known = t.connected();
  if (known !== null) return known;
  const r = await t.drive(sessionId, { op: 'probe' }, { timeoutMs: 10_000 });
  return r.ok && r.data.op === 'probe' && r.data.connected === true;
}

/**
 * Whether this session may use the owner's Chrome at all, asked before every
 * op. The per-session approval (Allow once / Allow for this session / Deny)
 * plugs in here; without a gate every op proceeds to the site policy.
 * `release` runs once the allowed op has finished, however it ended.
 */
export type ChromeSessionGate = (
  sessionId: string,
  op: string,
) => Promise<
  | { allow: true; release?: () => Promise<void> }
  | { allow: false; markdown: string; hostDetail: string }
>;

/**
 * `connect`: wait for the owner's extension to dial in, behind the Connect
 * your Chrome card. Returns at once when it is already connected.
 */
export type ChromeConnectFn = (sessionId: string, reason: string) => Promise<DevtoolsStepOutcome>;

export interface ChromeStepDeps {
  transport: ChromeTransport;
  connect?: ChromeConnectFn;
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
  // `connect` is how a disconnected session gets its Chrome, so it is the one
  // op not answered "not connected". It raises no access approval: the card
  // is consent to connect, and the first real op still asks.
  if (cls === 'connect') {
    const reason = (action as { reason?: string }).reason ?? '';
    if (deps.connect) {
      const r = await deps.connect(sessionId, reason);
      audit({
        chatSessionId: sessionId,
        op: 'chrome:connect',
        ok: r.hostExit === 0,
        hostExit: r.hostExit,
        detail: r.hostDetail,
      });
      return r;
    }
    if (await chromeConnected(deps.transport, sessionId)) {
      return {
        markdown: `## Chrome: connect\n\nTheir Chrome is already connected. Use the chrome tool now.`,
        hostExit: 0,
        hostDetail: 'already_connected',
      };
    }
    return plain(chromeNotConnectedMarkdown(op), 2, 'chrome_not_connected');
  }
  // Every other op answers "not connected" first, whatever it is.
  if (!(await chromeConnected(deps.transport, sessionId))) {
    return plain(chromeNotConnectedMarkdown(op), 2, 'chrome_not_connected');
  }
  if (cls === 'desktop_only') return plain(chromeDesktopOnlyMarkdown(op), 1, 'desktop_only');
  let release: (() => Promise<void>) | undefined;
  if (deps.sessionGate) {
    const gate = await deps.sessionGate(sessionId, op);
    if (!gate.allow) {
      return { ...plain(gate.markdown, 1, gate.hostDetail), haltRemaining: gate.hostDetail };
    }
    release = gate.release;
  }
  try {
    if (cls === 'open') {
      return await runChromeOpenStep(
        sessionId,
        action as { op: 'new_tab'; url: string },
        deps,
        plain,
      );
    }
    if (cls === 'drive') {
      // The desktop debug browser's own policy step: the destination of a
      // navigate, the tab's site for input (blocked refused, ask approved),
      // and the page the op lands on checked again.
      return await runDevtoolsControlStep(sessionId, action as DevtoolsControlAction, {
        context: { drive: deps.transport.drive },
        ...(deps.sitePolicy ? { sitePolicy: deps.sitePolicy } : {}),
        surface: CHROME_SURFACE,
        humansOwnBrowser: true,
        audit,
      });
    }
    return await runDevtoolsReActStep(sessionId, action as DevtoolsAction, {
      context: { drive: deps.transport.drive },
      ...(deps.sitePolicy ? { sitePolicy: deps.sitePolicy } : {}),
      ...(deps.saveScreenshot ? { saveScreenshot: deps.saveScreenshot } : {}),
      surface: CHROME_SURFACE,
      audit,
    });
  } finally {
    if (release) {
      await release().catch((err: unknown) =>
        console.warn(`[chrome-extension] releasing access failed: ${String(err)}`),
      );
    }
  }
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
  // A page opens signed in as the human: an ask site (or a require rule) is approved first.
  const check = {
    kind: 'input' as const,
    action: 'devtools_navigate',
    url: action.url,
    description: `Open ${hostOf(action.url)} in a new tab of the human's Chrome`,
  };
  const verdict = deps.sitePolicy
    ? await deps.sitePolicy.authorize(check)
    : await authorizeWithGate(undefined, check);
  if (!verdict.proceed) {
    return {
      ...plain(verdict.markdown, 1, verdict.hostDetail),
      haltRemaining: verdict.halt,
    };
  }
  if (deps.sitePolicy) {
    const after = siteRefusal(action.url, await deps.sitePolicy.snapshot());
    if (after) {
      return {
        ...plain(
          refusalMarkdown('new_tab', `Opening ${hostOf(action.url)}`, after, CHROME_SURFACE),
          1,
          after.reason === 'blocked' ? 'blocked_domain' : after.reason,
        ),
        haltRemaining: `chrome new_tab to ${after.site} (${after.reason})`,
      };
    }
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
      ...(verdict.notice ? [verdict.notice] : []),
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

/**
 * The prompt section for the `chrome` tool. While the owner's extension is
 * connected it describes the tool; while it is not, only `connect`, so the
 * agent can ask the human to connect when the task needs their browser.
 */
export function chromePromptSection(connected: boolean, firstMessage: boolean): string {
  if (!connected) {
    if (!firstMessage) {
      return `\n\n## The human's Chrome (chrome tool)
Not connected. Only when they ask for their own browser or the task needs their logged-in state, emit \`{"tool":"chrome","op":"connect","reason":"…"}\` and wait for the observation.`;
    }
    return `\n\n## The human's Chrome (chrome tool)
The human's own Chrome is not connected to Agent Hub right now. Keep using the Hub \`browser\` tool for public pages. When the human asks you to use their own browser, or the task needs their logged-in state (their inbox, notifications, accounts, an internal site they are signed in to), emit \`{"tool":"chrome","op":"connect","reason":"Read your GitHub notifications"}\` in a naked \`<agenthub:react>\` block. The turn pauses on a "Connect your Chrome" card that shows them how to install the Agent Hub extension and sign in to this Hub. The observation says when their Chrome connected (then use the chrome tool) or that they cancelled (then do not ask again this turn). \`connect\` is the only chrome op until then.`;
  }
  const reads = DEVTOOLS_READ_OPS.map((op) => `\`${op}\``).join(', ');
  const drives = CHROME_DRIVE_OPS.map((op) => `\`${op}\``).join(', ');
  if (!firstMessage) {
    return `\n\n## The human's Chrome (chrome tool)
Their own Chrome is connected. Keep the Hub \`browser\` as the default; use \`chrome\` only when they ask for their browser or the task needs their logged-in state. \`{"tool":"chrome","op":"new_tab","url":"https://…"}\`, drive: ${drives}, reads: ${reads}. The first chrome op of the session waits for their approval. Never type passwords there; hand sign-ins and CAPTCHAs to them.`;
  }
  return `\n\n## The human's Chrome (chrome tool)
The human's own Chrome is connected to Agent Hub through its extension, signed in as them. The \`chrome\` ReAct tool (naked \`<agenthub:react>\` block, never a code fence) works on the tabs of this session's tab group in that browser, and nothing else.
- Keep using the Hub \`browser\` tool by default, including for public pages. Use \`chrome\` only when the human asks you to use their browser, or the task needs their logged-in state (their inbox, notifications, accounts, an internal site they are signed in to).
- \`{"tool":"chrome","op":"new_tab","url":"https://github.com/notifications"}\` opens a page in a new tab of the group. Read with ${reads} (same arguments as the browser tool's inspection ops; \`tab\` picks a tab id from \`tabs\`).
- Drive the group's tabs with ${drives}, the same ops and arguments as the desktop \`devtools\` tool: \`{"tool":"chrome","op":"click","target":"Sign out"}\`, \`{"tool":"chrome","op":"type","target":"input[name=q]","text":"agent hub","submit":true}\`, \`{"tool":"chrome","op":"navigate","url":"https://…"}\`, \`{"tool":"chrome","op":"back"}\`. \`switch_tab\` changes which tab of the group you work in without bringing it to the front. Running script, storage writes, uploads, interception, the debugger and performance work only in the desktop Code mode browser.
- It is their browser and they may be using it: when they are typing or clicking in a tab, your op waits a moment and is then refused as busy; wait, or ask in chat.
- Never type a password or one-time code there (the tool refuses password fields). When a page asks them to sign in or shows a CAPTCHA, the observation says so: ask them to do it in that tab themselves, then continue.
- The first chrome op of this session waits for the human to allow it (once, or for the rest of the session). If they deny it, do not retry or look for another way into their browser; tell them what you could not do. Their site policy still applies on every site: a blocked site is refused and an "ask" site waits for approval.`;
}

/** The section for this session, judged by whether the owner's extension is connected now. */
export async function chromePromptSectionFor(
  transport: ChromeTransport,
  sessionId: string,
  firstMessage: boolean,
): Promise<string> {
  return chromePromptSection(await chromeConnected(transport, sessionId), firstMessage);
}
