/**
 * The Hub side of the agent's `approval` tool for desktop-run sessions.
 *
 * The machine's copy of a project does not say whether it is self-running or
 * which actions always wait for a person, so on a project created with that
 * option it sends each request here (`approvals: 'hub'` on the turn). A listed
 * action goes through `runApprovalAction`, as it would for a session the Hub
 * runs, and so does one the Hub never does and refuses. Anything else is answered `local`: the machine asks its own person.
 *
 * A request a person is being asked in the chat outlives the machine's
 * connection: it stays open, and the answer starts the session again.
 */
import type {
  HubApprovalRequestReplyFrame,
  TurnApprovals,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { leaveRequestToSession, runApprovalAction } from '../always-ask-agent.js';
import { askedKindOfAction } from '../always-ask-kinds.js';
import { buyerActionRefusal } from '../billing/buyer-actions.js';
import { approvalGranted, cancelApprovalRequest } from '../approval-requests.js';
import { currentOrg } from '../org-work.js';
import type { Project, SessionRow } from '../types.js';
import { runnerSessionContext, type DesktopSitePolicyHubDeps } from './hub-site-policy.js';
import type { DesktopRunnerRegistry, RunnerApprovalFrame } from './registry.js';
import { desktopAutomationCheck, desktopRunnerTarget } from './session-runner.js';
import type { DesktopTurnSource } from './turn-policy.js';

export interface DesktopApprovalsHubDeps extends Pick<
  DesktopSitePolicyHubDeps,
  'getSession' | 'ownerOf' | 'agentOf' | 'broadcast' | 'logger'
> {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendApprovalReply'>;
  findProject(projectId: string): Project | null | undefined;
  /** Approval timeout; defaults to the approvals module's 24 hours. */
  timeoutMs?: number;
}

/** What a desktop-run turn is told about its project's approvals. */
export function turnApprovalsFor(project: Project): {
  approvals: TurnApprovals;
  requiresHubApprovals: boolean;
} {
  // The option is set at creation only, so `local` cannot go stale mid-turn.
  // While it is turned off the Hub still answers, in case it is turned on.
  return {
    approvals: project.autonomy ? 'hub' : 'local',
    requiresHubApprovals: project.autonomy?.enabled === true,
  };
}

export function createDesktopApprovalsHub(deps: DesktopApprovalsHubDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  // Requests a person is being asked in the chat, by runner request; the
  // approval id once raised.
  const parked = new Map<
    string,
    { sessionId: string; approvalId: string | null; cancelled: boolean }
  >();
  const keyOf = (userId: string, machineId: string, requestId: string) =>
    `${userId}\n${machineId}\n${requestId}`;

  async function answer(
    userId: string,
    machineId: string,
    frame: Extract<RunnerApprovalFrame, { type: 'approval-request' }>,
  ): Promise<void> {
    const reply = (r: Omit<HubApprovalRequestReplyFrame, 'type' | 'requestId' | 'sessionId'>) => {
      const sent = deps.registry.sendApprovalReply(userId, machineId, {
        type: 'approval-request-reply',
        requestId: frame.requestId,
        sessionId: frame.sessionId,
        ...r,
      });
      if (!sent) logger.warn(`[desktop-runner] approval reply for ${frame.sessionId} not sent`);
    };
    // Its session is looked up in the active organization, so the request belongs to that one.
    const org = currentOrg();
    const ctx = runnerSessionContext(deps, userId, machineId, frame.sessionId);
    if (!ctx) {
      reply({ outcome: 'error', markdown: 'the session was not found on the Hub' });
      return;
    }
    const key = keyOf(userId, machineId, frame.requestId);
    const state = { sessionId: ctx.sessionId, approvalId: null as string | null, cancelled: false };
    parked.set(key, state);
    try {
      const project = ctx.projectId ? deps.findProject(ctx.projectId) : null;
      if (!project) throw new Error('its project was not found');
      const input = { op: 'request', ...frame };
      if (!askedKindOfAction(project, frame.action) && !buyerActionRefusal(project, input)) {
        reply({ outcome: 'local' });
        return;
      }
      const outcome = await runApprovalAction(
        {
          op: 'request',
          action: frame.action,
          target: frame.target,
          details: frame.details,
          domain: frame.domain,
        },
        ctx,
        {
          broadcast: deps.broadcast,
          org,
          isCancelled: () => state.cancelled,
          onPending: (a) => {
            state.approvalId = a.id;
          },
          ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
        },
        project,
      );
      reply({
        outcome: approvalGranted(outcome) ? 'granted' : 'not_granted',
        markdown: outcome.markdown,
        hostDetail: outcome.hostDetail,
        hostExit: outcome.hostExit,
      });
    } catch (err) {
      reply({
        outcome: 'error',
        markdown: `the Hub could not check the request: ${(err as Error)?.message || 'unknown error'}`,
      });
    } finally {
      parked.delete(key);
    }
  }

  const onFrame = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerApprovalFrame;
  }) => {
    if (frame.type === 'approval-request') {
      void answer(userId, machineId, frame);
      return;
    }
    // The key carries the runner's identity, so only the one that asked can cancel.
    const state = parked.get(keyOf(userId, machineId, frame.requestId));
    if (!state || state.sessionId !== frame.sessionId) return;
    state.cancelled = true;
    if (state.approvalId) cancelApprovalRequest(state.approvalId, 'stopped');
  };
  const onDisconnect = (info: { userId: string; machineId: string }) => {
    const prefix = keyOf(info.userId, info.machineId, '');
    for (const [key, state] of [...parked]) {
      if (key.startsWith(prefix) && state.approvalId) {
        leaveRequestToSession(state.approvalId, state.sessionId);
      }
    }
  };
  deps.registry.on('approval-request', onFrame);
  deps.registry.on('disconnect', onDisconnect);
  return {
    dispose() {
      deps.registry.off('approval-request', onFrame);
      deps.registry.off('disconnect', onDisconnect);
    },
  };
}

/**
 * How the answer to a stored request reaches a desktop-run session: the turn
 * source it needs there, or `wait` while the machine cannot take the turn, so
 * the answer is kept instead of expiring with a held turn. Null for a session
 * the Hub runs.
 */
export function approvalAnswerTurn(
  session: SessionRow,
  deps: {
    registry: DesktopRunnerRegistry;
    ownerOf(sessionId: string): string | null;
    /** Why an epic worker may not resume on its machine now, or null. */
    workerRefusal?(sessionId: string, source: DesktopTurnSource['kind']): string | null;
  },
): DesktopTurnSource | 'wait' | null {
  const target = desktopRunnerTarget(session);
  if (!target) return null;
  const owner = deps.ownerOf(session.id);
  const source: DesktopTurnSource = { kind: 'approval-answer', actingForUserId: owner };
  const check = desktopAutomationCheck(session, owner, source, deps.registry);
  if (
    !owner ||
    check?.decision.action !== 'allow' ||
    !deps.registry.supports(owner, target.machineId, 'hub-approvals') ||
    deps.workerRefusal?.(session.id, source.kind)
  ) {
    return 'wait';
  }
  return source;
}
