/**
 * Agent-declared approvals: the ReAct op `{tool:'approval', op:'request'}`
 * parks the turn until the session owner answers Allow once, Always allow or
 * Deny, the 24h timeout denies it, or the user stops the turn.
 *
 * Rows persist in `approval_requests` (audit trail, inbox, REST). The wait is
 * in memory: an answer is only meaningful while the turn awaiting it is
 * alive, and a Hub restart kills that turn, so startup cancels leftover
 * pending rows (`cancelOrphanedApprovalRequests`).
 *
 * Always allow saves a rule keyed on (browser profile, domain, action); a
 * later matching request resolves at once without asking. A `require` rule
 * on the same key always asks.
 *
 * Allow for this session (`allow_session`) remembers nothing on disk: later
 * requests in the same session with the same grant key (the action for an
 * agent-declared request, the action and site for a host gate) resolve at
 * once until the session is archived or deleted, or the Hub restarts. Command
 * and Chrome access requests have their own remembering answers and cannot
 * use it.
 */
import { normalizeBrowserLoginDomain } from './browser-login-handoff.js';
import { getBrowserProfile, getOrCreateBrowserProfile } from './browser-profiles-store.js';
import {
  findApprovalRule,
  getApprovalRequest,
  insertApprovalRequest,
  saveApprovalRule,
  saveCommandApprovalRule,
  setApprovalWaiting,
  settleApprovalRequest,
  type ApprovalRequest,
  type ApprovalRule,
} from './approvals-store.js';
import { activeServerProfileKey } from './server-profile-scope.js';
import {
  CHROME_SESSION_APPROVAL_ACTION,
  type ApprovalRememberScope,
} from '../shared/utils/approvals.js';

export const APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const APPROVAL_TARGET_MAX_CHARS = 500;
export const APPROVAL_DETAILS_MAX_CHARS = 2000;
export const APPROVAL_REQUESTED_EVENT = 'approval_requested';
export const APPROVAL_RESOLVED_EVENT = 'approval_resolved';
export const APPROVAL_DECISIONS = ['allow_once', 'always_allow', 'allow_session', 'deny'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export function isApprovalDecision(v: unknown): v is ApprovalDecision {
  return typeof v === 'string' && (APPROVAL_DECISIONS as readonly string[]).includes(v);
}

/** `Send Email` → `send_email`. Null when nothing usable is left. */
export function normalizeApprovalAction(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw
    .trim()
    .toLowerCase()
    .replace(/[\s/]+/g, '_');
  return /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(v) ? v : null;
}

/**
 * The site a request is about: the explicit `domain`, else the host of a
 * `target` that is an http(s) URL. Free-text targets ("email to Bob") have
 * no domain, so no rule can be remembered for them.
 */
export function resolveApprovalDomain(domain: unknown, target: string): string | null {
  if (typeof domain === 'string' && domain.trim()) return normalizeBrowserLoginDomain(domain);
  if (/^https?:\/\//i.test(target.trim())) return normalizeBrowserLoginDomain(target.trim());
  return null;
}

export interface ApprovalContext {
  sessionId: string;
  ownerUserId: string | null;
  agentId: string;
  agentName?: string | null;
  projectId: string | null;
  sessionName?: string | null;
}

export interface ApprovalDeps {
  broadcast?: (data: Record<string, unknown>) => void;
  /** A Stop already landed for this turn. */
  isCancelled?: () => boolean;
  /**
   * The project's always-ask list names this action: saved rules and session
   * grants do not answer it, and its answer is not remembered.
   */
  askKind?: string | null;
  /**
   * The organization the request belongs to, for a project created with the
   * self-running option. It can be answered only there.
   */
  orgId?: string | null;
  timeoutMs?: number;
  now?: () => number;
  /** Called with the pending row before the wait starts. */
  onPending?: (approval: ApprovalRequest) => void;
}

export interface ApprovalReActInput {
  op: string;
  action?: string;
  target?: string;
  details?: string;
  domain?: string;
}

export interface ApprovalStepOutcome {
  markdown: string;
  hostExit: number;
  hostDetail: string;
  approval?: ApprovalRequest;
  /** The session's Hub decided it and a person there allowed it (desktop-run sessions). */
  allowedByHub?: boolean;
}

interface Wake {
  approval: ApprovalRequest;
  rule?: ApprovalRule | null;
  detail?: string;
  /** The session grant was keyed on the site too. */
  sessionGrantHasDomain?: boolean;
}

/** What an `allow_session` answer covers; null when the request cannot offer it. */
export interface SessionGrantScope {
  action: string;
  /** Null: every request of this action in the session. */
  domain: string | null;
}

interface Waiter {
  sessionId: string;
  wake: (w: Wake) => void;
  timer: NodeJS.Timeout;
  sessionGrant: SessionGrantScope | null;
}

const waiters = new Map<string, Waiter>();

/** Told when a request that stored work waits for settles (`always-ask.ts`). */
let onWaitingSettled: (approval: ApprovalRequest) => void = () => {};

export function setWaitingSettledListener(listener: (approval: ApprovalRequest) => void): void {
  onWaitingSettled = listener;
}

interface SessionGrant {
  ownerUserId: string;
  /** Who gave the answer; copied onto every request the grant settles. */
  answeredBy: string | null;
}

/** Session grants by session id, then grant key. */
const sessionGrants = new Map<string, Map<string, SessionGrant>>();

function grantKey(scope: SessionGrantScope): string {
  return `${scope.action}\n${scope.domain ?? ''}`;
}

/** The Allow for this session answer in `sessionId` that covers this request, if any. */
function findSessionGrant(
  sessionId: string,
  ownerUserId: string | null,
  scope: SessionGrantScope,
): SessionGrant | null {
  const grant = sessionGrants.get(sessionId)?.get(grantKey(scope));
  return grant && grant.ownerUserId === ownerUserId ? grant : null;
}

/** End every Allow for this session grant of a session (archived or deleted). */
export function clearSessionApprovalGrants(sessionId: string): void {
  sessionGrants.delete(sessionId);
}

function recordSessionGrant(sessionId: string, scope: SessionGrantScope, grant: SessionGrant) {
  let m = sessionGrants.get(sessionId);
  if (!m) {
    m = new Map();
    sessionGrants.set(sessionId, m);
  }
  m.set(grantKey(scope), grant);
}

/** The session grant an answer to this request would record, while it is waiting. */
function sessionGrantFor(a: ApprovalRequest): SessionGrantScope | null {
  if (a.status !== 'pending' || !a.userId) return null;
  return waiters.get(a.id)?.sessionGrant ?? null;
}

function release(id: string, w: Wake): boolean {
  const waiter = waiters.get(id);
  if (!waiter) return false;
  waiters.delete(id);
  clearTimeout(waiter.timer);
  waiter.wake(w);
  return true;
}

export function hasLiveApprovalWaiter(id: string): boolean {
  return waiters.has(id);
}

/** True while a turn in `sessionId` is parked on an approval the human has not answered. */
export function hasPendingApprovalForSession(sessionId: string): boolean {
  for (const w of waiters.values()) if (w.sessionId === sessionId) return true;
  return false;
}

/** Id of the approval request a turn in `sessionId` is parked on, if any. */
export function pendingApprovalIdForSession(sessionId: string): string | null {
  for (const [id, w] of waiters) if (w.sessionId === sessionId) return id;
  return null;
}

/** Summary for broadcasts, notifications and REST. */
export function serializeApproval(a: ApprovalRequest) {
  return {
    id: a.id,
    sessionId: a.sessionId,
    agentId: a.agentId,
    projectId: a.projectId,
    action: a.action,
    target: a.target,
    domain: a.domain,
    details: a.details,
    commandTool: a.commandTool,
    alwaysAskKind: a.askKind,
    status: a.status,
    resolution: a.resolution,
    ruleId: a.ruleId,
    canRemember: rememberScope(a) !== null,
    rememberScope: rememberScope(a),
    sessionGrant: sessionGrantFor(a),
    requestedAt: a.requestedAt,
    expiresAt: a.expiresAt,
    resolvedAt: a.resolvedAt,
  };
}

/** The Chrome access approval: its remembering answer grants this session only. */
function isChromeSessionApproval(a: Pick<ApprovalRequest, 'action' | 'commandTool'>): boolean {
  return a.action === CHROME_SESSION_APPROVAL_ACTION && !a.commandTool;
}

function rememberScope(a: ApprovalRequest): ApprovalRememberScope | null {
  if (isChromeSessionApproval(a)) return 'session';
  return canRemember(a) ? 'rule' : null;
}

/** Whether Always allow saves a rule for this request. */
function canRemember(a: ApprovalRequest): boolean {
  if (isChromeSessionApproval(a) || a.askKind) return false;
  if (!a.userId || !a.projectId) return false;
  if (a.commandTool) return !!a.commandKey;
  return !!a.domain;
}

/**
 * End one pending wait without an answer, e.g. because the hook process
 * waiting on it went away. Returns false when it already settled.
 */
export function cancelApprovalRequest(id: string, detail: string): boolean {
  if (!waiters.has(id)) return false;
  const settled = settleApprovalRequest(id, { status: 'cancelled', resolution: 'aborted' });
  return release(id, { approval: settled ?? getApprovalRequest(id)!, detail });
}

/**
 * Release the turn parked on a request and leave the request open for stored
 * work, which hears the answer instead. False when nothing was parked on it.
 */
export function unparkApprovalRequest(id: string, waiting: { type: string; ref: string }): boolean {
  if (!waiters.has(id)) return false;
  const kept = setApprovalWaiting(id, waiting);
  return kept ? release(id, { approval: kept }) : false;
}

/** Stop: end every wait in this session without an answer. */
export function abortApprovalsForSession(sessionId: string, detail: string): number {
  let n = 0;
  for (const [id, w] of Array.from(waiters)) {
    if (w.sessionId !== sessionId) continue;
    const settled = settleApprovalRequest(id, { status: 'cancelled', resolution: 'aborted' });
    if (release(id, { approval: settled ?? getApprovalRequest(id)!, detail })) n++;
  }
  return n;
}

export type AnswerApprovalResult =
  | { ok: true; approval: ApprovalRequest; rule: ApprovalRule | null }
  | {
      ok: false;
      code: 'not_found' | 'not_pending' | 'expired' | 'session_grant_unavailable';
      approval?: ApprovalRequest;
    };

/**
 * Apply a human's answer. The caller has already checked the actor may
 * answer this request.
 */
export function answerApprovalRequest(
  id: string,
  decision: ApprovalDecision,
  actorUserId: string | null,
  now: number = Date.now(),
): AnswerApprovalResult {
  const current = getApprovalRequest(id);
  if (!current) return { ok: false, code: 'not_found' };
  if (current.status !== 'pending') return { ok: false, code: 'not_pending', approval: current };
  if (!waiters.has(id) && !current.waiting) {
    // Its turn is gone (restart, other process): nothing would act on it.
    const gone = settleApprovalRequest(id, { status: 'cancelled', resolution: 'aborted' }, now);
    return { ok: false, code: 'not_pending', approval: gone ?? current };
  }
  if (current.expiresAt <= now) {
    const expired = settleApprovalRequest(id, { status: 'denied', resolution: 'timeout' }, now);
    if (expired) {
      release(id, { approval: expired });
      if (expired.waiting) onWaitingSettled(expired);
    }
    return { ok: false, code: 'expired', approval: expired ?? current };
  }

  const grant = decision === 'allow_session' ? sessionGrantFor(current) : null;
  if (decision === 'allow_session' && !grant) {
    return { ok: false, code: 'session_grant_unavailable', approval: current };
  }

  let rule: ApprovalRule | null = null;
  let commandRuleId: string | null = null;
  if (decision === 'always_allow' && canRemember(current) && current.commandTool) {
    commandRuleId = saveCommandApprovalRule({
      userId: current.userId!,
      projectId: current.projectId!,
      tool: current.commandTool,
      ruleKey: current.commandKey!,
      sourceRequestId: current.id,
    }).id;
  } else if (decision === 'always_allow' && canRemember(current)) {
    const profile = getOrCreateBrowserProfile(
      activeServerProfileKey({
        userId: current.userId!,
        agentId: current.agentId,
        projectId: current.projectId!,
      }),
    );
    rule = saveApprovalRule({
      profileId: profile.id,
      userId: current.userId!,
      domain: current.domain!,
      action: current.action,
      sourceRequestId: current.id,
    });
  }
  const settled = settleApprovalRequest(
    id,
    {
      status: decision === 'deny' ? 'denied' : 'allowed',
      // Nothing is remembered for a listed kind, so the record must not say so.
      resolution: current.askKind && decision === 'always_allow' ? 'allow_once' : decision,
      resolvedBy: actorUserId,
      ruleId: rule?.id ?? commandRuleId,
    },
    now,
  );
  if (!settled) {
    return { ok: false, code: 'not_pending', approval: getApprovalRequest(id) ?? current };
  }
  if (grant) {
    recordSessionGrant(current.sessionId, grant, {
      ownerUserId: current.userId!,
      answeredBy: actorUserId,
    });
  }
  release(id, { approval: settled, rule });
  if (settled.waiting) onWaitingSettled(settled);
  return { ok: true, approval: settled, rule };
}

function existingProfileId(ctx: ApprovalContext): string | null {
  if (!ctx.ownerUserId || !ctx.projectId) return null;
  try {
    return (
      getBrowserProfile(
        activeServerProfileKey({
          userId: ctx.ownerUserId,
          agentId: ctx.agentId,
          projectId: ctx.projectId,
        }),
      )?.id ?? null
    );
  } catch {
    return null;
  }
}

function describe(a: Pick<ApprovalRequest, 'action' | 'target'>): string {
  return `\`${a.action}\` on ${a.target}`;
}

function describeGrant(a: Pick<ApprovalRequest, 'action' | 'domain'>, sitewide: boolean): string {
  return sitewide && a.domain ? `\`${a.action}\` on ${a.domain}` : `every \`${a.action}\``;
}

function body(lines: string[]): string {
  return ['## Approval', '', ...lines].join('\n');
}

export function approvalObservation(w: Wake, timeoutMs: number): ApprovalStepOutcome {
  const a = w.approval;
  const what = describe(a);
  if (a.status === 'pending') {
    return {
      markdown: body([`${what} still waits for a person. Do not perform it.`]),
      hostExit: 0,
      hostDetail: 'waiting_for_person',
      approval: a,
    };
  }
  switch (a.resolution) {
    case 'allow_once':
      return {
        markdown: body([
          `The human allowed ${what}. Do exactly that action once. Request approval again for any other irreversible action.`,
        ]),
        hostExit: 0,
        hostDetail: 'allow_once',
        approval: a,
      };
    case 'always_allow':
      return {
        markdown: body([
          w.rule
            ? `The human allowed ${what} and saved a rule: \`${a.action}\` on ${a.domain} is allowed from now on without asking. Go ahead.`
            : `The human allowed ${what}. They chose Always allow, but this request has no site to remember it for, so the next one will ask again. Go ahead with this one.`,
        ]),
        hostExit: 0,
        hostDetail: w.rule ? 'always_allow' : 'always_allow:not_saved',
        approval: a,
      };
    case 'auto_allowed':
      return {
        markdown: body([
          `A saved rule allows \`${a.action}\` on ${a.domain}, so ${what} is approved without asking. Go ahead.`,
        ]),
        hostExit: 0,
        hostDetail: 'auto_allowed',
        approval: a,
      };
    case 'allow_session':
      return {
        markdown: body([
          `The human allowed ${what} and ${describeGrant(a, w.sessionGrantHasDomain === true)} for the rest of this session: later requests for it in this session are approved without asking. Go ahead, and still request approval for any other irreversible action.`,
        ]),
        hostExit: 0,
        hostDetail: 'allow_session',
        approval: a,
      };
    case 'session_allowed':
      return {
        markdown: body([
          `The human allowed ${describeGrant(a, w.sessionGrantHasDomain === true)} for this session, so ${what} is approved without asking. Go ahead.`,
        ]),
        hostExit: 0,
        hostDetail: 'session_allowed',
        approval: a,
      };
    case 'deny':
      return {
        markdown: body([
          `The human denied ${what}. Do not perform it, retry it, or find another way to do it. Tell them in chat what you did not do and continue with anything that does not need it.`,
        ]),
        hostExit: 2,
        hostDetail: 'deny',
        approval: a,
      };
    case 'timeout':
      return {
        markdown: body([
          `Nobody answered the approval for ${what} within ${Math.round(timeoutMs / 3_600_000) || 1} hour(s), so it was denied. Do not perform it. Tell the human in chat that the task is waiting on this approval.`,
        ]),
        hostExit: 2,
        hostDetail: 'timeout',
        approval: a,
      };
    default:
      return {
        markdown: body([
          `The approval request for ${what} ended (${w.detail ?? 'cancelled'}) before anyone answered. Do not perform it.`,
        ]),
        hostExit: 1,
        hostDetail: `aborted:${w.detail ?? 'unknown'}`,
        approval: a,
      };
  }
}

/**
 * Whether the agent may go on to the action it asked about. Anything else
 * (denied, timed out, stopped, malformed) must stop the actions queued after
 * the request in the same batch.
 */
export function approvalGranted(outcome: ApprovalStepOutcome): boolean {
  return (
    outcome.hostExit === 0 &&
    (outcome.approval?.status === 'allowed' || outcome.allowedByHub === true)
  );
}

function errorOutcome(text: string, detail: string): ApprovalStepOutcome {
  return { markdown: `## Approval tool error\n${text}`, hostExit: 1, hostDetail: detail };
}

export interface ParsedApprovalInput {
  action: string;
  target: string;
  domain: string | null;
  details: string;
}

/** The request an `approval` action makes, or the error the agent gets back. */
export function parseApprovalInput(
  input: ApprovalReActInput,
): ParsedApprovalInput | { error: ApprovalStepOutcome } {
  const error = (text: string, detail: string) => ({ error: errorOutcome(text, detail) });
  if (input.op !== 'request') {
    return error('Unsupported approval op; use "request".', 'bad_op');
  }
  const action = normalizeApprovalAction(input.action);
  if (!action) {
    return error(
      'approval request needs `action`: a short verb such as "send", "submit", "delete", "purchase" or "publish".',
      'bad_action',
    );
  }
  if (action === CHROME_SESSION_APPROVAL_ACTION) {
    return error(
      `\`${action}\` is reserved: the chrome tool asks the human itself the first time a session uses their Chrome.`,
      'reserved_action',
    );
  }
  const target = (input.target ?? '').trim().slice(0, APPROVAL_TARGET_MAX_CHARS);
  if (!target) {
    return error(
      'approval request needs `target`: what the action affects, e.g. a URL, a recipient or a record.',
      'bad_target',
    );
  }
  if (input.domain?.trim() && !normalizeBrowserLoginDomain(input.domain)) {
    return error('approval request `domain` is not a valid hostname.', 'bad_domain');
  }
  return {
    action,
    target,
    domain: resolveApprovalDomain(input.domain, target),
    details: (input.details ?? '').trim().slice(0, APPROVAL_DETAILS_MAX_CHARS),
  };
}

/** Run one `approval` ReAct action. Resolves when the request settles. */
export async function runApprovalReActStep(
  input: ApprovalReActInput,
  ctx: ApprovalContext,
  deps: ApprovalDeps = {},
): Promise<ApprovalStepOutcome> {
  const parsed = parseApprovalInput(input);
  if ('error' in parsed) return parsed.error;
  const { action, target, domain, details } = parsed;
  if (deps.isCancelled?.()) {
    return {
      markdown: body([
        `Approval for \`${action}\` on ${target} was not requested: the user stopped this turn. Do not perform it.`,
      ]),
      hostExit: 1,
      hostDetail: 'cancelled_before_request',
    };
  }

  const now = deps.now?.() ?? Date.now();
  const timeoutMs = Math.max(1, deps.timeoutMs ?? APPROVAL_TIMEOUT_MS);
  const askKind = deps.askKind ?? null;
  const profileId = domain ? existingProfileId(ctx) : null;
  const base = {
    sessionId: ctx.sessionId,
    userId: ctx.ownerUserId,
    agentId: ctx.agentId,
    projectId: ctx.projectId,
    profileId,
    action,
    target,
    domain,
    details,
    askKind,
    orgId: deps.orgId ?? null,
    requestedAt: now,
    expiresAt: now + timeoutMs,
  };

  const rule =
    profileId && domain && !askKind ? findApprovalRule({ profileId, domain, action }) : null;
  if (rule?.effect === 'allow') {
    const approval = insertApprovalRequest({ ...base, autoAllowedByRuleId: rule.id });
    return approvalObservation({ approval, rule }, timeoutMs);
  }
  // An agent names the verb, so one answer covers that verb on any target.
  const grant: SessionGrantScope | null =
    ctx.ownerUserId && !askKind ? { action, domain: null } : null;
  const sessionGrant =
    grant && rule?.effect !== 'require'
      ? findSessionGrant(ctx.sessionId, ctx.ownerUserId, grant)
      : null;
  if (sessionGrant) {
    const approval = insertApprovalRequest({ ...base, sessionAllowed: sessionGrant });
    return approvalObservation({ approval }, timeoutMs);
  }

  const approval = insertApprovalRequest(base);
  deps.onPending?.(approval);
  return approvalObservation(await waitForAnswer(approval, ctx, deps, timeoutMs, grant), timeoutMs);
}

/** Park until a pending request settles, broadcasting it open and closed. */
async function waitForAnswer(
  approval: ApprovalRequest,
  ctx: ApprovalContext,
  deps: ApprovalDeps,
  timeoutMs: number,
  sessionGrant: SessionGrantScope | null = null,
): Promise<Wake> {
  const settled = new Promise<Wake>((resolve) => {
    const timer = setTimeout(() => {
      const timedOut = settleApprovalRequest(approval.id, {
        status: 'denied',
        resolution: 'timeout',
      });
      release(approval.id, { approval: timedOut ?? getApprovalRequest(approval.id)! });
    }, timeoutMs);
    timer.unref?.();
    waiters.set(approval.id, {
      sessionId: ctx.sessionId,
      wake: (w) => resolve({ ...w, sessionGrantHasDomain: !!sessionGrant?.domain }),
      timer,
      sessionGrant,
    });
  });

  try {
    deps.broadcast?.({
      type: APPROVAL_REQUESTED_EVENT,
      sessionId: ctx.sessionId,
      agentId: ctx.agentId,
      agentName: ctx.agentName ?? undefined,
      projectId: ctx.projectId ?? undefined,
      sessionName: ctx.sessionName ?? undefined,
      ownerUserId: ctx.ownerUserId ?? undefined,
      approval: serializeApproval(approval),
    });
  } catch (err) {
    console.warn(`[approval] request broadcast failed: ${String(err)}`);
  }

  const wake = await settled;
  if (wake.approval.status === 'pending') return wake;
  try {
    deps.broadcast?.({
      type: APPROVAL_RESOLVED_EVENT,
      sessionId: ctx.sessionId,
      ownerUserId: ctx.ownerUserId ?? undefined,
      approvalId: wake.approval.id,
      status: wake.approval.status,
      resolution: wake.approval.resolution,
    });
  } catch (err) {
    console.warn(`[approval] resolve broadcast failed: ${String(err)}`);
  }
  return wake;
}

export interface HostApprovalInput {
  /** Null when the owner has no browser profile yet (nothing to key a rule on). */
  profileId: string | null;
  /** Browser or computer op being gated, e.g. `click`. */
  action: string;
  /** Page URL or desktop target the op would act on. */
  target: string;
  /** Null makes the request unrememberable: Always allow saves no rule. */
  domain: string | null;
  details: string;
  /** Set for "Ask before commands" requests; Always allow then saves a command rule. */
  commandTool?: string | null;
  commandKey?: string | null;
}

/**
 * Raise an approval on the agent's behalf: a domain policy gate found a
 * mutating op that needs a human's yes. Same lifecycle as an agent-declared
 * request (notification, 24h timeout, Stop). Resolves with the settled row.
 */
export async function requestHostApproval(
  input: HostApprovalInput,
  ctx: ApprovalContext,
  deps: ApprovalDeps = {},
): Promise<ApprovalRequest> {
  const now = deps.now?.() ?? Date.now();
  const timeoutMs = Math.max(1, deps.timeoutMs ?? APPROVAL_TIMEOUT_MS);
  // A host gate asks about an op such as `click`, so a session grant also
  // names the site; with no site there is nothing narrow enough to grant.
  const grant: SessionGrantScope | null =
    ctx.ownerUserId &&
    input.domain &&
    !input.commandTool &&
    input.action !== CHROME_SESSION_APPROVAL_ACTION
      ? { action: input.action, domain: input.domain }
      : null;
  const requireRule =
    grant && input.profileId
      ? findApprovalRule({
          profileId: input.profileId,
          domain: input.domain!,
          action: input.action,
        })?.effect === 'require'
      : false;
  const base = {
    sessionId: ctx.sessionId,
    userId: ctx.ownerUserId,
    agentId: ctx.agentId,
    projectId: ctx.projectId,
    profileId: input.profileId,
    action: input.action,
    target: input.target.slice(0, APPROVAL_TARGET_MAX_CHARS),
    domain: input.domain,
    details: input.details.slice(0, APPROVAL_DETAILS_MAX_CHARS),
    requestedAt: now,
    expiresAt: now + timeoutMs,
    commandTool: input.commandTool ?? null,
    commandKey: input.commandKey ?? null,
    orgId: deps.orgId ?? null,
  };
  const sessionGrant =
    grant && !requireRule ? findSessionGrant(ctx.sessionId, ctx.ownerUserId, grant) : null;
  if (sessionGrant) {
    return insertApprovalRequest({ ...base, sessionAllowed: sessionGrant });
  }
  const approval = insertApprovalRequest(base);
  deps.onPending?.(approval);
  return (await waitForAnswer(approval, ctx, deps, timeoutMs, requireRule ? null : grant)).approval;
}

/** Test-only. */
export function __resetApprovalWaitersForTests(): void {
  sessionGrants.clear();
  for (const [id, w] of Array.from(waiters)) {
    clearTimeout(w.timer);
    waiters.delete(id);
  }
}
