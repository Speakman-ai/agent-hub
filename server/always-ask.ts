/**
 * Actions a self-running project never takes without a person.
 *
 * The module about to perform a listed kind of action calls
 * {@link requirePersonFor}. It returns at once on a project that does not ask.
 * Otherwise it raises an approval to the person automatic work reports to, and
 * the caller must stop there. `waiting` names the stored work that waits, and
 * the handler its module registered with {@link registerWaitingWork} hears the
 * answer: allowed, denied, or denied because a day passed. The work is told even
 * when the Hub restarted in between.
 *
 * An answer given while another turn is parked on it goes through the same
 * routes and inbox; only the waiting differs (`approval-requests.ts`).
 */
import {
  APPROVAL_DETAILS_MAX_CHARS,
  APPROVAL_REQUESTED_EVENT,
  APPROVAL_RESOLVED_EVENT,
  APPROVAL_TARGET_MAX_CHARS,
  APPROVAL_TIMEOUT_MS,
  serializeApproval,
  setWaitingSettledListener,
} from './approval-requests.js';
import {
  findPendingWaiting,
  insertApprovalRequest,
  listExpiredWaiting,
  listUntoldWaiting,
  markWaitingTold,
  settleApprovalRequest,
  type ApprovalRequest,
} from './approvals-store.js';
import { asksPersonFor, getAlwaysAskKind } from './always-ask-kinds.js';
import {
  claimDesktopOnlyNotice,
  defaultGetPrefs,
  NOTIFICATION_CREATED_EVENT,
} from './notification-fanout.js';
import { countUnreadNotifications, insertNotification } from './notifications-store.js';
import { getActiveOrgId } from './orgs.js';
import { automaticWorkOwner } from './project-autonomy.js';
import type { Project } from './types.js';

export { asksPersonFor, registerAlwaysAskKind } from './always-ask-kinds.js';

export const ALWAYS_ASK_SWEEP_MS = 60_000;

/** Failed deliveries of one answer before its work is given up. */
const MAX_TELL_TRIES = 10;

export interface PersonRequest {
  /** What it acts on, read after the kind's verb: "deploy <target>". */
  target: string;
  /** What will happen, in plain words a person can judge from their inbox. */
  evidence: string;
  /** What asked for it, e.g. "a merge to main". */
  askedBy: string;
  /** The stored work that waits. The same work asks once at a time. */
  waiting: { type: string; ref: string };
  /** Replaces the kind's verb. */
  action?: string;
  domain?: string | null;
  /** The agent and session it came from, when there is one. */
  agent?: { id: string; name: string | null } | null;
  session?: { id: string; name: string | null } | null;
  /** Hash path the notice opens when no session raised it, e.g. "#/deployments/shop". */
  route?: string;
}

/** `required`: do not act. The registered handler hears the answer. */
export type PersonRequirement = { required: false } | { required: true; approvalId: string };

/**
 * Tell the waiting work how its request ended. False means it cannot hear it
 * yet; it is told again on a later sweep, so telling it twice must be harmless.
 */
export type WaitingWorkHandler = (approval: ApprovalRequest) => boolean | Promise<boolean>;

const handlers = new Map<string, WaitingWorkHandler>();

/** One handler per `waiting.type`. Returns a function that removes it. */
export function registerWaitingWork(type: string, handler: WaitingWorkHandler): () => void {
  handlers.set(type, handler);
  return () => {
    if (handlers.get(type) === handler) handlers.delete(type);
  };
}

let broadcast: (data: Record<string, unknown>) => void = () => {};

export function initAlwaysAsk(deps: { broadcast: typeof broadcast }): void {
  broadcast = deps.broadcast;
}

/** Throws when the request cannot be stored: the caller must not act then. */
export function requirePersonFor(
  project: Project,
  kind: string,
  request: PersonRequest,
): PersonRequirement {
  if (!asksPersonFor(project, kind)) return { required: false };
  const action = request.action ?? getAlwaysAskKind(kind)!.verb;
  const target = request.target.slice(0, APPROVAL_TARGET_MAX_CHARS);
  const already = findPendingWaiting({
    askKind: kind,
    waiting: request.waiting,
    action,
    target,
  });
  if (already) return { required: true, approvalId: already.id };

  const askedBy = `\n\nAsked for by ${request.askedBy}.`;
  const now = Date.now();
  const approval = insertApprovalRequest({
    sessionId: request.session?.id ?? '',
    userId: automaticWorkOwner(project),
    agentId: request.agent?.id ?? '',
    projectId: project.id,
    profileId: null,
    action,
    target,
    domain: request.domain ?? null,
    details:
      request.evidence.trim().slice(0, APPROVAL_DETAILS_MAX_CHARS - askedBy.length) + askedBy,
    requestedAt: now,
    expiresAt: now + APPROVAL_TIMEOUT_MS,
    askKind: kind,
    waiting: { ...request.waiting, orgId: getActiveOrgId() },
  });
  announceApproval(project, approval, request);
  return { required: true, approvalId: approval.id };
}

/**
 * Tell the person who has to answer. The request is stored and in the approvals
 * list by now, so a failure here loses only the notice.
 */
export function announceApproval(
  project: Project,
  approval: ApprovalRequest,
  request: Pick<PersonRequest, 'agent' | 'session' | 'route'>,
): void {
  try {
    broadcast({
      type: APPROVAL_REQUESTED_EVENT,
      sessionId: request.session?.id,
      agentId: request.agent?.id,
      agentName: request.agent?.name ?? undefined,
      projectId: project.id,
      sessionName: request.session?.name ?? undefined,
      ownerUserId: approval.userId ?? undefined,
      approval: serializeApproval(approval),
    });
    // The fan-out turns that broadcast into a notification only for a session.
    if (!request.session) notifyOwner(project, approval, request.route);
  } catch (err) {
    console.error(`[always-ask] notice for approval ${approval.id} failed:`, err);
  }
}

function notifyOwner(project: Project, approval: ApprovalRequest, route?: string): void {
  const userId = approval.userId;
  if (!userId) return;
  const category = 'approval_requested';
  const prefs = defaultGetPrefs(userId, category);
  const sourceKey = `approval_requested:${approval.id}`;
  const content = {
    projectId: project.id,
    category,
    title: `Approve: ${approval.action}`,
    body: `${project.name} is waiting for you to allow: ${approval.action} ${approval.target}`,
    route: route ?? null,
    data: { type: category, approvalId: approval.id, projectId: project.id },
    sourceKey,
  };
  if (prefs.in_app) {
    const { notification } = insertNotification({ userId, orgId: getActiveOrgId(), ...content });
    broadcast({
      type: NOTIFICATION_CREATED_EVENT,
      ownerUserId: userId,
      inbox: true,
      notification,
      desktop: prefs.desktop,
      unreadCount: countUnreadNotifications(userId),
    });
  } else if (prefs.desktop && claimDesktopOnlyNotice(userId, sourceKey)) {
    broadcast({
      type: NOTIFICATION_CREATED_EVENT,
      ownerUserId: userId,
      inbox: false,
      desktop: true,
      notification: content,
    });
  }
}

/**
 * The waiting work ended or was allowed another way, so close what it asked. The
 * work already knows, and is not told.
 */
export function settleWaitingWork(
  waiting: { type: string; ref: string },
  outcome: { allowedBy: string } | 'withdrawn',
): void {
  for (let pending = findPendingWaiting({ waiting }); pending; ) {
    const settled = settleApprovalRequest(
      pending.id,
      outcome === 'withdrawn'
        ? { status: 'cancelled', resolution: 'aborted' }
        : { status: 'allowed', resolution: 'allow_once', resolvedBy: outcome.allowedBy },
    );
    if (settled) {
      markWaitingTold(settled.id);
      announceSettled(settled);
    }
    pending = findPendingWaiting({ waiting });
  }
}

function announceSettled(approval: ApprovalRequest): void {
  try {
    broadcast({
      type: APPROVAL_RESOLVED_EVENT,
      sessionId: approval.sessionId || undefined,
      projectId: approval.projectId ?? undefined,
      ownerUserId: approval.userId ?? undefined,
      approvalId: approval.id,
      status: approval.status,
      resolution: approval.resolution,
    });
  } catch (err) {
    console.error(`[always-ask] resolve notice for approval ${approval.id} failed:`, err);
  }
}

const telling = new Set<string>();
const failures = new Map<string, number>();

async function tell(approval: ApprovalRequest): Promise<void> {
  const handler = approval.waiting && handlers.get(approval.waiting.type);
  if (!handler || telling.has(approval.id)) return;
  telling.add(approval.id);
  try {
    if (!(await handler(approval))) return;
    markWaitingTold(approval.id);
    failures.delete(approval.id);
  } catch (err) {
    const tries = (failures.get(approval.id) ?? 0) + 1;
    failures.set(approval.id, tries);
    console.error(
      `[always-ask] telling ${approval.waiting!.type} ${approval.waiting!.ref} about approval ${approval.id} failed (${tries} of ${MAX_TELL_TRIES}):`,
      err,
    );
    if (tries < MAX_TELL_TRIES) return;
    failures.delete(approval.id);
    markWaitingTold(approval.id);
  } finally {
    telling.delete(approval.id);
  }
}

setWaitingSettledListener((approval) => {
  announceSettled(approval);
  // Work in another organization's database is told once that one is active.
  if (listUntoldWaiting(getActiveOrgId()).some((a) => a.id === approval.id)) void tell(approval);
});

/** Deny what nobody answered within a day, and tell work that has not heard its answer. */
export async function sweepWaitingApprovals(now: number = Date.now()): Promise<void> {
  const orgId = getActiveOrgId();
  for (const { id } of listExpiredWaiting(orgId, now)) {
    const settled = settleApprovalRequest(id, { status: 'denied', resolution: 'timeout' }, now);
    if (settled) announceSettled(settled);
  }
  for (const approval of listUntoldWaiting(orgId)) await tell(approval);
}
