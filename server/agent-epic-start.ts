/**
 * What an agent may do about epics on a project created with the self-running
 * option when no person is behind its turn. {@link agentEpicDecision} is the
 * one place that decides; every route and server caller that creates or starts
 * an epic for an agent asks it.
 *
 *   - option turned off: neither, `person_required`;
 *   - `supervised`: create, and ask a person to allow the start;
 *   - `self_running`: both, with one agent-started epic running at a time.
 *
 * A project without the option is never refused anything here.
 */
import type { Request } from 'express';
import { reportUndelivered } from './always-ask.js';
import { requestHostApproval } from './approval-requests.js';
import type { ApprovalRequest } from './approvals-store.js';
import type { AuthenticatedRequest } from './auth.js';
import { callerAgentSessionId } from './epic-build-mode-guard.js';
import {
  epicPlanApproved,
  epicStartsOnBoard,
  GATEWAY_CALLER_HEADER,
  GATEWAY_CALLER_SESSION_HEADER,
  pendingEpicStartApproval,
  PLAN_APPROVAL_REQUIRED,
  setPendingEpicStartApproval,
  type AgentEpicStarter,
} from './epic-plan-approval.js';
import { epicIsRunning } from './epic-worker-manager.js';
import { postSessionSystemNote } from './finalize/desktop-reviewer.js';
import { lastMessageFromPerson } from './message-person.js';
import { getActiveOrgId } from './orgs.js';
import {
  automaticWorkOwner,
  automaticWorkRefusal,
  automaticWorkRefusalDetail,
} from './project-autonomy.js';
import { getSessionOwner } from './session-ownership.js';
import type { KanbanCardRow, KanbanEpicRow, Project, SessionRow, Stmts } from './types.js';

export const PERSON_REQUIRED = 'person_required';
export const AGENT_EPIC_ALREADY_RUNNING = 'agent_epic_already_running';
/** With a space: an agent's own approval requests cannot carry this action. */
export const START_EPIC_APPROVAL_ACTION = 'start epic';

/** An agent's start that did not happen: refused, or 202 while a person is asked. */
export type AgentEpicStartRefusal =
  | { ok: false; status: 403 | 409; code: string; error: string }
  | {
      ok: false;
      status: 202;
      code: typeof PLAN_APPROVAL_REQUIRED;
      error: string;
      approvalId: string;
    };

export type AgentEpicDecision =
  | { outcome: 'allowed' }
  | { outcome: 'needs_approval' }
  | { outcome: 'refused'; refusal: Extract<AgentEpicStartRefusal, { status: 403 | 409 }> };

function refused(status: 403 | 409, code: string, error: string): AgentEpicDecision {
  return { outcome: 'refused', refusal: { ok: false, status, code, error } };
}

/**
 * The session an agent's call comes from, or null when it names none. A call
 * through the desktop gateway carries it in the gateway's own header. A session
 * id in the body or path is what the call is about, not who makes it.
 */
export function agentCallerSession(req: Request): string | null {
  const own = callerAgentSessionId(req);
  if (own) return own;
  const { authViaUserApiKey, authUserId } = req as AuthenticatedRequest;
  if (!authViaUserApiKey || !authUserId || req.get(GATEWAY_CALLER_HEADER) !== 'agent') return null;
  const sessionId = req.get(GATEWAY_CALLER_SESSION_HEADER)?.trim();
  return sessionId && getSessionOwner(sessionId) === authUserId ? sessionId : null;
}

/** An epic an agent started on this board that is still running, besides `exceptEpicId`. */
function runningAgentEpic(
  stmts: Pick<Stmts, 'getKanbanEpic' | 'getKanbanPhasesByEpic'>,
  boardId: string,
  exceptEpicId: string,
): KanbanEpicRow | null {
  for (const start of epicStartsOnBoard(boardId)) {
    if (!start.agent_started || start.epic_id === exceptEpicId) continue;
    const epic = stmts.getKanbanEpic.get(start.epic_id) as KanbanEpicRow | undefined;
    // Completing, stopping and planning all turn off the epic and its phases.
    if (epic && epicIsRunning(stmts, epic)) return epic;
  }
  return null;
}

/**
 * Whether an agent may create or start an epic now. `sessionId` is the session
 * its turn runs in; a turn answering a signed-in person's message is that
 * person's and always allowed. Call it only for a request that is not a
 * person's own (`isPersonStart`), and start in the same synchronous step, so
 * two starts cannot both find no epic running.
 */
export function agentEpicDecision(
  stmts: Pick<Stmts, 'getKanbanEpic' | 'getKanbanPhasesByEpic'>,
  project: Project,
  ask: { sessionId: string | null } & (
    | { action: 'create' }
    | { action: 'start'; epic: KanbanEpicRow }
  ),
): AgentEpicDecision {
  const { autonomy } = project;
  if (!autonomy) return { outcome: 'allowed' };
  if (ask.sessionId && lastMessageFromPerson(ask.sessionId)) return { outcome: 'allowed' };
  if (!autonomy.enabled) {
    return refused(
      403,
      PERSON_REQUIRED,
      `Self-running is turned off on this project, so a person has to ${ask.action} the epic.`,
    );
  }
  // Without the epic: whether its plan is approved is asked below.
  const held = automaticWorkRefusal(
    project,
    'epic',
    ask.action === 'start' ? `${ask.epic.name}: agent start` : 'agent create',
  );
  if (held) {
    const detail = automaticWorkRefusalDetail(project, held);
    return refused(
      409,
      held,
      `Automatic work on this project is held (${held}).${detail ? ` ${detail}` : ''}`,
    );
  }
  if (ask.action === 'create') return { outcome: 'allowed' };
  if (autonomy.level === 'supervised') {
    return { outcome: epicPlanApproved(ask.epic.id) ? 'allowed' : 'needs_approval' };
  }
  const running = runningAgentEpic(stmts, ask.epic.board_id, ask.epic.id);
  if (running) {
    return refused(
      409,
      AGENT_EPIC_ALREADY_RUNNING,
      `"${running.name}" was started by an agent and is still running. Start this epic when that one is complete or stopped.`,
    );
  }
  return { outcome: 'allowed' };
}

/**
 * {@link agentEpicDecision} for a start that does not go through an Epic mode
 * session (Run phase, turning the epic on). Those cannot ask for an approval,
 * so a plan nobody approved is refused with the way to ask.
 */
export function agentEpicStartRefusal(
  stmts: Pick<Stmts, 'getKanbanEpic' | 'getKanbanPhasesByEpic'>,
  project: Project,
  epic: KanbanEpicRow,
  sessionId: string | null,
): Extract<AgentEpicStartRefusal, { status: 403 | 409 }> | null {
  const decision = agentEpicDecision(stmts, project, { action: 'start', epic, sessionId });
  if (decision.outcome === 'refused') return decision.refusal;
  if (decision.outcome === 'allowed') return null;
  return {
    ok: false,
    status: 409,
    code: PLAN_APPROVAL_REQUIRED,
    error:
      'A person has to approve this plan first. Ask by starting the epic from its Epic mode session: POST /api/sessions/{sessionId}/start-epic.',
  };
}

/**
 * Ask the person automatic work runs as to allow this start, and start the
 * epic as them once they do. One request per epic waits at a time; asking
 * again returns it. It ends unanswered after a day, on a Stop in the session,
 * or when the Hub restarts, and the agent may then ask again.
 */
export function requestEpicStartApproval(
  deps: { stmts: Stmts; broadcast: (data: Record<string, unknown>) => void },
  args: {
    project: Project;
    epic: KanbanEpicRow;
    session: SessionRow;
    agent: AgentEpicStarter;
    /** Who is asked when the project stores no owner (an install with no sign-in). */
    fallbackOwnerUserId: string;
    start: (approverUserId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  },
): Extract<AgentEpicStartRefusal, { status: 202 }> {
  const { project, epic, session, agent } = args;
  const waiting = (approvalId: string) =>
    ({
      ok: false,
      status: 202,
      code: PLAN_APPROVAL_REQUIRED,
      approvalId,
      error:
        'A person has been asked to approve this plan. The epic starts when they allow it; do not start it again.',
    }) as const;
  const pending = pendingEpicStartApproval(epic.id);
  if (pending) return waiting(pending);

  const ownerUserId = automaticWorkOwner(project) ?? args.fallbackOwnerUserId;
  const agentName = agentNameIn(project, agent.agentId);
  const cards = deps.stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
  const phases = deps.stmts.getKanbanPhasesByEpic.all(epic.id);
  let approvalId = '';
  const answered = requestHostApproval(
    {
      profileId: null,
      action: START_EPIC_APPROVAL_ACTION,
      target: epic.name,
      domain: null,
      details: `${agentName ?? 'An agent'} planned this epic: ${phases.length} phase(s), ${cards.length} ticket(s). Allowing it approves the plan and starts the first phase.`,
    },
    {
      sessionId: session.id,
      ownerUserId,
      agentId: agent.agentId ?? session.agent_id,
      agentName,
      projectId: project.id,
      sessionName: session.name,
    },
    {
      broadcast: deps.broadcast,
      orgId: getActiveOrgId(),
      onPending: (approval) => {
        approvalId = approval.id;
        setPendingEpicStartApproval(epic.id, approval.id);
      },
    },
  );
  const settle = async (approval: ApprovalRequest) => {
    setPendingEpicStartApproval(epic.id, null);
    if (approval.status === 'cancelled') return;
    const note = (text: string) => postSessionSystemNote(deps, session.id, text);
    if (approval.status !== 'allowed') {
      note(
        approval.resolution === 'timeout'
          ? `Nobody answered the request to start "${epic.name}", so it did not start.`
          : `The request to start "${epic.name}" was denied. The epic did not start.`,
      );
      return;
    }
    let error: string;
    try {
      const result = await args.start(approval.resolvedBy ?? ownerUserId);
      if (result.ok) return;
      error = result.error;
    } catch (err) {
      console.error(`[autonomy] starting approved epic ${epic.id} failed:`, err);
      // It can fail after the epic started, e.g. while telling open clients.
      if (epicIsRunning(deps.stmts, epic)) return;
      error = err instanceof Error ? err.message : String(err);
    }
    // Nothing tries again, so the approval cannot start the epic later.
    const how = `The epic did not start: ${error}`;
    try {
      await reportUndelivered(
        approval,
        `${how.replace(/[.\s]+$/, '')}. Start it again if it is still wanted.`,
      );
    } finally {
      note(`"${epic.name}" was approved but did not start: ${error}`);
    }
  };
  void answered.then(settle).catch((err: unknown) => {
    console.error(`[autonomy] start approval for epic ${epic.id} failed:`, err);
  });
  return waiting(approvalId);
}

function agentNameIn(project: Project, agentId: string | null): string | null {
  return project.agents?.find((a) => a.id === agentId)?.name ?? null;
}
