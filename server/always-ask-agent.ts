/**
 * An agent's `approval` request for an action its project always asks a person
 * about. A person who is in the chat answers there, with the turn parked, and no
 * saved rule or session grant answers for them. With no person behind the turn,
 * the request goes to the person automatic work reports to and the turn may end:
 * the session is woken with the answer.
 *
 * For a session that runs on a person's desktop app this still runs on the Hub
 * (`desktop-runner/hub-approvals.ts`).
 *
 * What the Hub never does, such as a refund, is refused before anyone is asked
 * (`billing/buyer-actions.ts`).
 *
 * Any other request, and every request on a project without the self-running
 * option, is `runApprovalReActStep` unchanged.
 */
import { requirePersonFor, registerWaitingWork, settleWaitingWork } from './always-ask.js';
import { askedKindOfAction, getAlwaysAskKind } from './always-ask-kinds.js';
import {
  parseApprovalInput,
  runApprovalReActStep,
  type ApprovalContext,
  type ApprovalDeps,
  type ApprovalReActInput,
  type ApprovalStepOutcome,
  unparkApprovalRequest,
} from './approval-requests.js';
import { buyerActionRefusal } from './billing/buyer-actions.js';
import type { ApprovalRequest } from './approvals-store.js';
import type { DesktopTurnSource } from './desktop-runner/turn-policy.js';
import { lastMessageFromPerson } from './message-person.js';
import { runInOrg, type OrgContext } from './org-context.js';
import { currentOrg } from './org-work.js';
import { automaticWorkRefusal } from './project-autonomy.js';
import { heldForNewOwner } from './project-autonomy-owner.js';
import { getSessionOwner } from './session-ownership.js';
import type { ChatMessage, Project, SessionRow } from './types.js';

/** `waiting.type` of a session whose agent asked and ended its turn. */
export const WAITING_SESSION = 'session';

export interface ApprovalActionDeps extends Omit<ApprovalDeps, 'orgId' | 'askKind'> {
  /**
   * The organization the turn began in, for a self-running project. Without it the
   * active one counts, which can be another by the time an agent asks.
   */
  org?: OrgContext | null;
}

export async function runApprovalAction(
  input: ApprovalReActInput,
  ctx: ApprovalContext,
  { org: turnOrg, ...deps }: ApprovalActionDeps,
  project: Project | null | undefined,
): Promise<ApprovalStepOutcome> {
  if (!project?.autonomy) return runApprovalReActStep(input, ctx, deps);
  const refusal = buyerActionRefusal(project, input);
  if (refusal) return refusal;
  const org = turnOrg ?? currentOrg();
  // Who sent the last message and which saved rules apply are read there too.
  return runInOrg(org, () => approvalInOrg(input, ctx, deps, project, org.orgId));
}

async function approvalInOrg(
  input: ApprovalReActInput,
  ctx: ApprovalContext,
  deps: ApprovalDeps,
  project: Project,
  orgId: string,
): Promise<ApprovalStepOutcome> {
  if (!project.autonomy!.enabled) return runApprovalReActStep(input, ctx, { ...deps, orgId });
  const parsed = parseApprovalInput(input);
  if ('error' in parsed) return parsed.error;
  const askKind = askedKindOfAction(project, parsed.action);
  if (!askKind || lastMessageFromPerson(ctx.sessionId) || deps.isCancelled?.()) {
    return runApprovalReActStep(input, ctx, { ...deps, askKind, orgId });
  }

  const agentName = ctx.agentName || 'An agent';
  requirePersonFor(project, askKind, {
    action: parsed.action,
    target: parsed.target,
    domain: parsed.domain,
    evidence: [
      `${agentName} wants to ${parsed.action} ${parsed.target}.`,
      parsed.details || 'The agent gave no details.',
    ].join('\n'),
    askedBy: ctx.sessionName ? `${agentName} in "${ctx.sessionName}"` : agentName,
    waiting: { type: WAITING_SESSION, ref: ctx.sessionId },
    agent: { id: ctx.agentId, name: ctx.agentName ?? null },
    session: { id: ctx.sessionId, name: ctx.sessionName ?? null },
    orgId,
  });
  return {
    markdown: [
      '## Approval',
      '',
      `\`${parsed.action}\` on ${parsed.target} waits for a person: this project always asks before "${getAlwaysAskKind(askKind)!.label}". They have been asked and may take up to 24 hours. Do not perform it, ask again or look for another way.`,
      'Go on with work that does not need it, or end your turn. This session is started again with the answer.',
    ].join('\n'),
    hostExit: 0,
    hostDetail: 'waiting_for_person',
  };
}

/**
 * The turn a person was being asked in is lost, not stopped: keep the request
 * open, and start the session again with the answer.
 */
export function leaveRequestToSession(approvalId: string, sessionId: string): boolean {
  return unparkApprovalRequest(approvalId, { type: WAITING_SESSION, ref: sessionId });
}

type WakeMessage = ChatMessage & {
  _backgroundShellWake: true;
  _onUserMessagePersisted: (accepted: boolean) => void;
};

export interface AlwaysAskAgentDeps {
  findProject: (id: string) => Project | null | undefined;
  getSession: (id: string) => SessionRow | undefined;
  isSessionBusy: (id: string) => boolean;
  isSessionFinalizing: (id: string) => boolean;
  isAwaitingUser: (id: string) => boolean;
  /**
   * The turn source a session that runs on a desktop machine needs, or `wait`
   * while that machine cannot take the turn. Null for a session the Hub runs.
   */
  desktopTurn?: (session: SessionRow) => DesktopTurnSource | 'wait' | null;
  dispatchChat: (msg: WakeMessage) => Promise<unknown> | unknown;
  /** Store a system note in the session. */
  postNote: (sessionId: string, text: string) => void;
}

export function answerMessage(approval: ApprovalRequest): string {
  const what = `\`${approval.action}\` on ${approval.target}`;
  if (approval.status === 'allowed') {
    return `A person allowed ${what}, which you asked for earlier. Agent Hub started this turn to tell you. Do exactly that, once, without requesting approval for it again. Anything else that needs approval needs its own request.`;
  }
  const end =
    'Do not perform it, ask for it again or find another way to do it. Go on with anything that does not need it, and say what was not done.';
  return approval.resolution === 'timeout'
    ? `Nobody answered your request for ${what} within 24 hours, so it was denied. ${end}`
    : `A person denied ${what}, which you asked for earlier. ${end}`;
}

/**
 * Start a turn in the session that asked, or false while it cannot take one.
 * Throws when the session is gone, since nobody hears the answer then.
 */
export async function wakeAskingSession(
  deps: AlwaysAskAgentDeps,
  approval: ApprovalRequest,
): Promise<boolean> {
  const sessionId = approval.waiting!.ref;
  const session = deps.getSession(sessionId);
  if (!session || session.deleted_at) throw new Error('the session that asked no longer exists');
  // An answer is a person's go-ahead. A day passing is not, so a pause holds that turn.
  const project = approval.projectId ? deps.findProject(approval.projectId) : null;
  if (
    approval.resolution === 'timeout' &&
    project &&
    automaticWorkRefusal(project, 'approval_wake', session.name ?? sessionId)
  ) {
    return false;
  }
  if (heldForNewOwner(project, getSessionOwner(sessionId))) return false;
  if (
    deps.isSessionBusy(sessionId) ||
    deps.isSessionFinalizing(sessionId) ||
    deps.isAwaitingUser(sessionId)
  ) {
    return false;
  }
  const source = deps.desktopTurn?.(session) ?? null;
  if (source === 'wait') return false;
  return new Promise<boolean>((resolve, reject) => {
    // The dispatch lasts the whole turn; the stored message is what counts.
    Promise.resolve(
      deps.dispatchChat({
        type: 'chat',
        agentId: session.agent_id,
        sessionId,
        content: answerMessage(approval),
        _backgroundShellWake: true,
        ...(source ? { _desktopTurnSource: { ...source, ref: approval.id } } : {}),
        _onUserMessagePersisted: resolve,
      }),
    ).then(() => resolve(true), reject);
  });
}

/**
 * The session cannot be started with the answer. Its agent was told not to act
 * without one, so nothing happens; the note says so to whoever reads the chat.
 */
function endAskingSession(deps: AlwaysAskAgentDeps, approval: ApprovalRequest): string {
  const session = deps.getSession(approval.waiting!.ref);
  if (!session || session.deleted_at) {
    return 'The session that asked no longer exists, so it was not done.';
  }
  const how = 'The agent was not told to go ahead, so it was not done.';
  deps.postNote(
    session.id,
    `Agent Hub could not pass on the answer to the request for \`${approval.action}\` on ${approval.target}. ${how} If it is still wanted, the agent has to request approval again.`,
  );
  return how;
}

export function initAlwaysAskAgent(deps: AlwaysAskAgentDeps): () => void {
  return registerWaitingWork(WAITING_SESSION, {
    tell: (approval) => wakeAskingSession(deps, approval),
    end: (approval) => endAskingSession(deps, approval),
  });
}

/** The session is archived or deleted, so nothing would act on an answer. */
export function withdrawSessionRequests(sessionId: string): void {
  settleWaitingWork({ type: WAITING_SESSION, ref: sessionId }, 'withdrawn');
}
