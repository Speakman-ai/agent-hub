/**
 * The agent's `devtools` ReAct tool: read what the debug browser of the
 * session's Code mode window shows and recorded (console, errors, network,
 * DOM, accessibility, storage, screenshots).
 *
 * The browser lives in Electron, so the tool only works in the desktop app's
 * bundled local server, which runs the turns of local sessions and of cloud
 * sessions running on this machine. Each op goes to Electron main over the
 * fork IPC channel (`driveDevtools` in desktop-runner/local-host.ts); the
 * request names the session and its Hub, and main answers only from that
 * session's own window.
 *
 * Policy, decided here before the op runs, through `DevtoolsSitePolicy`
 * (devtools-site-policy.ts), which asks the local profile for a local
 * session and the session's Hub for a desktop-run one:
 * - Tabs on loopback origins (the user's dev servers) are open.
 * - On any other origin the browser profile's site policy applies: a blocked
 *   site refuses every op. Storage reads and request or response bodies
 *   expose what the page holds, so on an `ask` site they raise the same
 *   approval a click does. Everything else reads freely.
 * - Which site counts: page-level ops are judged by the tab's document
 *   origin (and, for screenshots and accessibility, every frame's). A
 *   network record is refused when the document that made it or any URL it
 *   holds is on a blocked site, so a page on an allowed site loading from a
 *   blocked one is not read. A body's approval is asked for the request's
 *   own site, whose data the body is.
 * - Masking (cookies, credential headers, secret-looking storage values) is
 *   applied in Electron and stays on unless the user turned it off for the site.
 *
 * Op names and arguments are in shared/utils/devtoolsTool.ts.
 */
import type { BrowserGateResult } from '../browser-domain-policy.js';
import { logBrowserToolAudit, redactUrlForBrowserAudit } from '../browser-tool-audit.js';
import {
  NO_SITE_POLICY,
  isLoopbackPageUrl,
  type DevtoolsSitePolicy,
  type DevtoolsSiteSnapshot,
  type HubSitePolicyClient,
} from './devtools-site-policy.js';
import { clipUtf8StringToMaxBytes } from '../utf8-clip.js';
import { runDevtoolsControlStep } from './devtools-control-react.js';
import { runDevtoolsDebuggerStep } from './devtools-debugger-react.js';
import {
  isDevtoolsDebuggerOp,
  type DevtoolsDebuggerAction,
} from '../../shared/utils/devtoolsDebugger.js';
import {
  runDevtoolsFlowStep,
  type FlowStepDeps,
  type HubFlowSecretClient,
} from './devtools-flows.js';
import { isDevtoolsFlowOp, type DevtoolsFlowAction } from '../../shared/utils/devtoolsFlows.js';
import {
  isDevtoolsControlOp,
  type DevtoolsControlAction,
} from '../../shared/utils/devtoolsControl.js';
import {
  readsChildFrames,
  tabSiteOrigin,
  webOriginOf,
  type DevtoolsAction,
  type DevtoolsCaptureFile,
  type DevtoolsOkData,
  type DevtoolsPerfData,
  type DevtoolsRequest,
  type DevtoolsResult,
  type DevtoolsTabInfo,
  desktopOnlyOpMessage,
} from '../../shared/utils/devtoolsTool.js';
import type {
  CaptureAttachState,
  CaptureBodyResult,
  CaptureHeaders,
  CaptureRecord,
  CaptureStackFrame,
  NetworkRecord,
} from '../../shared/utils/devtoolsCapture.js';
import { formatPerfData, perfAuditDetail, perfDigFurther } from './devtools-perf-format.js';
import {
  formatFrame,
  formatPosition,
  stackLines,
  topUserFrame,
} from '../../shared/utils/devtoolsFrames.js';
import {
  captureFileOrigins,
  discardDevtoolsCapture,
  originsInText,
  hubArtifactUpload,
  saveDevtoolsCapture,
  worktreeFileForUrl,
  type DevtoolsArtifactInput,
  type DevtoolsArtifactUpload,
} from './devtools-captures.js';

/** Hard cap on one observation. */
export const DEVTOOLS_OBSERVATION_MAX_BYTES = 24_000;
const PROBE_TIMEOUT_MS = 2_000;
const LINE_CHARS = 300;
const HEADER_VALUE_CHARS = 300;

/**
 * How long the server waits for a measuring op. Electron's own deadlines are
 * shorter: a load waits 30 s plus the settle time, Tracing.end 30 s, a heap
 * snapshot 180 s, and reading the file back comes after.
 */
export const DEVTOOLS_PERF_TIMEOUT_MS = {
  trace: 150_000,
  coverage: 150_000,
  heap: 330_000,
} as const;

export type DevtoolsDriveFn = (
  sessionId: string,
  action: DevtoolsRequest['action'],
  opts?: { expectOrigin?: string | null; expectRequestUrl?: string; timeoutMs?: number },
) => Promise<DevtoolsResult>;

/** Process-wide handle, set at boot in the desktop app's local server. Null elsewhere. */
export interface DevtoolsContext {
  drive: DevtoolsDriveFn;
  /** The line to desktop-run sessions' Hubs, for their site policy and approvals. */
  hubSitePolicy?: HubSitePolicyClient | null;
  /** Flow run values of desktop-run sessions, from their Hub. */
  hubFlowSecrets?: HubFlowSecretClient | null;
  /** The cloud Hub a session run on this machine belongs to. */
  hubUrlOf?: (sessionId: string) => string | null;
  /** Store a session artifact on this local server. */
  saveArtifact?: (
    sessionId: string,
    input: DevtoolsArtifactInput & { createdBy: string | null },
  ) => Promise<{ id: string }>;
  /** The agent's interaction with a session is over (agent-activity.ts): the debugger cleans up. */
  agentIdle?: (sessionId: string) => void;
  /** The agent's interaction with a session started: the debugger treats its pauses as the agent's. */
  agentActive?: (sessionId: string) => void;
}

let current: DevtoolsContext | null = null;

export function setDevtoolsContext(ctx: DevtoolsContext | null): void {
  current = ctx;
}

export function getDevtoolsContext(): DevtoolsContext | null {
  return current;
}

export interface DevtoolsStepOutcome {
  markdown: string;
  hostExit: number;
  hostDetail: string;
  /** The site policy refused the op; the rest of the batch must not run. */
  haltRemaining?: string;
  /**
   * A control op that ran: whether it left a JavaScript dialog open, which
   * means the action stopped at the dialog instead of completing.
   */
  dialogOpen?: boolean;
}

export interface DevtoolsStepDeps {
  /** Null outside the desktop app. */
  context: DevtoolsContext | null;
  /** The session's site policy and approvals; absent when no policy applies. */
  sitePolicy?: DevtoolsSitePolicy;
  /**
   * Which documents this surface may read at all, decided by the surface
   * itself before the site policy: the preview reads only its pinned origin,
   * the Hub's web browser only what its `navigate` could reach. A tab, frame
   * or record producer it refuses is never read, loopback included.
   */
  documents?: DocumentPolicy;
  /** Persist a screenshot; returns observation lines naming the file. */
  saveScreenshot?: (imageBase64: string, mime: string) => string[];
  /** The session belongs to a cloud Hub (it runs here): its artifacts go to that Hub. */
  runsForHub?: boolean;
  agentId?: string | null;
  /** The session's worktree, to map served URLs to files. */
  worktreeRoot?: string | null;
  /** Where traces and heap snapshots are stored; derived from the context when absent. */
  uploadArtifact?: DevtoolsArtifactUpload | null;
  audit?: typeof logBrowserToolAudit;
  /** The tool the ops run under; the Code mode debug browser when absent. */
  surface?: DevtoolsSurface;
  /**
   * The human's own signed-in browser (their Chrome): every control op that
   * changes it is judged by site, not only input. Page loads (navigate,
   * back, forward, reload) are judged by where they go before they are
   * taken, history steps included, and closing a tab by that tab's site:
   * a blocked site is refused, an "ask" site (or a require-approval rule)
   * asks first.
   */
  humansOwnBrowser?: boolean;
  /** Recorded flows: the session folder and where placeholder values come from. */
  flows?: Pick<
    FlowStepDeps,
    'worktree' | 'credentialValues' | 'skillCredentialValues' | 'isCancelled'
  >;
}

/**
 * The browser a read op runs on, as the observation names it: the Code mode
 * debug browser (`devtools` tool), or the Hub's agent browser and preview
 * drive browser, which offer the same read ops under the `browser` and
 * `preview` tools.
 */
export interface DevtoolsSurface {
  /** Tool name in hints and the audit trail. */
  tool: string;
  /** Heading prefix. */
  title: string;
  /** Where the read happened, for approval prompts. */
  place: string;
  trailer(tab: DevtoolsTabInfo | null): string[];
}

export const DEBUG_BROWSER_SURFACE: DevtoolsSurface = {
  tool: 'devtools',
  title: 'Devtools',
  place: 'the debug browser',
  trailer: (tab) =>
    tab
      ? [
          '',
          `Surface: debug browser (this session's Code mode window; the human sees and can take it over) · tab ${tab.id} · URL: ${redactUrlForBrowserAudit(tab.url) ?? (tab.url || 'blank')}`,
        ]
      : [],
};

export const DEVTOOLS_NOT_HERE_MARKDOWN = [
  '## Devtools tool unavailable',
  '',
  'The `devtools` tool reads the debug browser in the Agent Hub desktop app. Ask the human to select this session, switch to Code and open the Browser pane, then load the page there. If this session cannot run on their computer, use `preview` or `browser` instead.',
].join('\n');

export { isLoopbackPageUrl };

export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Fields holding a URL or an origin; a non-web value there names a page with no site. */
const URL_FIELD = /(url|origin)$/i;
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'<>()]+/gi;

/**
 * Every URL a record holds, found by walking the whole record rather than a
 * list of known fields, so a field added later (or a nested one such as an
 * initiator's stack frames) cannot slip past the check. `urlField` marks
 * values of a field named for a URL, where a non-web value (about:blank,
 * data:) still means "a page with no nameable site".
 */
export function recordUrls(rec: CaptureRecord): Array<{ value: string; urlField: boolean }> {
  const out: Array<{ value: string; urlField: boolean }> = [];
  const walk = (v: unknown, key: string, depth: number) => {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === 'string') {
      const urlField = URL_FIELD.test(key);
      if (v && (urlField || webOriginOf(v))) out.push({ value: v, urlField });
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, key, depth + 1);
      return;
    }
    if (typeof v === 'object') {
      for (const [k, item] of Object.entries(v as Record<string, unknown>))
        walk(item, k, depth + 1);
    }
  };
  walk(rec, '', 0);
  return out;
}

/**
 * Why a site may not be read: the profile blocks it, its policy could not be
 * read (the Hub is unreachable or too old), or the page names no site to check.
 */
export interface SiteRefusal {
  site: string;
  reason: 'blocked' | 'unverifiable' | 'unknown_origin' | 'outside_surface';
  /** For `unverifiable`: why the policy could not be read; for `outside_surface`: the surface's own explanation. */
  why?: string;
}

/** The site policy snapshot of one op, plus the surface's own document rule. */
type SitePolicy = DevtoolsSiteSnapshot & { documents?: DocumentPolicy };

/** A surface's own rule for which documents it may read; see `DevtoolsStepDeps.documents`. */
export interface DocumentPolicy {
  /** Why the document at `origin` (a web origin) may not be read here; null to allow. */
  refuse(origin: string): string | null;
  /** hostDetail of a refusal. */
  hostDetail: string;
  /** Line shown when records produced by refused documents were left out. */
  withheldNote(count: number): string;
  /**
   * Judge every URL a record holds (requests, redirects, initiators) by the
   * same rule, not only documents: the Hub's web browser must not show a
   * page's requests to the Hub's own loopback or private network either.
   */
  requests?: boolean;
}

/**
 * The surface's document rule for a tab, frame or record producer. A value
 * naming no web origin is refused (it may be any site's document). Requests
 * an allowed document makes to other sites are its own traffic and are not
 * judged here.
 */
function documentRefusal(url: string, policy: SitePolicy): SiteRefusal | null {
  if (!policy.documents) return null;
  const origin = webOriginOf(url);
  if (!origin) return { site: url.slice(0, 60) || 'about:blank', reason: 'unknown_origin' };
  const why = policy.documents.refuse(origin.replace(/^ws/, 'http'));
  return why ? { site: new URL(origin).host, reason: 'outside_surface', why } : null;
}

/** A policy applies: reads off loopback must be judged, so an unnameable site fails closed. */
function policyApplies(policy: SitePolicy): boolean {
  return policy.applies || !!policy.unavailable;
}

/**
 * The one site check every read goes through, for a URL or an origin.
 * Loopback is always readable. A web site is refused when the profile
 * blocks it, or always when the policy could not be read. A value that names no site (about:blank, data:, an opaque
 * origin) is refused whenever a policy applies, since the document behind
 * it may belong to any site.
 */
export function siteRefusal(url: string, policy: SitePolicy): SiteRefusal | null {
  if (!url) return null;
  const origin = webOriginOf(url);
  if (!origin) {
    return policyApplies(policy) ? { site: url.slice(0, 60), reason: 'unknown_origin' } : null;
  }
  if (isLoopbackPageUrl(origin.replace(/^ws/, 'http'))) return null;
  const site = new URL(origin).hostname;
  if (policy.unavailable) return { site, reason: 'unverifiable', why: policy.unavailable };
  return policy.blockedBy(origin.replace(/^ws/, 'http') + '/') ? { site, reason: 'blocked' } : null;
}

/** The check for a tab: by the document's own origin, which an about:blank page hides. */
export function tabRefusal(
  tab: { url: string; documentOrigin?: string | null },
  policy: SitePolicy,
): SiteRefusal | null {
  const site = tabSiteOrigin(tab) ?? (tab.url || 'about:blank');
  return documentRefusal(site, policy) ?? siteRefusal(site, policy);
}

/**
 * A screenshot paints every iframe, so each child frame's origin is checked
 * too; frames that could not be read count as unknown while a policy applies.
 */
export function framesRefusal(
  frames: string[] | null | undefined,
  policy: SitePolicy,
): SiteRefusal | null {
  if (!policyApplies(policy) && !policy.documents) return null;
  if (!frames) return { site: 'frames that could not be read', reason: 'unknown_origin' };
  for (const origin of frames) {
    const refusal =
      documentRefusal(origin || 'null', policy) ?? siteRefusal(origin || 'null', policy);
    if (refusal) return refusal;
  }
  return null;
}

/** The first refused site a record involves, or null. */
/**
 * A frame's document load (`navigation`, set by the recorder at capture),
 * without the fields that describe the page being left: Chromium sends the
 * request, and each redirect hop of it, before the new page commits, so the
 * tab and target URLs are still the previous page (about:blank on the first
 * load). They say nothing about the load, whose provenance is checked by the
 * producer check. Every URL the request holds (each hop, the final URL, the
 * initiator, headers) is still walked. Any other record keeps them: a record
 * shown while the tab was on a blocked or unnameable page stays withheld.
 */
function withoutDisplayContext(rec: CaptureRecord): CaptureRecord {
  if (rec.kind !== 'network' || rec.navigation !== true) return rec;
  return { ...rec, pageUrl: '', target: { ...rec.target, url: '' } };
}

/**
 * The document that produced a record, as captured: the JavaScript context
 * (frame or worker) of a console call or exception, and the document a
 * request was made for (for a page load, the document being loaded, which
 * Chromium reports before the page commits). Null when that kind of record
 * should name one but did not; undefined for records that never name a
 * producer (Chromium's own log lines, WebSocket records, markers,
 * navigations). Every provenance check uses this one definition.
 */
export function recordProducer(rec: CaptureRecord): string | null | undefined {
  if (rec.kind === 'exception' || (rec.kind === 'console' && rec.source === 'console')) {
    return rec.contextOrigin;
  }
  if (rec.kind === 'network') return rec.documentUrl;
  return undefined;
}

export function recordRefusal(rec: CaptureRecord, policy: SitePolicy): SiteRefusal | null {
  // Provenance first: what the page itself produced is judged by the
  // context (frame or worker) or document it came from, recorded at capture.
  // The page's URL, the stack and the target say where it was shown, not
  // who wrote it (a blocked iframe can log through an allowed script). Not
  // knowing the producer fails closed while a policy applies.
  if (policyApplies(policy) || policy.documents) {
    const producer = recordProducer(rec);
    if (producer !== undefined) {
      const refusal =
        documentRefusal(producer || 'unknown context', policy) ??
        siteRefusal(producer || 'unknown context', policy);
      if (refusal) return refusal;
    } else if (policy.documents) {
      // A surface's document rule covers records with no producer too
      // (Chromium's own log lines, WebSocket records, markers): they are
      // judged by the page they were recorded on, stamped at capture. No
      // known page fails closed.
      const page = documentRefusal(rec.pageUrl || 'unknown page', policy);
      if (page) return page;
    }
    // Chromium's own messages name no context; the URLs they quote do.
    if (rec.kind === 'console' && rec.source === 'browser') {
      for (const u of rec.text.match(URL_IN_TEXT) ?? []) {
        const refusal = siteRefusal(u, policy);
        if (refusal) return refusal;
      }
    }
  }
  for (const { value, urlField } of recordUrls(withoutDisplayContext(rec))) {
    // Outside URL fields only real web URLs count; other text is not a page.
    if (!urlField && !webOriginOf(value)) continue;
    const refusal =
      (policy.documents?.requests && webOriginOf(value) ? documentRefusal(value, policy) : null) ??
      siteRefusal(value, policy);
    if (refusal) return refusal;
  }
  return null;
}

export function refusalMarkdown(
  op: string,
  what: string,
  refusal: SiteRefusal,
  surface: DevtoolsSurface = DEBUG_BROWSER_SURFACE,
): string {
  const why =
    refusal.reason === 'blocked'
      ? `${refusal.site} is blocked by the human's browser profile policy. Do not read it another way.`
      : refusal.reason === 'outside_surface'
        ? `${refusal.site}: ${refusal.why ?? 'not readable on this surface'}`
        : refusal.reason === 'unknown_origin'
          ? `the page (${refusal.site}) has no site the host can identify, for example an about:blank or data: page another site wrote, so it is not read while a site policy applies.`
          : `the site policy could not be checked (${refusal.why ?? 'unavailable'}), so the devtools tool reads only local dev origins (localhost) until it can. ${refusal.site} was not read.`;
  return [
    `## ${surface.title}: ${op} refused`,
    '',
    `${what}: ${why} Tell the human in chat what you could not read.`,
  ].join('\n');
}

/**
 * Whether the session has a Code mode window (and so a debug browser) on this
 * machine. Answers false quickly when Electron does not.
 */
export async function devtoolsAvailableFor(
  sessionId: string,
  ctx: DevtoolsContext | null = current,
): Promise<boolean> {
  if (!ctx) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      ctx.drive(sessionId, { op: 'probe' }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
      }),
    ]);
    return !!r && r.ok;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Prompt documentation, added only when the session has a debug browser. */
export function devtoolsPromptSection(firstMessage: boolean): string {
  if (!firstMessage) {
    return `\n\n## Debug browser (devtools tool)
This session's Code mode window has a debug browser. Use \`<agenthub:react>{"actions":[{"tool":"devtools","op":"errors"}]}</agenthub:react>\`. Read: \`tabs\`, \`console\`, \`errors\`, \`network\`, \`network_detail\`, \`dom\`, \`accessibility\`, \`storage\`, \`screenshot\`. Drive and change: \`navigate\`, \`click\`, \`type\`, \`press\`, \`wait\`, \`evaluate\`, \`intercept\`, \`emulate\`, \`throttle\` and more; \`status\` lists what is active. Measure: \`trace\`, \`heap\`, \`coverage\`. Debug: \`set_breakpoint\`, \`scope\`, \`resume\`. Flows: \`flow_list\`, \`flow_run\`.`;
  }
  return `\n\n## Debug browser (devtools tool)
This session's Code mode window has a debug browser (the **Browser view**) that records console, errors and network over the DevTools protocol, and that you can drive. The human is looking at it, so reproduce UI bugs there rather than in a Playwright script of your own; for steps you repeat, use a recorded flow (\`flow_run\`). Use the \`devtools\` ReAct tool (naked \`<agenthub:react>\` block, never a code fence). Every op takes optional \`tab\` (an id from \`tabs\`; default the active tab). List ops take \`limit\` and \`since\` (a record id, \`"5m"\`, or an ISO time); results show newest last with counts and a hint when cut.
Read:
- \`{"tool":"devtools","op":"tabs"}\`: open tabs, URLs and recording state.
- \`{"op":"console","level":["error","warning"],"text":"…"}\` and \`{"op":"errors"}\` (uncaught exceptions and unhandled rejections, with stacks).
- Stack frames of console messages, errors and request initiators show the worktree file, line and column through the page's source maps (\`fn (src/App.tsx:42:17)\`) when they map into the session folder; frames that do not keep their script URL. Library frames (node_modules, bundler runtime) are collapsed to a count, \`-- async: … --\` marks where an async caller's stack starts, and failed requests in \`network\` end with \`← <initiator>\`. Open the file at that line to read the code.
- \`{"op":"network","status":["4xx","5xx","failed"],"type":["Fetch","XHR"],"url":"/api/*","method":"POST","failed":true}\` lists requests by id (requests your interception rules touched are marked); \`{"op":"network_detail","id":42,"body":"response"}\` shows headers, timing, initiator and the body (\`"request"\` for the posted body, \`"none"\` for headers only, \`maxBytes\` to read more).
- \`{"op":"dom","selector":"#app","styles":["display","color"],"rules":true}\`: outer HTML, box model, computed styles and matched CSS rules. \`index\` picks among several matches.
- \`{"op":"accessibility","selector":"form"}\`: the accessibility tree as indented text.
- \`{"op":"storage","kind":["cookies","local","session","indexeddb"],"filter":"…"}\`: cookies, localStorage, sessionStorage, IndexedDB names. Cookie values and secret-looking values are masked.
- \`{"op":"screenshot","mode":"viewport|full|element","selector":"…"}\`: saves an image and returns its path plus the page's visible text.
Drive (targets are CSS, XPath \`//…\`, or visible text / label / placeholder; \`index\` picks a match; ops wait up to \`timeoutMs\` for the element to be visible, enabled and not covered, and report what they acted on and the page after):
- \`{"op":"navigate","url":"localhost:3000/login"}\`, \`back\`, \`forward\`, \`reload\`; \`{"op":"new_tab","url":"…"}\`, \`{"op":"switch_tab","tab":2}\`, \`{"op":"close_tab","tab":2}\`. Only http and https load; Agent Hub's own ports are refused.
- \`{"op":"click","target":"Sign in"}\` (\`"double":true\`, \`"button":"right"\`, \`"modifiers":["Shift"]\`), \`{"op":"hover","target":"…"}\`, \`{"op":"type","target":"#email","text":"a@b.c","submit":true}\` (replaces the field; \`"append":true\` adds), \`{"op":"select","target":"#country","value":"France"}\`, \`{"op":"press","keys":["Tab","Control+A","Enter"]}\`, \`{"op":"scroll","direction":"down|up|top|bottom","target":"…"}\`, \`{"op":"upload","target":"input[type=file]","files":["fixtures/a.png"]}\` (paths inside the session worktree only).
- \`{"op":"wait","for":"load|domcontentloaded|networkidle"}\`, \`{"op":"wait","selector":"#done","state":"visible|hidden|attached"}\`, \`{"op":"wait","url":"/dashboard*"}\`, \`{"op":"wait","ms":500}\`.
- JavaScript dialogs never hang an op: alerts and leave-page prompts are accepted, and an op stops at a confirm or prompt and names it. Answer with \`{"op":"dialog","accept":true,"promptText":"…"}\`, or pass \`"dialog":"accept|dismiss|leave"\` with any op.
Change (state lasts for the life of the tab across turns; the Browser view shows it as a badge with a Reset button the human can press, and your next result says when they did):
- \`{"op":"evaluate","expression":"await fetch('/api/me').then(r=>r.json())","timeoutMs":5000,"maxBytes":8192}\`: runs in the page (top-level await works), returns the value as JSON or the exception with its stack. \`"frame"\` runs it in an iframe of any origin, in process or out: a frame id from \`{"op":"frames"}\` (lists every frame with its site), \`"url:/checkout*"\` (part or glob of the frame's URL) or a selector like \`"iframe#pay"\`. A frame is judged by its own site: approval names the frame's site and the page it is in.
- \`{"op":"set_cookie","name":"…","value":"…","httpOnly":true}\`, \`{"op":"delete_cookie","name":"…"}\`, \`{"op":"set_storage","kind":"local|session","key":"…","value":"…"}\`, \`remove_storage\`, \`{"op":"clear_storage","kind":["cookies","local","session"]|"all"}\`. Only the tab's own site.
- \`{"op":"intercept","url":"*/api/users*","method":"GET","type":"Fetch","action":"stub","status":200,"body":{"users":[]},"headers":{"X-A":"1"}}\`: actions \`block\`, \`delay\` (\`delayMs\`), \`modify\` (\`requestHeaders\`, or \`status\`/\`headers\`/\`body\` of the response) and \`stub\`; \`"times":1\` for one use. Rules apply while the tab shows the site they were set on, to requests of the page, its out-of-process iframes and its workers and service workers. A page request a service worker answers from its cache never reaches the network: \`{"op":"bypass_service_worker"}\` sends page requests past the worker (\`"on":false\` or \`reset\` turns it off). \`intercept_list\` shows ids and hits, \`{"op":"intercept_remove","id":"r1"}\` (or \`"all":true\`) removes them.
- \`{"op":"throttle","network":"slow3g|fast3g|4g|offline|none","cpu":4}\` (custom network: \`{"latency":300,"download":1600,"upload":750}\` in ms and kbit/s); \`{"op":"emulate","device":"iphone-15|pixel-8|ipad|laptop-1366|desktop-1920","locale":"fr-FR","timezone":"Europe/Paris","geolocation":{"latitude":48.85,"longitude":2.35}}\` (also \`viewport\`, \`userAgent\`, \`touch\`; \`null\` clears one, \`"reset":true\` clears all first); \`clear_cache\`.
- \`{"op":"status"}\` lists what is active; \`{"op":"reset"}\` clears it.
- Measure instead of guessing. \`{"op":"trace"}\` reloads the tab and records a performance trace (\`"url":"http://…"\` loads that page instead; \`"settleMs"\` keeps recording after load, default 3000): load timings, FCP, LCP and its element, CLS with the shifted nodes, long tasks with their top functions, blocking time, main-thread time by category, slowest and largest requests. For an interaction: \`{"op":"trace","mode":"start"}\`, do it, then \`{"op":"trace","mode":"stop"}\` (stops by itself after \`durationMs\`, default 15000, max 60000; \`"mode":"cancel"\` discards). One trace runs at a time.
- \`{"op":"heap"}\`: heap snapshot after a garbage collection (\`"gc":false\` to skip): size by constructor, largest objects by retained size with a retainer path, detached DOM nodes. For a leak, take one, repeat the action, then \`{"op":"heap","compare":"previous"}\`: per constructor, objects allocated and freed since the tab's previous snapshot this turn, most net growth first, plus new detached DOM nodes (net change only after a reload).
- \`{"op":"coverage"}\`: JS and CSS bytes used and unused per file around a reload (same \`url\` / \`mode\` options as \`trace\`).
The raw trace and snapshot are saved to the session's Artifacts panel (not opened); the observation holds the summary.
Debug JavaScript (lines are 1-based; locations are worktree files through source maps, so break where you read the code):
- \`{"op":"set_breakpoint","file":"src/App.tsx","line":42,"condition":"user.id === 3"}\` (or \`"url":"*/assets/app*.js"\` for a script by URL); \`"log":"total is {total}"\` makes a logpoint that writes \`[logpoint b1] …\` to the console without pausing. Breakpoints and exception pausing are removed when your turn ends unless you pass \`"keep":true\`. \`{"op":"breakpoints"}\` lists them, \`{"op":"remove_breakpoint","id":"b1"}\` (or \`"all":true\`) removes them. \`{"op":"pause_on_exceptions","state":"uncaught|all|none"}\`, \`{"op":"pause"}\`.
- Trigger the code (click, navigate), then \`{"op":"wait_for_pause","timeoutMs":10000}\`: where it stopped and the source around it. \`{"op":"call_stack"}\`, \`{"op":"scope","frame":0}\` (locals and closures; \`"path":"user.address"\` expands one value, \`"globals":["store"]\` reads globals; secret-looking names are masked), \`{"op":"evaluate_on_frame","frame":0,"expression":"items.length"}\`, \`step_over\`, \`step_into\`, \`step_out\`, \`{"op":"resume"}\`. Library code is skipped when stepping (\`{"op":"debugger","blackbox":false}\` to step into it).
- A paused page never stays frozen: it resumes on its own after 60 s with no debugger op from you (\`{"op":"debugger","pauseTimeoutSec":120}\`, at most 300), when your turn ends, and when the human presses Resume or Reset in the Browser view, which shows "Paused by agent". Your next result tells you when that happened. While paused, clicks, typing and evaluate are refused: resume first.
Recorded flows (the person records them with the Record button in the Browser view; files in \`.agent-hub/flows/\` of the session folder, which you may also edit directly; they are validated on load):
- \`{"op":"flow_list"}\`, \`{"op":"flow_show","name":"Login"}\` (steps, selectors and the placeholders each run asks for).
- \`{"op":"flow_run","name":"Login","from":3,"baseUrl":"http://localhost:5173"}\`: runs each step as the control ops above (same policy and approvals per step) and answers in one line when it passes; on failure it names the step and why, with a screenshot and the console errors and failed requests since the run started. Rerun it while you fix a bug. A step that stops at a confirm or prompt fails, unless it carries the person's recorded answer (\`"dialog":"accept"\` or \`"dismiss"\`, a prompt's answer recorded as a placeholder, \`"dialogPlaceholder"\`, asked for like any other, or \`"dialogText"\` written by you; settable with flow_edit). Placeholders (passwords and other secrets) are never in the file: by default the person types them in the Browser view when the run asks; or emit an \`agenthub:credential-request\` whose field keys are the placeholder names and pass its requestId as \`"credentials"\`; or name where each comes from with \`"sources":{"password":{"skill":"<skill id>","key":"<declared key>"},"user":{"field":"<request field>"}}\` (a skill credential the person stored under Settings, My Skill Credentials, or a request field), on flow_run or saved in the flow with flow_edit. You name sources, never values. A stored value is typed only on the site the person recorded the field on (for a prompt's answer, only into a prompt that site's page opens), after they allow it; a flow without that site asks the person instead. Never ask for these values in chat, and never read them back from the page (evaluate, accessibility, dom).
- \`{"op":"flow_edit","name":"Login","remove":[4]}\`, \`"insert":{"at":2,"step":{…}}\`, \`"replace":{"step":3,"with":{…}}\`, \`"placeholder":{"step":2,"name":"email"}\`, \`"steps":[…]\`, \`"rename"\`, \`"description"\`.
- \`{"op":"flow_export","name":"Login","path":"e2e/tests/login.spec.ts","overwrite":false}\`: writes a Playwright test into the session folder (the repo's test folder when no path), reading placeholders from \`FLOW_<NAME>\` environment variables; it never replaces a file unless \`overwrite\` is true.
Start with \`errors\` and \`network\` (\`"status":"error"\`) when a page is blank or broken. Local dev origins are open. Other sites follow the human's site policy: a blocked site refuses every op, clicks and typing on an "ask" site wait for approval, and evaluate, cookie and storage writes and interception wait for approval on any site the human has not allowed. The human sees the browser. While your op runs, the tab is covered so their input cannot mix with yours, and they can press Take over: your op then stops (busy), and so do ops you queued for that tab. Each op has about 27 s from arriving to answering.`;
}

// ----------------------------------------------------------- formatting

function oneLine(s: string | null | undefined, max = LINE_CHARS): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function time(ts: number): string {
  return new Date(ts).toISOString().slice(11, 23);
}

/** Stack frames shown per exception or initiator; library runs are collapsed and do not count. */
const STACK_FRAMES_SHOWN = 6;

function frame(f: CaptureStackFrame): string {
  return formatFrame(f);
}

/** Where a request came from: its initiator's own code first, worktree paths when mapped. */
function initiatorText(i: NonNullable<NetworkRecord['initiator']>): string {
  const top = topUserFrame(i.stack);
  if (top) return `${i.type} ${frame(top)}`;
  return i.url ? `${i.type} ${formatPosition(i)}` : i.type;
}

function unmappedNote(n: number | undefined): string[] {
  if (!n) return [];
  return [
    '',
    `${n} stack position(s) were not mapped to source files in time and show their script URL; read again to see them mapped.`,
  ];
}

function bytes(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function captureLine(a: CaptureAttachState | null): string {
  if (!a) return 'capture: off';
  if (a.state === 'recording') return 'capture: recording';
  if (a.state === 'paused') {
    return 'capture: PAUSED by the human (Rec / Paused toggle); nothing new is recorded until they resume';
  }
  if (a.state === 'detached') {
    return `capture: DETACHED (${a.reason}); it reattaches on its own, and a gap marker shows what was missed`;
  }
  return 'capture: closed';
}

function markerLine(r: Extract<CaptureRecord, { kind: 'marker' }>): string {
  if (r.marker === 'navigation')
    return `#${r.id} ${time(r.ts)} --- navigated to ${oneLine(r.url, 200)} ---`;
  if (r.marker === 'gap')
    return `#${r.id} ${time(r.ts)} --- gap: not recorded (${r.reason ?? 'unknown'}) ---`;
  return `#${r.id} ${time(r.ts)} --- recording resumed ---`;
}

function recordLines(r: CaptureRecord): string[] {
  switch (r.kind) {
    case 'marker':
      return [markerLine(r)];
    case 'console': {
      const top = topUserFrame(r.stack);
      const where = top ? ` (${frame(top)})` : r.url ? ` (${oneLine(r.url, 160)})` : '';
      const src = r.source === 'browser' ? ` [browser:${r.type}]` : '';
      return [`#${r.id} ${time(r.ts)} ${r.level}${src} ${oneLine(r.text)}${where}`];
    }
    case 'exception': {
      const kind = r.type === 'unhandled-rejection' ? 'unhandled rejection' : 'uncaught';
      const later = r.handledLater ? ' (handled later)' : '';
      const lines = [`#${r.id} ${time(r.ts)} ${kind}${later}: ${oneLine(r.message)}`];
      lines.push(...stackLines(r.stack, STACK_FRAMES_SHOWN));
      if (!r.stack?.length && r.url) lines.push(`    at ${formatPosition(r)}`);
      return lines;
    }
    case 'network':
      return [networkLine(r)];
    default:
      return [`#${r.id} ${time(r.ts)} ${r.kind}`];
  }
}

function networkLine(r: NetworkRecord): string {
  const status =
    r.state === 'failed'
      ? `FAILED ${r.failure?.blockedReason ? `blocked:${r.failure.blockedReason}` : r.failure?.corsError ? `cors:${r.failure.corsError}` : (r.failure?.errorText ?? '')}`.trim()
      : r.state === 'pending'
        ? 'PENDING'
        : String(r.status ?? '?');
  const total = r.timing?.total != null ? ` ${Math.round(r.timing.total)}ms` : '';
  const size = r.encodedSize ? ` ${bytes(r.encodedSize)}` : '';
  const cache = r.fromCache ? ' (cache)' : '';
  const failed = r.state === 'failed' || (r.status !== null && r.status >= 400);
  const from = failed && r.initiator ? ` ← ${oneLine(initiatorText(r.initiator), 200)}` : '';
  return `#${r.id} ${time(r.ts)} ${r.method} ${status} ${r.resourceType}${total}${size}${cache} ${oneLine(r.url, 240)}${from}`;
}

function narrowingHint(action: DevtoolsAction, lastShownFirstId: number | null): string {
  if (action.op === 'console') {
    const parts = [];
    if (!action.level) parts.push('"level":["error"]');
    if (!action.text) parts.push('"text":"…"');
    if (lastShownFirstId !== null) parts.push(`"since":${lastShownFirstId - 1}`);
    return `Narrow with ${parts.join(', ') || 'a larger "limit"'}.`;
  }
  if (action.op === 'errors') {
    return `Narrow with "text":"…" or "since":"5m", or raise "limit".`;
  }
  if (action.op === 'network') {
    const parts = [];
    if (!action.status) parts.push('"status":"error"');
    if (!action.type) parts.push('"type":["Fetch","XHR"]');
    if (!action.url) parts.push('"url":"/api/*"');
    return `Narrow with ${parts.join(', ') || '"since" or a larger "limit"'}.`;
  }
  return '';
}

function headerLines(h: CaptureHeaders): string[] {
  const entries = Object.entries(h);
  const lines = entries.slice(0, 40).map(([k, v]) => `  ${k}: ${oneLine(v, HEADER_VALUE_CHARS)}`);
  if (entries.length > 40) lines.push(`  … ${entries.length - 40} more`);
  return lines.length ? lines : ['  (none)'];
}

function bodyLines(body: CaptureBodyResult | null, part: string | null): string[] {
  if (!body || !part) return [];
  const label = part === 'request' ? 'Request body' : 'Response body';
  if (body.status === 'unavailable')
    return ['', `${label}: unavailable (${body.reason}). ${body.message}`];
  if (body.status === 'binary') {
    return ['', `${label}: binary ${body.mimeType ?? ''} (${bytes(body.size)}). ${body.notice}`];
  }
  return [
    '',
    `${label} (${body.mimeType ?? 'unknown type'}, ${bytes(body.size)}${body.truncated ? ', truncated; pass a larger "maxBytes" to read more' : ''}):`,
    '```text',
    body.body,
    '```',
  ];
}

function rect(r: [number, number, number, number]): string {
  return `x=${r[0]} y=${r[1]} w=${r[2]} h=${r[3]}`;
}

export function tabLabel(tab: DevtoolsTabInfo | null): string {
  if (!tab) return '';
  return ` (tab ${tab.id} · ${redactUrlForBrowserAudit(tab.url) ?? (tab.url || 'blank')})`;
}

/** The observation for one successful op, before the size cap. */
export function formatDevtoolsData(
  action: DevtoolsAction,
  tab: DevtoolsTabInfo | null,
  data: DevtoolsOkData,
  surface: DevtoolsSurface = DEBUG_BROWSER_SURFACE,
): string[] {
  const head = `## ${surface.title}: ${data.op}${data.op === 'tabs' ? '' : tabLabel(tab)}`;
  switch (data.op) {
    case 'tabs': {
      if (!data.tabs.length) {
        return [
          head,
          '',
          'The Browser view has no open tabs. Ask the human to open the page in it.',
        ];
      }
      return [
        head,
        '',
        `${data.tabs.length} tab(s); * marks the active one.`,
        ...data.tabs.map(
          (t) =>
            `${t.active ? '*' : ' '} ${t.id} [${t.capture?.state ?? 'not recorded'}${t.loading ? ', loading' : ''}] ${oneLine(t.title, 80) || '(untitled)'} · ${redactUrlForBrowserAudit(t.url) ?? (t.url || 'blank')}`,
        ),
      ];
    }
    case 'console':
    case 'errors':
    case 'network': {
      const entries = data.records.filter((r) => r.kind !== 'marker');
      const cut = data.total > entries.length;
      const noun = data.op === 'console' ? 'message' : data.op === 'errors' ? 'error' : 'request';
      const lines = [
        head,
        '',
        `Showing ${entries.length} of ${data.total} matching ${noun}(s), newest last · ${data.dropped} dropped from the buffer · ${captureLine(tab?.capture ?? null)} · latest id ${data.lastId}`,
      ];
      if (cut)
        lines.push(
          `Cut to the newest ${entries.length}. ${narrowingHint(action, entries[0]?.id ?? null)}`,
        );
      if (!data.records.length) {
        lines.push('', `No ${noun}s match.`);
        return lines;
      }
      lines.push('');
      const intercepted = data.op === 'network' ? (data.intercepted ?? {}) : {};
      for (const r of data.records) {
        const hit = r.kind === 'network' ? intercepted[r.requestId] : undefined;
        const out = recordLines(r);
        if (hit) out[0] += ` [intercepted: ${hit}]`;
        lines.push(...out);
      }
      if (data.op === 'network') {
        lines.push('', `Details: {"tool":"${surface.tool}","op":"network_detail","id":<#id>}`);
      }
      lines.push(...unmappedNote(data.framesUnmapped));
      return lines;
    }
    case 'network_detail': {
      const r = data.record;
      const t = r.timing;
      const timing = t
        ? ['queued', 'dns', 'connect', 'ssl', 'send', 'wait', 'receive', 'total']
            .map((k) => {
              const v = t[k as keyof typeof t];
              return v === null ? null : `${k} ${Math.round(v)}ms`;
            })
            .filter(Boolean)
            .join(', ')
        : 'not reported';
      const init = r.initiator ? initiatorText(r.initiator) : 'unknown';
      const lines = [
        head,
        '',
        `#${r.id} ${r.method} ${oneLine(r.url, 1000)}`,
        `Status: ${r.state === 'failed' ? 'failed' : r.state === 'pending' ? 'pending' : `${r.status} ${r.statusText}`.trim()} · ${r.resourceType} · ${r.mimeType ?? 'no type'} · ${r.protocol ?? ''}${r.fromCache ? ' · from cache' : ''}${r.fromServiceWorker ? ' · service worker' : ''}`,
        `Timing: ${timing}`,
        `Initiator: ${init}`,
        ...(r.initiator?.stack?.length ? stackLines(r.initiator.stack, STACK_FRAMES_SHOWN) : []),
      ];
      if (r.failure) {
        lines.push(
          `Failure: ${r.failure.errorText}${r.failure.canceled ? ' (canceled)' : ''}${r.failure.blockedReason ? ` · blocked: ${r.failure.blockedReason}` : ''}${r.failure.corsError ? ` · CORS: ${r.failure.corsError}` : ''}`,
        );
      }
      for (const hop of r.redirects.slice(0, 10))
        lines.push(`Redirect: ${hop.status} from ${oneLine(hop.url, 300)}`);
      lines.push('Request headers:', ...headerLines(r.requestHeaders));
      lines.push('Response headers:', ...headerLines(r.responseHeaders));
      lines.push(...bodyLines(data.body, data.bodyPart));
      lines.push(...unmappedNote(data.framesUnmapped));
      return lines;
    }
    case 'dom': {
      const lines = [head, '', `${data.matches} element(s) match; showing index ${data.index}.`];
      if (data.box) {
        lines.push(
          `Box (CSS px, viewport): border ${rect(data.box.border)} · content ${rect(data.box.content)} · padding ${rect(data.box.padding)} · margin ${rect(data.box.margin)}`,
        );
      } else if (data.boxNote) {
        lines.push(`Box: ${data.boxNote}`);
      }
      if (data.styles) {
        const names = Object.keys(data.styles);
        lines.push(
          `Computed styles (${names.length}${data.styleCount !== undefined && data.styleCount > names.length ? ` of ${data.styleCount}; pass "styles":["name"] or "all"` : ''}):`,
          ...names.map((n) => `  ${n}: ${data.styles![n]}`),
        );
      }
      if (data.rules) {
        lines.push(`Matched CSS rules (${data.rules.length}, most specific first):`);
        for (const rule of data.rules) {
          lines.push(
            `  ${rule.selector} [${rule.origin}${rule.source ? `, ${rule.source}` : ''}] { ${rule.css} }`,
          );
        }
      }
      lines.push(
        `Outer HTML${data.html.length < data.htmlChars ? ` (first ${data.html.length} of ${data.htmlChars} chars; pass "maxChars" to see more)` : ''}:`,
        '```html',
        data.html,
        '```',
      );
      return lines;
    }
    case 'accessibility':
      return [
        head,
        '',
        `${data.shown} of ${data.nodes} node(s)${data.shown < data.nodes ? '; pass "selector" for a subtree or raise "maxNodes"' : ''}.`,
        '```text',
        data.text || '(empty tree)',
        '```',
      ];
    case 'storage': {
      const lines = [
        head,
        '',
        `Origin ${data.origin} · ${data.masked ? 'cookie values and secret-looking values are masked' : 'masking is off for this site'}.`,
      ];
      const count = (k: keyof typeof data.totals, shown: number) =>
        data.totals[k] !== undefined && data.totals[k]! > shown
          ? ` (${shown} of ${data.totals[k]})`
          : ` (${shown})`;
      if (data.cookies) {
        lines.push(`Cookies${count('cookies', data.cookies.length)}:`);
        for (const c of data.cookies) {
          const exp =
            c.expires < 0 ? 'session' : new Date(c.expires * 1000).toISOString().slice(0, 19) + 'Z';
          lines.push(
            `  ${c.name}=${oneLine(c.value, 200)} · ${c.domain}${c.path} · expires ${exp}${c.httpOnly ? ' · HttpOnly' : ''}${c.secure ? ' · Secure' : ''}${c.sameSite ? ` · SameSite=${c.sameSite}` : ''}`,
          );
        }
      }
      for (const kind of ['local', 'session'] as const) {
        const items = data[kind];
        if (!items) continue;
        lines.push(
          `${kind === 'local' ? 'localStorage' : 'sessionStorage'}${count(kind, items.length)}:`,
        );
        for (const it of items) {
          lines.push(
            `  ${oneLine(it.key, 120)} = ${oneLine(it.value, 220)}${it.chars > 200 ? ` (${it.chars} chars)` : ''}`,
          );
        }
      }
      if (data.indexeddb) {
        lines.push(
          `IndexedDB databases${count('indexeddb', data.indexeddb.length)}: ${data.indexeddb.join(', ') || '(none)'}`,
        );
      }
      for (const [k, v] of Object.entries(data.errors ?? {}))
        lines.push(`${k}: could not read (${oneLine(v, 200)})`);
      return lines;
    }
    case 'screenshot':
      return [
        head,
        '',
        `${data.mode} screenshot, ${data.width}x${data.height} CSS px${data.clipped ? ' (page cut at the full-page height limit)' : ''}.`,
      ];
    case 'trace':
    case 'heap':
    case 'coverage':
      return [head, '', ...formatPerfData(data)];
    case 'flow_internal':
    case 'chrome_access':
    case 'chrome_access_done':
    case 'chrome_connect':
    case 'probe':
    case 'open_file':
      return [head];
    default:
      return [head, '', data.summary];
  }
}

export function errorMarkdown(
  op: string,
  r: Extract<DevtoolsResult, { ok: false }>,
  surface: DevtoolsSurface = DEBUG_BROWSER_SURFACE,
): string {
  return [
    `## ${surface.title}: ${op} failed${tabLabel(r.tab ?? null)}`,
    '',
    `${r.error} (${r.code})`,
  ].join('\n');
}

/** The debug browser's observation trailer. */
export function trailer(tab: DevtoolsTabInfo | null): string[] {
  return DEBUG_BROWSER_SURFACE.trailer(tab);
}

/** A one-line count summary for the audit log: never content. */
function auditDetail(data: DevtoolsOkData): string {
  switch (data.op) {
    case 'tabs':
      return `tabs=${data.tabs.length}`;
    case 'console':
    case 'errors':
    case 'network':
      return `shown=${data.records.filter((r) => r.kind !== 'marker').length} total=${data.total} dropped=${data.dropped}`;
    case 'network_detail':
      return `request=${data.record.id} body=${data.body?.status ?? 'none'}`;
    case 'dom':
      return `matches=${data.matches}`;
    case 'accessibility':
      return `nodes=${data.shown}/${data.nodes}`;
    case 'storage':
      return Object.entries(data.totals)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ');
    case 'screenshot':
      return `${data.mode} ${data.width}x${data.height}`;
    case 'trace':
    case 'heap':
    case 'coverage':
      return perfAuditDetail(data);
    default:
      return '';
  }
}

export function finish(markdown: string): string {
  return (
    clipUtf8StringToMaxBytes(markdown, DEVTOOLS_OBSERVATION_MAX_BYTES) +
    (Buffer.byteLength(markdown, 'utf8') > DEVTOOLS_OBSERVATION_MAX_BYTES
      ? '\n\n[observation cut at the size limit; narrow the request]'
      : '')
  );
}

/**
 * Run one `devtools` action for a session. Never throws for expected states;
 * they come back as hostExit 1 (the op failed) or 2 (not available) with guidance.
 */
export async function runDevtoolsReActStep(
  sessionId: string,
  action: DevtoolsAction,
  deps: DevtoolsStepDeps,
): Promise<DevtoolsStepOutcome> {
  const audit = deps.audit ?? logBrowserToolAudit;
  const surface = deps.surface ?? DEBUG_BROWSER_SURFACE;
  const op = action.op;
  const auditOp = `${surface.tool}:${op}`;
  const done = (
    out: DevtoolsStepOutcome,
    detail: string,
    url: string | null,
  ): DevtoolsStepOutcome => {
    audit({
      chatSessionId: sessionId,
      op: auditOp,
      ok: out.hostExit === 0,
      hostExit: out.hostExit,
      detail,
      ...(url ? { urlSnippet: originOf(url) ?? undefined } : {}),
    });
    return out;
  };
  if (isDevtoolsFlowOp(op) && surface === DEBUG_BROWSER_SURFACE) {
    // Listing, showing, editing and exporting read files; only a run needs the window.
    const out = await runDevtoolsFlowStep(sessionId, action as DevtoolsFlowAction, {
      ...deps,
      ...deps.flows,
    });
    return done(out, `flow ${out.hostDetail}`, null);
  }
  if (!deps.context) {
    return done(
      { markdown: DEVTOOLS_NOT_HERE_MARKDOWN, hostExit: 2, hostDetail: 'devtools_not_here' },
      'not_here',
      null,
    );
  }
  if (isDevtoolsDebuggerOp(op)) {
    if (surface !== DEBUG_BROWSER_SURFACE) {
      return done(
        {
          markdown: desktopOnlyOpMessage(surface.tool, op),
          hostExit: 1,
          hostDetail: 'desktop_only',
        },
        'desktop_only',
        null,
      );
    }
    return runDevtoolsDebuggerStep(sessionId, action as DevtoolsDebuggerAction, deps);
  }
  if (isDevtoolsControlOp(op)) {
    // Driving a page is the desktop debug browser's alone.
    if (surface !== DEBUG_BROWSER_SURFACE) {
      return done(
        {
          markdown: desktopOnlyOpMessage(surface.tool, op),
          hostExit: 1,
          hostDetail: 'desktop_only',
        },
        'desktop_only',
        null,
      );
    }
    return runDevtoolsControlStep(sessionId, action as DevtoolsControlAction, deps);
  }
  const { drive } = deps.context;
  // One read of the policy per op: every site check below uses it. It is
  // read again after an approval wait, which can last hours.
  const withDocuments = (snap: DevtoolsSiteSnapshot): SitePolicy =>
    deps.documents ? { ...snap, documents: deps.documents } : snap;
  let policy = withDocuments(deps.sitePolicy ? await deps.sitePolicy.snapshot() : NO_SITE_POLICY);

  // Cancelling reads nothing, so it needs no tab and no policy check.
  if ((action.op === 'trace' || action.op === 'coverage') && action.mode === 'cancel') {
    const r = await drive(sessionId, action, { timeoutMs: 60_000 });
    if (!r.ok) {
      return done(
        {
          markdown: errorMarkdown(op, r),
          hostExit: r.code === 'no_window' ? 2 : 1,
          hostDetail: r.code,
        },
        r.code,
        null,
      );
    }
    return done(
      {
        markdown: finish(formatDevtoolsData(action, null, r.data).join('\n')),
        hostExit: 0,
        hostDetail: op,
      },
      auditDetail(r.data),
      null,
    );
  }

  if (op === 'tabs') {
    const r = await drive(sessionId, action);
    if (!r.ok) {
      return done(
        {
          markdown: errorMarkdown(op, r, surface),
          hostExit: r.code === 'no_window' ? 2 : 1,
          hostDetail: r.code,
        },
        r.code,
        null,
      );
    }
    // A tab on a refused site shows only its host, not its title or path.
    const data =
      r.data.op === 'tabs'
        ? {
            ...r.data,
            tabs: r.data.tabs.map((t) => {
              const refusal = tabRefusal(t, policy);
              return refusal
                ? {
                    ...t,
                    url:
                      refusal.reason === 'unknown_origin'
                        ? refusal.site
                        : `https://${refusal.site}/`,
                    title:
                      refusal.reason === 'blocked'
                        ? '(blocked site)'
                        : refusal.reason === 'unknown_origin'
                          ? '(page with no identifiable site)'
                          : '(not readable here)',
                  }
                : t;
            }),
          }
        : r.data;
    return done(
      {
        markdown: finish(formatDevtoolsData(action, r.tab, data, surface).join('\n')),
        hostExit: 0,
        hostDetail: 'tabs',
      },
      auditDetail(r.data),
      null,
    );
  }

  // Find the tab the op will read, to apply the site policy before reading it.
  const listed = await drive(sessionId, { op: 'tabs' });
  if (!listed.ok) {
    return done(
      {
        markdown: errorMarkdown(op, listed, surface),
        hostExit: listed.code === 'no_window' ? 2 : 1,
        hostDetail: listed.code,
      },
      listed.code,
      null,
    );
  }
  const tabs = listed.data.op === 'tabs' ? listed.data.tabs : [];
  const target =
    action.tab !== undefined ? tabs.find((t) => t.id === action.tab) : tabs.find((t) => t.active);
  if (!target) {
    // Nothing was checked, so nothing is read: a tab that opens before the
    // next request must not be read in its place.
    const error =
      action.tab !== undefined
        ? `No tab ${action.tab}. Open tabs: ${tabs.map((t) => t.id).join(', ') || 'none'}. List them with {"op":"tabs"}.`
        : 'The Browser view has no open tab. Ask the human to open the page in it.';
    return done(
      {
        markdown: errorMarkdown(op, { ok: false, op, code: 'no_tab', error }, surface),
        hostExit: 1,
        hostDetail: 'no_tab',
      },
      'no_tab',
      null,
    );
  }
  const url = target.url;
  // The document's origin, not the URL's: what the read is checked and pinned to.
  const origin = tabSiteOrigin(target);
  // Every read below names the tab that was checked and the origin it was
  // checked for: the active tab may change while an approval waits, and
  // record ids are per tab.
  const pinned: DevtoolsAction = { ...action, tab: target.id };
  const expect = { expectOrigin: origin };

  const refuse = (refusal: SiteRefusal, what: string, at: string) =>
    done(
      {
        markdown: refusalMarkdown(op, what, refusal, surface),
        hostExit: 1,
        hostDetail:
          refusal.reason === 'blocked'
            ? 'blocked_domain'
            : refusal.reason === 'outside_surface'
              ? (deps.documents?.hostDetail ?? 'outside_surface')
              : refusal.reason === 'unknown_origin'
                ? 'unknown_origin'
                : 'hub_policy_unavailable',
        haltRemaining: `devtools ${op} on ${refusal.site} was refused (${refusal.reason})`,
      },
      refusal.reason,
      at,
    );
  const refused = (verdict: Extract<BrowserGateResult, { proceed: false }>, at: string) =>
    done(
      {
        markdown: verdict.markdown,
        hostExit: 1,
        hostDetail: verdict.hostDetail,
        haltRemaining: verdict.halt,
      },
      verdict.hostDetail,
      at,
    );
  /** Approval for a sensitive read on `at`, when the policy asks for one. */
  const approve = async (approvalOp: string, at: string, description: string) => {
    if (!deps.sitePolicy || !originOf(at) || isLoopbackPageUrl(at)) return null;
    const verdict = await deps.sitePolicy.authorize({
      kind: 'read_sensitive',
      action: approvalOp,
      url: at,
      description,
    });
    if (!verdict.proceed) return verdict;
    // Rules may have changed while the human decided; an unreadable policy
    // now refuses everything off loopback.
    policy = withDocuments(await deps.sitePolicy.snapshot());
    return null;
  };
  const tabRefusalNow = () =>
    tabRefusal(target, policy) ??
    (readsChildFrames(action.op) ? framesRefusal(target.frameOrigins, policy) : null);

  // The tab's own site: refused sites refuse every op; storage on an "ask"
  // site needs approval. Bodies are judged by their request below.
  {
    const refusal = tabRefusalNow();
    if (refusal) return refuse(refusal, `Tab ${target.id}`, url);
    if (action.op === 'storage' && origin) {
      const denied = await approve(
        'devtools_storage',
        `${origin}/`,
        `Read cookies and storage of ${origin} in ${surface.place}`,
      );
      if (denied) return refused(denied, url);
      const after = tabRefusalNow();
      if (after) return refuse(after, `Tab ${target.id}`, url);
    }
  }

  if (pinned.op === 'trace' || pinned.op === 'coverage' || pinned.op === 'heap') {
    return runPerfStep(sessionId, pinned, target, deps, {
      policy: () => policy,
      drive,
      expect,
      done,
      refuse,
      refused,
      approve,
    });
  }

  let r: DevtoolsResult;
  if (pinned.op === 'network_detail' && pinned.body !== 'none') {
    // Read the request without its body first, to judge the body by the
    // sites the request involves, then fetch the body of that same request:
    // Electron refuses when its URL changed (a redirect) in between.
    const head = await drive(sessionId, { ...pinned, body: 'none' }, expect);
    if (!head.ok || head.data.op !== 'network_detail') {
      r = head;
    } else {
      const rec = head.data.record;
      const refusal = recordRefusal(rec, policy);
      if (refusal) return refuse(refusal, `Request #${rec.id}`, rec.url);
      const denied = await approve(
        'devtools_body',
        rec.url,
        `Read the ${pinned.body} body of ${pinned.body === 'request' ? 'a request to' : 'a response from'} ${originOf(rec.url)} in ${surface.place}`,
      );
      if (denied) return refused(denied, rec.url);
      // The page and every site the request involves, judged by the policy as it is now.
      const tabAfter = tabRefusalNow();
      if (tabAfter) return refuse(tabAfter, `Tab ${target.id}`, url);
      const recAfter = recordRefusal(rec, policy);
      if (recAfter) return refuse(recAfter, `Request #${rec.id}`, rec.url);
      r = await drive(
        sessionId,
        { ...pinned, id: rec.id },
        { ...expect, expectRequestUrl: rec.url },
      );
      if (r.ok && r.data.op === 'network_detail' && r.data.record.url !== rec.url) {
        r = {
          ok: false,
          op,
          code: 'tab_changed',
          error: 'The request changed while its body was being approved. Run the op again.',
          tab: r.tab,
        };
      }
    }
  } else {
    r = await drive(sessionId, pinned, expect);
  }
  // A result for another op than the one asked for is not trusted.
  if (r.ok && r.data.op !== action.op) {
    r = { ok: false, op, code: 'failed', error: 'The browser answered a different op.' };
  }
  if (r.ok && readsChildFrames(r.data.op)) {
    // Frames loaded while the read ran are judged as they were at its end.
    const refusal = framesRefusal(r.tab?.frameOrigins, policy);
    if (refusal) return refuse(refusal, `A frame in tab ${r.tab?.id ?? ''}`, url);
  }
  if (r.ok && r.data.op === 'network_detail') {
    const refusal = recordRefusal(r.data.record, policy);
    if (refusal) return refuse(refusal, `Request #${r.data.record.id}`, r.data.record.url);
  }
  let withheld = 0;
  if (r.ok && (r.data.op === 'console' || r.data.op === 'errors' || r.data.op === 'network')) {
    // Buffers keep records across navigations: a record made on a refused
    // site stays out even after the tab moved to an allowed one.
    const kept = r.data.records.filter((rec) => !recordRefusal(rec, policy));
    withheld = r.data.records.length - kept.length;
    r = { ...r, data: { ...r.data, records: kept } as DevtoolsOkData };
  }
  if (!r.ok) {
    return done(
      {
        markdown: errorMarkdown(op, r, surface),
        hostExit: r.code === 'no_window' ? 2 : 1,
        hostDetail: r.code,
      },
      r.code,
      r.tab?.url ?? url ?? null,
    );
  }
  const lines = formatDevtoolsData(action, r.tab, r.data, surface);
  if (withheld) {
    lines.splice(
      3,
      0,
      policy.unavailable
        ? `${withheld} record(s) from sites other than localhost were withheld: the site policy could not be checked (${policy.unavailable}).`
        : deps.documents
          ? deps.documents.withheldNote(withheld)
          : `${withheld} record(s) made on sites the human's browser profile blocks were withheld.`,
    );
  }
  if (r.data.op === 'screenshot') {
    const shot = r.data;
    if (deps.saveScreenshot) lines.push(...deps.saveScreenshot(shot.imageBase64, shot.mime));
    lines.push(
      '',
      `Visible text${shot.textChars > shot.text.length ? ` (first ${shot.text.length} of ${shot.textChars} chars)` : ''}:`,
      '```text',
      shot.text || '(no visible text: the page may be blank)',
      '```',
    );
  }
  lines.push(...surface.trailer(r.tab));
  return done(
    { markdown: finish(lines.join('\n')), hostExit: 0, hostDetail: op },
    auditDetail(r.data),
    r.tab?.url ?? null,
  );
}

type PerfAction = Extract<DevtoolsAction, { op: 'trace' | 'coverage' | 'heap' }>;

/** The capture file a result carries, if any. */
function captureFileOf(data: DevtoolsPerfData): DevtoolsCaptureFile | null {
  if (data.op === 'heap') return data.file;
  return data.op === 'trace' && data.state === 'done' ? data.file : null;
}

/** Where this session's traces and snapshots are stored, or null when nowhere. */
function artifactUploader(
  sessionId: string,
  deps: DevtoolsStepDeps,
): DevtoolsArtifactUpload | null {
  if (deps.uploadArtifact !== undefined) return deps.uploadArtifact;
  const ctx = deps.context;
  if (deps.runsForHub) {
    const hubUrl = ctx?.hubUrlOf?.(sessionId);
    return hubUrl ? hubArtifactUpload(hubUrl, sessionId, deps.agentId ?? null) : null;
  }
  const save = ctx?.saveArtifact;
  return save ? (input) => save(sessionId, { ...input, createdBy: deps.agentId ?? null }) : null;
}

const WITHHELD = '(withheld: a site the policy does not let the agent read)';

export function withholdRefusedText<T>(value: T, policy: SitePolicy): { value: T; count: number } {
  let count = 0;
  // The same reader the raw capture files go through, so a site the file
  // check refuses is refused here too, in every form.
  const applies = policy.applies || !!policy.unavailable;
  const refused = (text: string) => {
    if (!/\\?\/\\?\//.test(text)) return false;
    const { origins, complete } = originsInText(text);
    if (!complete && applies) return true;
    for (const o of origins) if (siteRefusal(o, policy)) return true;
    return false;
  };
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      if (!refused(v)) return v;
      count++;
      return WITHHELD;
    }
    if (depth > 12 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
    return out;
  };
  return { value: walk(value, 0) as T, count };
}

/**
 * A trace, heap snapshot or coverage run. Its policy: a navigation target is
 * checked like the tab; a heap snapshot is a sensitive read (approval on an
 * `ask` site); the result is judged again by every page the tab showed while
 * recording and by its frames at the end, since a run around a load leaves
 * the tab on a page the first check never saw. A refused result is discarded
 * with its file. Requests, script URLs and files of refused sites inside an
 * allowed result are withheld.
 */
async function runPerfStep(
  sessionId: string,
  action: PerfAction,
  target: DevtoolsTabInfo,
  deps: DevtoolsStepDeps,
  h: {
    /** The policy as last read (an approval wait reads it again). */
    policy: () => SitePolicy;
    drive: DevtoolsDriveFn;
    expect: { expectOrigin: string | null };
    done: (out: DevtoolsStepOutcome, detail: string, url: string | null) => DevtoolsStepOutcome;
    refuse: (refusal: SiteRefusal, what: string, at: string) => DevtoolsStepOutcome;
    refused: (
      verdict: Extract<BrowserGateResult, { proceed: false }>,
      at: string,
    ) => DevtoolsStepOutcome;
    approve: (
      approvalOp: string,
      at: string,
      description: string,
    ) => Promise<Extract<BrowserGateResult, { proceed: false }> | null>;
  },
): Promise<DevtoolsStepOutcome> {
  const op = action.op;
  const origin = tabSiteOrigin(target);
  if (action.op !== 'heap' && action.mode === 'navigate' && action.url) {
    const refusal = siteRefusal(action.url, h.policy());
    if (refusal)
      return h.refuse(refusal, `Loading ${originOf(action.url) ?? action.url}`, action.url);
  }
  // A heap snapshot holds the memory of every document in the tab's
  // renderer, frames included: each document's site is authorized, and the
  // snapshot is published only if the tab still has no other documents.
  let heapSites: Set<string> | null = null;
  if (action.op === 'heap') {
    const before = framesRefusal(target.frameOrigins, h.policy());
    if (before) return h.refuse(before, `A frame in tab ${target.id}`, target.url);
    heapSites = new Set(
      [origin, ...(target.frameOrigins ?? [])]
        .map((o) => webOriginOf(o ?? ''))
        .filter((o): o is string => !!o),
    );
    for (const site of heapSites) {
      const denied = await h.approve(
        'devtools_heap',
        `${site}/`,
        `Take a heap snapshot of a page with ${site} in the debug browser (it holds whatever the page keeps in memory)`,
      );
      if (denied) return h.refused(denied, target.url);
    }
    const after = tabRefusal(target, h.policy()) ?? framesRefusal(target.frameOrigins, h.policy());
    if (after) return h.refuse(after, `Tab ${target.id}`, target.url);
  }
  const policy = h.policy();
  let r = await h.drive(sessionId, action, {
    ...h.expect,
    timeoutMs: DEVTOOLS_PERF_TIMEOUT_MS[op],
  });
  if (r.ok && r.data.op !== op) {
    r = { ok: false, op, code: 'failed', error: 'The browser answered a different op.' };
  }
  if (!r.ok) {
    return h.done(
      {
        markdown: errorMarkdown(op, r),
        hostExit: r.code === 'no_window' ? 2 : 1,
        hostDetail: r.code,
      },
      r.code,
      r.tab?.url ?? target.url,
    );
  }
  let data = r.data as DevtoolsPerfData;
  const tab = r.tab;
  if (data.op === 'heap' && heapSites && (policy.applies || policy.unavailable)) {
    // A document that appeared while the snapshot was taken was never authorized.
    const now = [tab ? tabSiteOrigin(tab) : null, ...(tab?.frameOrigins ?? [null])];
    const unapproved = now.find((o) => {
      const site = webOriginOf(o ?? '');
      return !site || (!heapSites!.has(site) && !isLoopbackPageUrl(site));
    });
    if (unapproved !== undefined) {
      await discardDevtoolsCapture(data.file);
      return h.refuse(
        {
          site: webOriginOf(unapproved ?? '') ?? 'a frame that could not be read',
          reason: 'unknown_origin',
        },
        `The heap snapshot (a document it was not approved for)`,
        tab?.url ?? target.url,
      );
    }
  }
  const hasContent = data.op === 'heap' || data.state === 'done';
  if (hasContent) {
    const run = data.op !== 'heap' && data.state === 'done' ? data : null;
    // Provenance that could not be kept whole fails closed while a policy applies.
    const incomplete: SiteRefusal | null =
      run && !run.provenanceComplete && (policy.applies || !!policy.unavailable)
        ? { site: 'documents that could not all be tracked', reason: 'unknown_origin' }
        : null;
    const refusal =
      (tab ? (tabRefusal(tab, policy) ?? framesRefusal(tab.frameOrigins, policy)) : null) ??
      incomplete ??
      (run?.documents ?? [])
        .map((u) => siteRefusal(u, policy))
        .find((x): x is SiteRefusal => !!x) ??
      null;
    if (refusal) {
      await discardDevtoolsCapture(captureFileOf(data));
      return h.refuse(refusal, `The ${op} result`, tab?.url ?? target.url);
    }
  }
  // Inside an allowed result, parts that name a refused site are withheld.
  let withheld = 0;
  const allowed = (u: string | null | undefined) => {
    if (!u || !siteRefusal(u, policy)) return true;
    withheld++;
    return false;
  };
  if (data.op === 'trace' && data.state === 'done') {
    const keep = (list: NetworkRecord[]) =>
      list.filter((rec) => {
        if (!recordRefusal(rec, policy)) return true;
        withheld++;
        return false;
      });
    data = {
      ...data,
      requests: {
        ...data.requests,
        slowest: keep(data.requests.slowest),
        largest: keep(data.requests.largest),
      },
    };
  } else if (data.op === 'coverage' && data.state === 'done') {
    data = {
      ...data,
      summary: { ...data.summary, files: data.summary.files.filter((f) => allowed(f.url)) },
    };
  }
  // Then every string the summary will print (URLs, element labels with an
  // image's src, function locations, heap constructor names and retainer
  // paths): one that names a refused site is replaced as a whole.
  if (data.op === 'heap' || data.state === 'done') {
    const redacted = withholdRefusedText(data.summary, policy);
    withheld += redacted.count;
    data = { ...data, summary: redacted.value } as DevtoolsPerfData;
  }
  if (data.op === 'heap' && data.compare) {
    const redacted = withholdRefusedText(data.compare, policy);
    withheld += redacted.count;
    data = { ...data, compare: redacted.value };
  }
  const head = `## Devtools: ${op}${data.op !== 'heap' && data.state === 'started' ? ' started' : ''}${tabLabel(tab)}`;
  const lines = [
    head,
    '',
    ...formatPerfData(data, {
      localFileFor: (u) => worktreeFileForUrl(u, deps.worktreeRoot),
    }),
  ];
  if (withheld) {
    lines.push(
      `${withheld} item(s) from sites the policy does not let the agent read were withheld${policy.unavailable ? ` (the site policy could not be read: ${policy.unavailable}; only localhost is shown)` : ''}.`,
    );
  }
  let file = captureFileOf(data);
  if (file && (policy.applies || policy.unavailable)) {
    // The raw file holds more than the summary (other frames, other tabs'
    // processes in a trace, strings in a heap): every site it names is
    // judged, and a file naming a refused site is not published.
    const scan = await captureFileOrigins(file.path);
    const refusedSites = new Set<string>();
    for (const o of scan.origins) {
      const r = siteRefusal(o, policy);
      if (r) refusedSites.add(r.site);
    }
    if (refusedSites.size || !scan.complete) {
      await discardDevtoolsCapture(file);
      lines.push(
        `${op === 'heap' ? 'Heap snapshot' : 'Trace'} file: not saved, because it ${
          refusedSites.size
            ? `names ${refusedSites.size} site(s) the policy does not let the agent read (a trace records every tab of the browser)`
            : 'could not be checked in full'
        }. The summary above is filtered.`,
      );
      file = null;
    }
  }
  if (file) {
    lines.push(
      ...(await saveDevtoolsCapture(
        file,
        op === 'heap' ? 'heap' : 'trace',
        artifactUploader(sessionId, deps),
      )),
    );
  }
  const dig = perfDigFurther(data);
  if (dig) lines.push(dig);
  lines.push(...(deps.surface ?? DEBUG_BROWSER_SURFACE).trailer(tab));
  return h.done(
    { markdown: finish(lines.join('\n')), hostExit: 0, hostDetail: op },
    perfAuditDetail(data),
    tab?.url ?? target.url,
  );
}

/**
 * The session's turn ended: stop and discard any trace or coverage it left
 * running in the debug browser. Never throws.
 */
export async function endDevtoolsTurn(
  sessionId: string,
  ctx: DevtoolsContext | null = current,
): Promise<void> {
  if (!ctx) return;
  try {
    await ctx.drive(sessionId, { op: 'end_turn' }, { timeoutMs: 60_000 });
  } catch {
    // the desktop app is gone; its runs went with it
  }
}
