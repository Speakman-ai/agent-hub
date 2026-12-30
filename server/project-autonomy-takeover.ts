/**
 * A person makes themselves the one a self-running project's automatic work
 * runs as and reports to. Nobody can do it for someone else.
 *
 * What already waits for the previous person moves along: approvals asked of
 * them, and the sessions and deploys that wait for an answer or have one they
 * did not hear yet. An answer already given, or a day that passed, stands. Work that is running keeps the
 * identity it started with; an epic's manager changes hands at its next wake.
 */
import { announceApproval } from './always-ask.js';
import { WAITING_SESSION } from './always-ask-agent.js';
import type { ApprovalRequest } from './approvals-store.js';
import { moveWaitingApprovals } from './approvals-store.js';
import { AUTONOMY_OWNER_CHANGED_EVENT } from './autonomy-owner-event.js';
import { getStmts } from './db.js';
import { DEPLOYMENT_WAITING_TYPE } from './deploy/deploy-orchestrator.js';
import { reassignWaitingDeployments } from './deploy/deployment-store.js';
import { pendingEpicStartApprovals } from './epic-plan-approval.js';
import { postSessionSystemNote } from './finalize/desktop-reviewer.js';
import { lastMessageFromPerson } from './message-person.js';
import { handleBroadcastForNotifications } from './notification-fanout.js';
import { getActiveOrgId, getOrgsDb } from './orgs.js';
import { autonomyOwnerProblem } from './project-autonomy-owner.js';
import { getSessionOwner, setSessionOwner } from './session-ownership.js';
import type { BroadcastFn, Project, SessionRow } from './types.js';
import { getUserById } from './users-store.js';

/**
 * `store` saves `userId` as the new owner. The caller has checked that they may
 * take over, and starts the held work afterwards.
 */
export function takeOverAutomaticWork(
  project: Project,
  userId: string,
  deps: { store: () => void; broadcast: BroadcastFn },
): void {
  const previous = project.autonomy?.ownerUserId ?? null;
  const previousGone = autonomyOwnerProblem(project, previous) !== null;
  // Both or neither: a request left with someone who is gone could never be answered.
  const moved = getOrgsDb().transaction(() => {
    const approvals = moveWaitingApprovals({
      orgId: getActiveOrgId(),
      projectId: project.id,
      fromUserId: previous,
      toUserId: userId,
      alsoIds: pendingEpicStartApprovals(),
      // Asked in the previous person's own chat, on a computer that then disconnected.
      keep: (a) =>
        !previousGone &&
        a.waiting?.type === WAITING_SESSION &&
        lastMessageFromPerson(a.waiting.ref),
    });
    deps.store();
    return approvals;
  })();

  const attempt = (what: string, work: () => void) => {
    try {
      work();
    } catch (err) {
      console.error(`[autonomy] ${project.id}: takeover: ${what} failed:`, err);
    }
  };
  // An agent's deploy carries the user of its session or key, not always the previous owner.
  attempt('moving the waiting deploys', () =>
    reassignWaitingDeployments({
      projectId: project.id,
      fromUserId: previous,
      toUserId: userId,
      alsoIds: moved
        .filter((a) => a.waiting?.type === DEPLOYMENT_WAITING_TYPE)
        .map((a) => a.waiting!.ref),
    }),
  );
  for (const approval of moved) {
    if (previousGone) {
      attempt('moving a waiting session', () =>
        moveAskingSession(approval, previous, userId, deps.broadcast),
      );
    }
    if (approval.status === 'pending') announceMoved(project, approval);
  }
  if (previous && !previousGone) tellPrevious(project, previous, userId, deps.broadcast);
}

/**
 * The answer starts a turn in the session that asked, which uses the sign-ins
 * of its owner. One on a person's own computer cannot run for anyone else.
 */
function moveAskingSession(
  approval: ApprovalRequest,
  previous: string | null,
  userId: string,
  broadcast: BroadcastFn,
): void {
  if (approval.waiting?.type !== WAITING_SESSION) return;
  const stmts = getStmts();
  const session = stmts.getSession.get(approval.waiting.ref) as SessionRow | undefined;
  if (!session || session.runner_kind || getSessionOwner(session.id) !== previous) return;
  setSessionOwner(session.id, userId);
  postSessionSystemNote(
    { stmts, broadcast },
    session.id,
    'Someone else took over the automatic work of this project, so this session now runs as them.',
  );
}

function announceMoved(project: Project, approval: ApprovalRequest): void {
  const agent = project.agents?.find((a) => a.id === approval.agentId);
  announceApproval(project, approval, {
    agent: approval.agentId ? { id: approval.agentId, name: agent?.name ?? null } : null,
    session: approval.sessionId ? { id: approval.sessionId, name: null } : null,
    ...(approval.waiting?.type === DEPLOYMENT_WAITING_TYPE && {
      route: `#/deployments/${encodeURIComponent(project.id)}`,
    }),
  });
}

function tellPrevious(
  project: Project,
  previous: string,
  userId: string,
  broadcast: BroadcastFn,
): void {
  const name = getUserById(userId)?.username ?? 'Someone else';
  void handleBroadcastForNotifications(
    {
      type: AUTONOMY_OWNER_CHANGED_EVENT,
      projectId: project.id,
      title: `${name} took over ${project.name}`,
      message:
        'Automatic work in this project now runs as them instead of you. Approvals and reports go to them.',
      sourceKey: `${AUTONOMY_OWNER_CHANGED_EVENT}:${project.id}:${project.autonomy?.ownerChanges?.at(-1)?.at}`,
      notifyUserIds: [previous],
    },
    { broadcast },
  ).catch((err: unknown) => {
    console.error(`[autonomy] ${project.id}: telling the previous owner failed:`, err);
  });
}
