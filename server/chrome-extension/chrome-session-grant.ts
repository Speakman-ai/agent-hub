/**
 * Whether a session may use its owner's Chrome: the owner's answer to the
 * approval card raised by the first `chrome` op of the session.
 *
 * - Allow once: the op that asked runs, and only that op.
 * - Allow for this session: that op and every later one in the session, until
 *   the session is archived or deleted (or the Hub restarts).
 * - Deny, a timeout or Stop: the op is refused and the next op asks again.
 *
 * Grants live in memory, keyed by (owner, session), so a grant never covers
 * another session or another user's session. Nothing else writes them: no
 * project, repo or agent setting can grant Chrome access. Per-site policy and
 * its ask approvals still apply to every op after the grant.
 *
 * Where the grant is held: the Hub that owns the session. A Hub-run session's
 * turn asks through `createChromeSessionGate`. A desktop-run session's turn
 * runs on the owner's machine, which asks its Hub with a `chrome_access`
 * relay op (hub-relay.ts); the Hub raises the card, holds the grant and
 * refuses relayed ops that no grant covers.
 */
import {
  APPROVAL_TIMEOUT_MS,
  cancelApprovalRequest,
  requestHostApproval,
  type ApprovalContext,
  type ApprovalDeps,
} from '../approval-requests.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { CHROME_SESSION_APPROVAL_ACTION } from '../../shared/utils/approvals.js';
import type { ChromeSessionGate, ChromeTransport } from './chrome-react.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

export { CHROME_SESSION_APPROVAL_ACTION };

/**
 * Longest an Allow once answer covers relayed calls of a desktop-run session.
 * One agent op makes several calls to the browser (find the tab, wait on a
 * site approval, then read it), and only the machine knows where it ends, so
 * the answer lasts until the machine reports the op finished
 * (`chrome_access_done`), asks again for its next op, or the session ends.
 * This cap is only the backstop for a machine that went away mid-op; it is
 * longer than a site approval can wait, so a slow answer there never expires
 * the op it belongs to.
 */
export const CHROME_ONCE_MAX_MS = APPROVAL_TIMEOUT_MS + 10 * 60_000;

interface GrantState {
  session: boolean;
  /** Epoch ms an Allow once answer covers relayed calls until; 0 when none. */
  onceUntil: number;
}

const grants = new Map<string, GrantState>();
/**
 * Bumped each time the session ends, so an answer to a card raised before
 * the end never grants anything (also after a restore).
 */
const sessionEpochs = new Map<string, number>();
/** Chrome access cards still waiting, by session, cancelled when it ends. */
const pendingCards = new Map<string, Set<string>>();

function epochOf(sessionId: string): number {
  return sessionEpochs.get(sessionId) ?? 0;
}

function keyOf(ownerUserId: string, sessionId: string): string {
  return `${ownerUserId}\n${sessionId}`;
}

/** Whether "Allow for this session" covers this owner's session. */
export function chromeSessionGranted(
  ownerUserId: string | null | undefined,
  sessionId: string,
): boolean {
  if (!ownerUserId) return false;
  return grants.get(keyOf(ownerUserId, sessionId))?.session === true;
}

/**
 * Whether a call relayed from a desktop-run session's machine may reach the
 * owner's Chrome: the session grant, or an Allow once answer still in its
 * window.
 */
export function chromeRelayPermitted(
  ownerUserId: string | null | undefined,
  sessionId: string,
  now: number = Date.now(),
): boolean {
  if (!ownerUserId) return false;
  const g = grants.get(keyOf(ownerUserId, sessionId));
  return !!g && (g.session || g.onceUntil > now);
}

/** The op an Allow once answer was for ended, or a new op asks: it stops covering anything. */
export function endChromeOnceGrant(ownerUserId: string, sessionId: string): void {
  const key = keyOf(ownerUserId, sessionId);
  const g = grants.get(key);
  if (!g) return;
  g.onceUntil = 0;
  if (!g.session) grants.delete(key);
}

function record(ownerUserId: string, sessionId: string, scope: 'once' | 'session', now: number) {
  const key = keyOf(ownerUserId, sessionId);
  const g = grants.get(key) ?? { session: false, onceUntil: 0 };
  if (scope === 'session') g.session = true;
  else g.onceUntil = now + CHROME_ONCE_MAX_MS;
  grants.set(key, g);
}

/**
 * The session was archived or deleted: forget its grant, whoever owned it,
 * close its waiting Chrome access cards, and make any answer still in
 * flight grant nothing.
 */
export function clearChromeSessionGrant(sessionId: string): void {
  const suffix = `\n${sessionId}`;
  for (const key of Array.from(grants.keys())) if (key.endsWith(suffix)) grants.delete(key);
  sessionEpochs.set(sessionId, epochOf(sessionId) + 1);
  cancelChromeAccessCards(sessionId, 'session_ended');
}

/**
 * Close the session's waiting Chrome access cards: the turn or session that
 * asked is gone. The waiting request resolves refused, and an answer given
 * afterwards finds the card no longer pending.
 */
export function cancelChromeAccessCards(sessionId: string, detail: string): void {
  const cards = pendingCards.get(sessionId);
  pendingCards.delete(sessionId);
  for (const id of cards ?? []) cancelApprovalRequest(id, detail);
}

/** A session row still open: present, not archived or deleted, not discarded. */
export function chromeSessionLive(
  row: { deleted_at?: string | null; discarded_at?: string | null } | null | undefined,
): boolean {
  return !!row && !row.deleted_at && !row.discarded_at;
}

export interface ChromeAccessOptions {
  /** Whether the session still exists and is not archived; checked before asking and after the answer. */
  sessionLive?: () => boolean;
}

function sessionEnded(op: string): ChromeAccessOutcome {
  return refusal(
    op,
    ['This session was archived or deleted, so it cannot use their Chrome. Nothing was done.'],
    'chrome_access_session_ended',
  );
}

export type ChromeAccessOutcome =
  | { allow: true; scope: 'once' | 'session' }
  | { allow: false; markdown: string; hostDetail: string };

function refusal(op: string, lines: string[], hostDetail: string): ChromeAccessOutcome {
  return {
    allow: false,
    markdown: [`## Chrome: ${op} not allowed`, '', ...lines].join('\n'),
    hostDetail,
  };
}

/** Observation for a settled approval of the owner's Chrome. */
export function chromeAccessOutcome(op: string, a: ApprovalRequest): ChromeAccessOutcome {
  switch (a.resolution) {
    case 'allow_once':
      return { allow: true, scope: 'once' };
    case 'always_allow':
      return { allow: true, scope: 'session' };
    case 'deny':
      return refusal(
        op,
        [
          'The human denied this session access to their Chrome. Do not retry the chrome tool or look for another way into their browser in this turn. Use the Hub `browser` tool for public pages, and tell them in chat what you could not do without their Chrome.',
        ],
        'chrome_access_denied',
      );
    case 'timeout':
      return refusal(
        op,
        [
          'Nobody answered the request to use their Chrome, so it was denied. Tell the human in chat that the task is waiting on that approval.',
        ],
        'chrome_access_timeout',
      );
    default:
      return refusal(
        op,
        ['The request to use their Chrome ended before anyone answered. Nothing was done.'],
        'chrome_access_aborted',
      );
  }
}

/**
 * Ask the session owner whether this session may use their Chrome, unless an
 * earlier answer already covers it. Records the answer for later ops.
 */
export async function requestChromeAccess(
  ctx: ApprovalContext,
  op: string,
  deps: ApprovalDeps = {},
  opts: ChromeAccessOptions = {},
): Promise<ChromeAccessOutcome> {
  const owner = ctx.ownerUserId;
  if (!owner) {
    return refusal(
      op,
      ["This session has no owner to ask, so it cannot use anyone's Chrome."],
      'chrome_access_no_owner',
    );
  }
  const live = () => opts.sessionLive?.() ?? true;
  if (!live()) return sessionEnded(op);
  endChromeOnceGrant(owner, ctx.sessionId);
  if (chromeSessionGranted(owner, ctx.sessionId)) return { allow: true, scope: 'session' };
  if (deps.isCancelled?.()) {
    return refusal(op, ['The user stopped this turn. Nothing was done.'], 'chrome_access_aborted');
  }
  const epoch = epochOf(ctx.sessionId);
  let cardId: string | null = null;
  const approval = await requestHostApproval(
    {
      profileId: null,
      action: CHROME_SESSION_APPROVAL_ACTION,
      target: 'your Chrome',
      domain: null,
      details: `${ctx.agentName ?? 'The agent'} wants to use the tabs of this session's group in your Chrome, signed in as you (first op: ${op}). Allow for this session covers later ops until the session ends; sites you block or set to ask still apply.`,
    },
    ctx,
    {
      timeoutMs: APPROVAL_TIMEOUT_MS,
      ...deps,
      onPending: (a) => {
        cardId = a.id;
        const cards = pendingCards.get(ctx.sessionId) ?? new Set<string>();
        cards.add(a.id);
        pendingCards.set(ctx.sessionId, cards);
        deps.onPending?.(a);
      },
    },
  );
  if (cardId) {
    const cards = pendingCards.get(ctx.sessionId);
    cards?.delete(cardId);
    if (cards && cards.size === 0) pendingCards.delete(ctx.sessionId);
  }
  // An answer that lands after the session ended grants nothing.
  if (epochOf(ctx.sessionId) !== epoch || !live()) return sessionEnded(op);
  const outcome = chromeAccessOutcome(op, approval);
  if (outcome.allow) record(owner, ctx.sessionId, outcome.scope, deps.now?.() ?? Date.now());
  return outcome;
}

/**
 * The gate `runChromeReActStep` asks before every op of a session run on
 * this server: the session grant covers the op, else the owner is asked and
 * any Allow answer lets this op run.
 */
export function createChromeSessionGate(
  ctx: ApprovalContext,
  deps: ApprovalDeps = {},
  opts: ChromeAccessOptions = {},
): ChromeSessionGate {
  return async (sessionId, op) => {
    const outcome = await requestChromeAccess({ ...ctx, sessionId }, op, deps, opts);
    return outcome.allow ? { allow: true } : outcome;
  };
}

/** How often a relayed wait checks whether its turn was stopped. */
export const CHROME_CANCEL_POLL_MS = 500;

/**
 * The gate of a desktop-run session: the session's Hub holds the grant, so
 * the machine asks it with a `chrome_access` op that waits on the card there.
 * A Hub that does not know the op refuses it, so access stays closed. An
 * Allow once answer is released when the op finishes, however it ends. A
 * Stop during the wait refuses the op at once and tells the Hub, which closes
 * the card; an answer racing the Stop is dropped the same way.
 */
export function createRelayedChromeSessionGate(
  transport: ChromeTransport,
  opts: { isCancelled?: () => boolean; pollMs?: number } = {},
): ChromeSessionGate {
  const cancelled = opts.isCancelled ?? (() => false);
  return async (sessionId, op) => {
    const stopped = () => {
      void transport.drive(sessionId, { op: 'chrome_access_cancel' }, { timeoutMs: 10_000 });
      return refusal(
        op,
        [
          'The user stopped this turn while the request to use their Chrome waited. Nothing was done.',
        ],
        'chrome_access_aborted',
      );
    };
    if (cancelled())
      return refusal(
        op,
        ['The user stopped this turn. Nothing was done.'],
        'chrome_access_aborted',
      );
    let timer: ReturnType<typeof setInterval> | null = null;
    const onStop = new Promise<null>((resolve) => {
      timer = setInterval(() => {
        if (cancelled()) resolve(null);
      }, opts.pollMs ?? CHROME_CANCEL_POLL_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    const asked = transport.drive(
      sessionId,
      { op: 'chrome_access', forOp: op },
      { timeoutMs: APPROVAL_TIMEOUT_MS },
    );
    let r: DevtoolsResult | null;
    try {
      r = await Promise.race([asked, onStop]);
    } finally {
      if (timer) clearInterval(timer);
    }
    if (r === null || cancelled()) return stopped();
    if (r.ok) {
      if (r.data.op !== 'chrome_access' || r.data.scope !== 'once') return { allow: true };
      return {
        allow: true,
        release: async () => {
          await transport.drive(sessionId, { op: 'chrome_access_done' }, { timeoutMs: 10_000 });
        },
      };
    }
    if (r.code === 'refused' && r.error.startsWith('## Chrome:')) {
      return { allow: false, markdown: r.error, hostDetail: 'chrome_access_denied' };
    }
    return refusal(
      op,
      [`The Hub could not ask the human about their Chrome: ${r.error} Nothing was done.`],
      'chrome_access_unavailable',
    );
  };
}

/** Test-only: what a settled answer records. */
export function __recordChromeAccessForTests(
  ownerUserId: string,
  sessionId: string,
  scope: 'once' | 'session',
  now: number = Date.now(),
): void {
  record(ownerUserId, sessionId, scope, now);
}

/** Test-only. */
export function __resetChromeSessionGrantsForTests(): void {
  grants.clear();
  sessionEpochs.clear();
  pendingCards.clear();
}
