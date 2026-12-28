/**
 * Run kickoff for QA plans: which tool the QA agent drives the target with,
 * and the seed message that opens a run's QA session.
 *
 * The `browser` tool's egress policy refuses loopback and private targets.
 * The `preview` tool reaches them, but only by driving one session's preview,
 * and a run's QA session has none of its own. So `resolveQaTarget` is the one
 * place that decides: a public URL goes to `browser`; anything else goes to
 * `preview` only when it identifies exactly one project session whose preview
 * serves it, and is otherwise unreachable. Never guess: a wrong match would
 * test a different application and could record passing results for it.
 *
 * What counts as identifying a session:
 *   - a preview subdomain or this Hub's preview proxy path names it. A
 *     port-prefixed subdomain or `/p/<port>` sub-mount must name the port
 *     the preview tool drives (the session's primary endpoint);
 *   - a loopback alias (localhost, 127/8, ::1, 0.0.0.0) on the host port an
 *     active preview is bound to, since previews bind ports on the Hub host;
 *   - any other host only when its origin equals an active preview's URL origin.
 * Two or more sessions matching is ambiguous and refused.
 *
 * A Finalize QA environment is never matched by URL here. The server names it
 * when it launches the run (`launchQaRun`'s `environmentId`), and the seed
 * then ignores the plan's own target URL.
 */
import { qaCaseScreenLabel } from '../shared/utils/qaScreenSize.js';
import { isLoopbackHost } from './loopback-host.js';
import { buildQaEnvironmentsBlock, type QaEnvironmentView } from './qa-environments.js';
import { matchPreviewProxyPath } from './preview-auth.js';
import { parsePreviewSubdomainHost } from './preview/preview-subdomain-host.js';
import type { Project, QaCaseRow, QaPlanRow, QaRunRow, Stmts } from './types.js';

/** A running or starting preview, as the dev-server runtime lists it. */
export interface QaActivePreview {
  session_id: string;
  status: string;
  port: number;
  url: string;
}

export type QaTargetResolution =
  | { tool: 'browser'; reason: string }
  | {
      tool: 'preview';
      reason: string;
      previewSessionId: string;
      /**
       * Where the target lives inside that preview, as a `navigate` route:
       * path, query, and fragment (hash-routed apps keep their screen).
       */
      route: string;
    }
  | { tool: 'unreachable'; reason: string };

/** How a run reaches its target: by URL, or a Finalize QA environment it is bound to. */
export type QaRunRouting =
  | Exclude<QaTargetResolution, { tool: 'unreachable' }>
  | { tool: 'environment'; headSha: string };

export interface QaTargetContext {
  previewSubdomainBase?: string | null;
  /** This Hub's public URL; its origin is the only one a proxy path counts on. */
  hubPublicUrl?: string | null;
  activePreviews?: readonly QaActivePreview[];
  /** Whether a session id is a live session of the plan's project. */
  isProjectSession: (sessionId: string) => boolean;
  /**
   * Internal port of the primary endpoint of the session's active preview,
   * or null when none is running. The preview tool only ever drives that
   * endpoint, so a target naming another port of the session is refused.
   */
  primaryInternalPort?: (sessionId: string) => number | null;
}

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateIpv6(host: string): boolean {
  const h = host.replace(/^\[/, '').replace(/\]$/, '');
  if (!h.includes(':')) return false;
  return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h);
}

/** Hostnames that only resolve on a local network (`.local`, single-label, …). */
function isLocalName(host: string): boolean {
  if (host.includes(':')) return false;
  if (!host.includes('.')) return true;
  return /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

function originOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function effectivePort(url: URL): string {
  return url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '');
}

/** Proxy mount: optional `/p/<internalPort>` sub-mount, then the in-app path. */
const PREVIEW_PROXY_MOUNT_RE = /^\/api\/sessions\/[^/]+\/preview\/proxy(?:\/p\/(\d+))?(\/.*)?$/;

const isActive = (p: QaActivePreview) => p.status === 'ready' || p.status === 'starting';

/** Pick the tool, and for `preview` the session, for a plan's target URL. Pure. */
export function resolveQaTarget(targetUrl: string, ctx: QaTargetContext): QaTargetResolution {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return { tool: 'browser', reason: 'the target is not a parseable URL' };
  }
  const host = url.hostname.toLowerCase();
  const unreachable = (why: string): QaTargetResolution => ({
    tool: 'unreachable',
    reason: `${targetUrl} ${why}. Start the preview of the session that hosts it, or target a public URL.`,
  });
  const tail = `${url.search}${url.hash}`;
  const appRoute = `${url.pathname || '/'}${tail}`;

  // Every preview match is an endpoint: a session plus the internal port the
  // target addresses (null = the primary endpoint). `accept` is the single
  // check that the endpoint is the one the preview tool will drive.
  const accept = (
    sessionId: string,
    internalPort: number | null,
    route: string,
    reason: string,
  ): QaTargetResolution => {
    if (!ctx.isProjectSession(sessionId)) {
      return unreachable('is a session preview outside this project');
    }
    if (internalPort !== null) {
      const primary = ctx.primaryInternalPort?.(sessionId) ?? null;
      if (primary === null) {
        return unreachable(
          `addresses port ${internalPort} of session ${sessionId}'s preview, which is not running, so the port cannot be checked`,
        );
      }
      if (primary !== internalPort) {
        return unreachable(
          `addresses port ${internalPort} of session ${sessionId}'s preview, but the preview tool drives its primary port ${primary}`,
        );
      }
    }
    return { tool: 'preview', reason, previewSessionId: sessionId, route };
  };
  const SESSION_PREVIEW = 'the target is an Agent Hub session preview';

  const sub = parsePreviewSubdomainHost(url.host, ctx.previewSubdomainBase);
  if (sub) return accept(sub.sessionId, sub.internalPort, appRoute, SESSION_PREVIEW);
  const hubOrigin = originOf(ctx.hubPublicUrl);
  if (hubOrigin !== null && url.origin === hubOrigin) {
    const proxied = matchPreviewProxyPath(url.pathname);
    if (proxied) {
      // `/preview/proxy/p/<internalPort>/…` addresses an extra port; the app
      // path is whatever follows the mount.
      const m = url.pathname.match(PREVIEW_PROXY_MOUNT_RE);
      const subPort = m?.[1] ? Number(m[1]) : null;
      if (subPort !== null && !(Number.isInteger(subPort) && subPort >= 1 && subPort <= 65535)) {
        return unreachable('names an invalid preview port');
      }
      const inApp = m?.[2] || '/';
      return accept(proxied, subPort, `${inApp}${tail}`, SESSION_PREVIEW);
    }
  }

  const loopback = isLoopbackHost(host);
  if (!loopback && !isPrivateIpv4(host) && !isPrivateIpv6(host) && !isLocalName(host)) {
    return { tool: 'browser', reason: 'the target is a public URL' };
  }

  // Active preview rows describe each session's primary endpoint (host port
  // and client URL), so a match here is already the endpoint the tool drives.
  const port = effectivePort(url);
  const sessions = new Set(
    (ctx.activePreviews ?? [])
      .filter(isActive)
      .filter((p) =>
        loopback
          ? (port !== '' && String(p.port) === port) || originOf(p.url) === url.origin
          : originOf(p.url) === url.origin,
      )
      .map((p) => p.session_id)
      .filter((id) => ctx.isProjectSession(id)),
  );
  if (sessions.size > 1) {
    return unreachable(`matches the previews of ${sessions.size} sessions, so it is ambiguous`);
  }
  const [only] = sessions;
  if (!only) return unreachable('is not served by any running session preview in this project');
  return accept(
    only,
    null,
    appRoute,
    loopback
      ? 'the target is a loopback host'
      : 'the target is a private-network host served by a session preview',
  );
}

type SeedCase = Pick<QaCaseRow, 'id' | 'title' | 'steps' | 'expected'> &
  Partial<Pick<QaCaseRow, 'screen_size'>>;

/** Only when a case needs it, so other runs read as before. */
function screenRule(cases: readonly SeedCase[]): string[] {
  if (!cases.some((c) => qaCaseScreenLabel(c.screen_size))) return [];
  return [
    '### Screen sizes',
    '',
    "Some cases name a screen. The host sets it: every `browser` or `preview` step runs at the size of the first case that has no result yet, and cases without a screen run at the browser's own size. On tablet and phone screens a click is a finger touch. So finish and post each case before you start the next, in the order above. A result for a case tested out of turn at another size is refused (`409`, code `wrong_screen_size`). When the size changes, the open page is loaded again.",
    '',
  ];
}

function caseBlock(c: SeedCase, n: number): string {
  const screen = qaCaseScreenLabel(c.screen_size);
  return [
    `#### ${n}. ${c.title}`,
    '',
    `- **Case id:** \`${c.id}\``,
    ...(screen ? [`- **Screen:** ${screen}`] : []),
    `- **Steps:**`,
    '',
    c.steps.trim() || '_No steps written. Work them out from the title and say so in notes._',
    '',
    `- **Expected:** ${c.expected.trim() || '_Not written. Record what you observe._'}`,
  ].join('\n');
}

function scopeLine(run: Pick<QaRunRow, 'scope'>, count: number): string {
  return run.scope === 'failed_only'
    ? `Scope: **failed_only**. Only the ${count} case(s) below did not pass on their current version last time; the others keep their earlier verdicts.`
    : `Scope: **full**. All ${count} case(s) below.`;
}

export interface QaRunSeedArgs {
  project: Pick<Project, 'id' | 'name'>;
  plan: Pick<QaPlanRow, 'id' | 'title' | 'goal' | 'target_url'>;
  run: Pick<QaRunRow, 'id' | 'iteration' | 'scope'>;
  /** In-scope cases, in run order. */
  cases: SeedCase[];
  routing: QaRunRouting;
  /** The QA environments whose accounts this run may use (server notes + test accounts). */
  environments?: readonly QaEnvironmentView[];
  /** Extra run-specific instructions, placed before "What to do". */
  note?: string;
  /** Extra lines under a case, by case id. Environment runs only. */
  caseNotes?: ReadonlyMap<string, string>;
}

const NO_ENVIRONMENT_ACCOUNTS =
  "No test accounts are defined for this environment. If the app asks for a login, use one the app shows on its own sign-in page or one given in the environment's notes. Accounts of deployed servers do not work here. If you cannot sign in, mark the cases that need it `blocked` and say so.";

/** How to report sign-ins, and what to do when an account is refused. */
function signInRules(planId: string, runId: string): string[] {
  const login = `qa.sh login ${planId} ${runId} --account <accountId>`;
  const post = `qa.sh result post ${planId} ${runId} --case <caseId> --verdict blocked`;
  return [
    'Use the account a case names, or one whose label or notes fit the role it needs. Without either, use the main account.',
    '',
    `- **Report every account you try**, once, right after you tried it: \`${login} --result signed_in|refused|broken --message "<word for word what the page showed>"\`. A refused account is reported to the people who look after the accounts, also when you then go on with another one.`,
    '- **`refused`**: the app answered and did not accept the username or password, whatever words it uses ("user not found", "invalid credentials"). Sign in with another account that can do the same job and go on with the case. Only when none works, post the case and name every account that could do it, each with its own `--account`. One is enough when no other has the role; leave out accounts that cannot do the case:',
    `  \`${post} --blocked-reason login_refused --account <accountId> [--account <accountId>]... --actual "<what you saw>" --screenshot <artifactId>\``,
    '- **`broken`**: the login page does not open, or the sign-in answers with a server error or not at all. The app may still be starting: wait a minute and try again first. If it still does not work, report it and post the case the same way with `--blocked-reason login_broken`. The server decides whether that is a failure of the change.',
    `- **Nobody can sign in:** when the first login of this run is refused, try the main account and up to two others with different roles. If all are refused, stop: not every account has to be tried. Post one case and add \`--all-remaining\`, which records every other case the same way and ends the run.`,
    '- The server checks that each of them was reported as refused in this run. When one was `broken` instead, it records the case as a broken login. `login_changed` means that somebody corrected the account meanwhile: read its username again with `qa.sh env list` and sign in with it.',
    '- A refused login is never a `fail` and never `missing_test_data`.',
  ];
}

function buildEnvironmentRunSeed(args: QaRunSeedArgs, headSha: string): string {
  const { project, plan, run, cases } = args;
  const environments = args.environments ?? [];
  const envBlock = buildQaEnvironmentsBlock(environments, null);
  const hasAccounts = environments.some((e) => e.accounts.length > 0);
  return [
    `[QA run #${run.iteration}] ${plan.title}`,
    '',
    `Execute run \`${run.id}\` (iteration ${run.iteration}) of approved QA plan \`${plan.id}\` in project \`${project.id}\`.`,
    '',
    `- **Commit under test:** \`${headSha}\`. This is a change that has not been merged or deployed yet.`,
    '- **Target:** a disposable environment running exactly that commit, with its own database. It is destroyed after this run, so creating, changing and deleting data in it is fine.',
    `- **Goal:** ${plan.goal.trim() || '_None given._'}`,
    // Never says that a case failed before: a second attempt has to be its own.
    `- Scope: the ${cases.length} case(s) below.`,
    '- **Tool:** the `preview` ReAct tool, which in this session drives that environment and nothing else. Use `navigate` with a route such as `/`, never a full URL. When a case names a full URL, use only its path. When `state` lists `ports`, each one opens at its `path`. `logs` reads the environment log. You cannot start or stop the environment.',
    '- **If the environment goes away**, `preview` says so. Mark every case without a result `blocked` with the reason it gives. Never test another URL instead: a deployed server does not run this commit.',
    '',
    '### Cases',
    '',
    cases
      .map((c, i) => [caseBlock(c, i + 1), args.caseNotes?.get(c.id)].filter(Boolean).join('\n'))
      .join('\n\n'),
    '',
    ...screenRule(cases),
    ...(envBlock ? [envBlock, ''] : []),
    '### Signing in',
    '',
    ...(hasAccounts ? signInRules(plan.id, run.id) : [NO_ENVIRONMENT_ACCOUNTS]),
    '',
    ...(args.note?.trim() ? [args.note.trim(), ''] : []),
    '### What to do',
    '',
    '1. The run is already **running**; do not call `qa.sh run begin`.',
    '2. For each case, in order: follow the steps, take at least one screenshot, upload it with `artifacts.sh put`, then post the verdict before moving on:',
    `   \`qa.sh result post ${plan.id} ${run.id} --case <caseId> --verdict pass|fail|needs_change|blocked --actual "<what you saw>" --screenshot <artifactId>\``,
    '3. A case you could not reach or execute is `blocked`, never `pass`.',
    "4. **Missing test data.** When a case needs records that are not there, first try to create them through the app's own screens, if that is a reasonable part of the test. If the test account cannot create them (history, records of other users, results of background jobs), do not improvise and do not record `fail`. Post the case as `blocked` with this reason and name what is missing: which records, in what state, for which user. The agent that wrote the change is then asked to add them:",
    `   \`qa.sh result post ${plan.id} ${run.id} --case <caseId> --verdict blocked --blocked-reason missing_test_data --missing-data "<which records, in what state, for which user>" --actual "<what you saw>" --screenshot <artifactId>\``,
    `   Use it only for data. A page that should list existing records and does not is a \`fail\`; a tool or environment problem is a plain \`blocked\`${hasAccounts ? ', and a login problem goes as described under "Signing in"' : ', and so is a login problem'}.`,
    '5. Nobody is watching this session, so never wait for a person: no questions, no `agenthub:credential-request` card, no sign-in handoff. The `approval` tool is not needed for anything done inside the environment.',
    '6. For a `fail` or `needs_change`, look at `{"tool":"preview","op":"errors"}` and `{"tool":"preview","op":"network","status":"error"}` and put what matters in `--actual`. It goes back to the agent that wrote the change. No finding cards are filed.',
    '7. The server finishes the run once every case above has a result. Screenshot ids must be artifacts you uploaded in this session; any other id is refused.',
    '',
    'Do not edit code, commit, or touch the plan or its cases.',
  ].join('\n');
}

/** The first user turn of a run's QA session. Pure. */
export function buildQaRunSeed(args: QaRunSeedArgs): string {
  const { project, plan, run, cases, routing } = args;
  if (routing.tool === 'environment') return buildEnvironmentRunSeed(args, routing.headSha);
  const envBlock = buildQaEnvironmentsBlock(args.environments ?? [], plan.target_url);
  const toolLine =
    routing.tool === 'preview'
      ? `Drive the target with the \`preview\` ReAct tool, because ${routing.reason}. The \`browser\` tool's egress policy refuses it. In this session the preview tool drives session \`${routing.previewSessionId}\`'s preview, which serves the target: use \`navigate\` with a route (the target is \`${routing.route}\`), never a full URL. You cannot start or stop that preview; if \`state\` says it is not running, mark the cases \`blocked\` and say the preview was down.`
      : `Drive the target with the \`browser\` ReAct tool, because ${routing.reason} (\`navigate\`, \`click\`, \`type\`, \`press\`, \`screenshot\`, \`read_page\`).`;
  return [
    `[QA run #${run.iteration}] ${plan.title}`,
    '',
    `Execute run \`${run.id}\` (iteration ${run.iteration}) of approved QA plan \`${plan.id}\` in project \`${project.id}\`.`,
    '',
    `- **Target URL:** ${plan.target_url}`,
    `- **Goal:** ${plan.goal.trim() || '_None given._'}`,
    `- ${scopeLine(run, cases.length)}`,
    `- **Tool:** ${toolLine}`,
    '',
    '### Cases',
    '',
    cases.map((c, i) => caseBlock(c, i + 1)).join('\n\n'),
    '',
    ...screenRule(cases),
    ...(envBlock ? [envBlock, ''] : []),
    ...(args.note?.trim() ? [args.note.trim(), ''] : []),
    '### What to do',
    '',
    '1. The run is already **running**; do not call `qa.sh run begin`.',
    '2. For each case, in order: follow the steps, take at least one screenshot, upload it with `artifacts.sh put`, then post the verdict before moving on:',
    `   \`qa.sh result post ${plan.id} ${run.id} --case <caseId> --verdict pass|fail|needs_change|blocked --actual "<what you saw>" --screenshot <artifactId>\``,
    '3. A case you could not reach or execute is `blocked`, never `pass`. For logins use the test accounts under Environments when there are any, otherwise skill credentials or an `agenthub:credential-request` card, and the `approval` tool before any destructive action on the target.',
    '4. Do not file finding cards. When the run finishes the server files one per `fail` / `needs_change` result and assigns it to a dev agent, so make `--actual` specific.',
    '5. The server finishes the run, derives passed / failed, and posts a verdict summary here once every case above has a result. Screenshot ids must be artifacts you uploaded in this session; any other id is refused. Close with one line noting anything the summary cannot show.',
    '',
    'Do not edit code, commit, or touch the plan or its cases.',
  ].join('\n');
}

/**
 * The session whose preview a QA run session drives, or null when
 * `chatSessionId` is not a run session with a preview target.
 */
export function qaRunPreviewOwnerSessionId(
  stmts: Pick<Stmts, 'getQaRunPreviewSessionBySession'>,
  chatSessionId: string,
): string | null {
  try {
    return stmts.getQaRunPreviewSessionBySession.get(chatSessionId)?.preview_session_id ?? null;
  } catch {
    return null;
  }
}

/** Preview start refusal for a QA session driving another session's preview. */
export function qaBorrowedPreviewStartRefusal(ownerSessionId: string): {
  ok: false;
  error: string;
  statusCode: number;
} {
  return {
    ok: false,
    statusCode: 409,
    error: `This QA run drives session ${ownerSessionId}'s preview and cannot start it. Mark the cases blocked; a human starts that preview from its own session.`,
  };
}
