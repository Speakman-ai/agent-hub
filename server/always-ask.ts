/**
 * Actions a self-running project never takes without a person.
 *
 * The module about to perform a listed kind of action calls
 * {@link requirePersonFor}. It returns at once on a project that does not ask.
 * Otherwise it raises an approval to the person automatic work reports to, and
 * the caller must stop there. `waiting` names the stored work that waits, and
 * the handler its module registered with {@link registerWaitingWork} hears the
 * answer: allowed, denied, or denied because a day passed. The work is told even
 * when the Hub restarted in between. Work that cannot be told after
 * {@link MAX_TELL_TRIES} failures is ended, never left waiting and never started
 * later, and the person is told how it ended.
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
import { APPROVAL_UNDELIVERED_EVENT } from './approval-undelivered-event.js';
import {
  findPendingWaiting,
  findUntoldWaiting,
  insertApprovalRequest,
  listExpiredWaiting,
  listUntoldWaiting,
  markStuckTold,
  markWaitingTold,
  markWaitingUndelivered,
  recordTellFailure,
  settleApprovalRequest,
  type ApprovalRequest,
  type WaitingDelivery,
} from './approvals-store.js';
import { asksPersonFor, getAlwaysAskKind } from './always-ask-kinds.js';
import {
  claimDesktopOnlyNotice,
  defaultGetPrefs,
  handleBroadcastForNotifications,
  listProjectViewerUserIds,
  NOTIFICATION_CREATED_EVENT,
} from './notification-fanout.js';
import {
  countUnreadNotifications,
  insertNotification,
  listUserIdsBySourceKey,
} from './notifications-store.js';
import { getActiveOrgId } from './orgs.js';
import { automaticWorkOwner } from './project-autonomy.js';
import type { Project } from './types.js';

export { asksPersonFor, registerAlwaysAskKind } from './always-ask-kinds.js';

export const ALWAYS_ASK_SWEEP_MS = 60_000;

/** Failed tries to tell the work before it is ended instead. */
export const MAX_TELL_TRIES = 10;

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
  /** The organization it belongs to, when an await since then may have changed the active one. */
  orgId?: string;
}

/** `required`: do not act. The registered handler hears the answer. */
export type PersonRequirement = { required: false } | { required: true; approvalId: string };

export interface WaitingWorkHandler {
  /**
   * Tell the waiting work how its request ended. False means it cannot hear it
   * yet; it is told again on a later sweep, so telling it twice must be
   * harmless. Throwing counts as a failed try.
   */
  tell: (approval: ApprovalRequest) => boolean | Promise<boolean>;
  /**
   * Telling it failed too often: end the work without doing what was asked, also
   * when that was allowed, and let go of anything it holds. Returns how it ended,
   * in full sentences for the person who was asked, or null when it no longer
   * waited. Throwing means it did not end; it is called again on a later sweep.
   */
  end: (approval: ApprovalRequest) => string | null;
}

const handlers = new Map<string, WaitingWorkHandler>();

/** One handler per `waiting.type`. Returns a function that removes it. */
export function registerWaitingWork(type: string, handler: WaitingWorkHandler): () => void {
  handlers.set(type, handler);
  return () => {
    if (handlers.get(type) === handler) handlers.delete(type);
  };
}

export interface AlwaysAskDeps {
  broadcast: (data: Record<string, unknown>) => void;
  findProject: (id: string) => Project | null;
}

let { broadcast, findProject }: AlwaysAskDeps = { broadcast: () => {}, findProject: () => null };

export function initAlwaysAsk(deps: AlwaysAskDeps): void {
  ({ broadcast, findProject } = deps);
}

/** Throws when the request cannot be stored: the caller must not act then. */
export function requirePersonFor(
  project: Project,
  kind: string,
  request: PersonRequest,
): PersonRequirement {
  if (!asksPersonFor(project, kind)) return { required: false };
  const action = request.action ?? getAlwaysAskKind(kind)!.verb;
  return { required: true, approvalId: askPerson(project, kind, { ...request, action }) };
}

/**
 * Ask the person automatic work reports to, also about something that is on no list, and
 * return the id of the request. `kind` says what it is about. The handler of
 * `request.waiting.type` hears the answer. Asking again while it waits changes nothing.
 */
export function askPerson(
  project: Project,
  kind: string,
  request: PersonRequest & { action: string },
): string {
  const { action } = request;
  const target = request.target.slice(0, APPROVAL_TARGET_MAX_CHARS);
  const already = findPendingWaiting({
    askKind: kind,
    waiting: request.waiting,
    action,
    target,
  });
  if (already) return already.id;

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
    waiting: request.waiting,
    orgId: request.orgId ?? getActiveOrgId(),
  });
  announceApproval(project, approval, request);
  return approval.id;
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
    const { notification } = insertNotification({ userId, orgId: approval.orgId, ...content });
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

/**
 * Tell the person a project reports to that an answer did not reach what waited
 * for it. `how` says how that ended. True when nobody is left to tell. Whoever
 * has the notice does not get it again.
 */
async function notifyUndelivered(
  approval: ApprovalRequest,
  how: string,
  sourceKey = `${APPROVAL_UNDELIVERED_EVENT}:${approval.id}`,
): Promise<boolean> {
  const project = approval.projectId ? findProject(approval.projectId) : null;
  if (!project) return true;
  const owner = automaticWorkOwner(project) ?? approval.userId;
  const had = new Set(listUserIdsBySourceKey(sourceKey));
  const missing = (owner ? [owner] : listProjectViewerUserIds(project.id, findProject)).filter(
    (userId) => !had.has(userId),
  );
  if (missing.length === 0) return true;
  const answer =
    approval.status === 'allowed'
      ? 'was allowed'
      : approval.resolution === 'timeout'
        ? 'was not answered in time'
        : 'was denied';
  const { settled } = await handleBroadcastForNotifications(
    {
      type: APPROVAL_UNDELIVERED_EVENT,
      projectId: project.id,
      title: `${project.name}: an answer did not get through`,
      message: `"${approval.action} ${approval.target}" ${answer}, but Agent Hub could not pass that on. ${how}`,
      sourceKey,
      notifyUserIds: missing,
    },
    { broadcast },
  );
  return missing.every((userId) => settled.includes(userId));
}

const telling = new Set<string>();

async function tell(id: string): Promise<void> {
  if (telling.has(id)) return;
  telling.add(id);
  try {
    // Work in another organization's database is told once that one is active.
    const orgId = getActiveOrgId();
    const delivery = findUntoldWaiting(orgId, id);
    if (!delivery) return;
    const { approval, undelivered } = delivery;
    if (undelivered !== null) {
      if (await notifyUndelivered(approval, undelivered)) markWaitingTold(id);
      return;
    }
    const handler = handlers.get(approval.waiting!.type);
    if (!handler) return;
    // Once the tries ran out it is only ever ended, also after a restart.
    if (delivery.failures < MAX_TELL_TRIES) {
      let heard = false;
      try {
        heard = await handler.tell(approval);
      } catch (err) {
        if (countFailure(approval, 'telling', err) < MAX_TELL_TRIES) return;
        if (getActiveOrgId() === orgId) await endUntold(delivery, handler);
        return;
      }
      if (heard) markWaitingTold(id);
      return;
    }
    await endUntold(delivery, handler);
  } catch (err) {
    console.error(`[always-ask] approval ${id} stays open for the next sweep:`, err);
  } finally {
    telling.delete(id);
  }
}

function countFailure(approval: ApprovalRequest, what: string, err: unknown): number {
  const failures = recordTellFailure(approval.id);
  console.error(
    `[always-ask] ${what} ${approval.waiting!.type} ${approval.waiting!.ref} about approval ${approval.id} failed (${failures}):`,
    err,
  );
  return failures;
}

async function endUntold(
  { approval, stuckTold }: WaitingDelivery,
  handler: WaitingWorkHandler,
): Promise<void> {
  let how: string | null;
  try {
    how = handler.end(approval);
  } catch (err) {
    if (countFailure(approval, 'ending', err) < 2 * MAX_TELL_TRIES || stuckTold) return;
    const told = await notifyUndelivered(
      approval,
      'It will not be done, but what waited for it could not be ended yet and may still hold its place. Agent Hub keeps trying.',
      `${APPROVAL_UNDELIVERED_EVENT}:${approval.id}:stuck`,
    );
    if (told) markStuckTold(approval.id);
    return;
  }
  if (how === null) {
    markWaitingTold(approval.id);
    return;
  }
  markWaitingUndelivered(approval.id, how);
  if (await notifyUndelivered(approval, how)) markWaitingTold(approval.id);
}

/**
 * What an answered request was for did not happen, and nothing tries it again.
 * The notice to the project's owner is stored, and sent again until it gets through.
 */
export async function reportUndelivered(approval: ApprovalRequest, how: string): Promise<void> {
  markWaitingUndelivered(approval.id, how);
  await tell(approval.id);
}

setWaitingSettledListener((approval) => {
  announceSettled(approval);
  void tell(approval.id);
});

/** Deny what nobody answered within a day, and tell work that has not heard its answer. */
export async function sweepWaitingApprovals(now: number = Date.now()): Promise<void> {
  const orgId = getActiveOrgId();
  for (const { id } of listExpiredWaiting(orgId, now)) {
    const settled = settleApprovalRequest(id, { status: 'denied', resolution: 'timeout' }, now);
    if (settled) announceSettled(settled);
  }
  for (const approval of listUntoldWaiting(orgId)) await tell(approval.id);
}
