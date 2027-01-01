/**
 * Who started an epic, and with it a person's approval of its plan, given by
 * starting the epic or by allowing an agent's request to start it.
 *
 * On a supervised project automatic dispatch offers no cards of an epic
 * without one. `autonomous_enabled_by` cannot tell: an agent's key resolves to
 * the user it acts for, so an agent's start stores the same id as that
 * person's. Only projects created with the self-running option get a row.
 */
import { cancelApprovalRequest } from './approval-requests.js';
import { getDb } from './db.js';
import { stampProductEpicStart } from './product-owner-store.js';
import { registerAutomaticWorkCheck } from './project-autonomy.js';
import type { Project } from './types.js';

export { GATEWAY_CALLER_HEADER, isPersonStart } from './person-caller.js';

export const PLAN_APPROVAL_REQUIRED = 'plan_approval_required';

/**
 * Set by the desktop app's Hub gateway on an agent's call: the Hub session the agent runs
 * in, which the gateway checked. Not the ordinary session header, which other
 * routes act on.
 */
export const GATEWAY_CALLER_SESSION_HEADER = 'x-agent-hub-gateway-caller-session';

/** The agent that started an epic, and the session it did so from. */
export interface AgentEpicStarter {
  agentId: string | null;
  sessionId: string | null;
}

/** Start epic approvals waiting for an answer, by epic. */
const pendingApprovals = new Map<string, string>();

export function pendingEpicStartApproval(epicId: string): string | null {
  return pendingApprovals.get(epicId) ?? null;
}

export function pendingEpicStartApprovals(): string[] {
  return [...pendingApprovals.values()];
}

export function setPendingEpicStartApproval(epicId: string, approvalId: string | null): void {
  if (approvalId) pendingApprovals.set(epicId, approvalId);
  else pendingApprovals.delete(epicId);
}

function withdrawPendingApproval(epicId: string, why: string): void {
  const id = pendingApprovals.get(epicId);
  if (id) cancelApprovalRequest(id, why);
}

/**
 * Who started the epic. A person's start (`approvedBy`) approves its plan; one
 * an agent asked for and a person allowed names both. An agent's own start
 * approves nothing and keeps an approval given earlier. Leaving `agent` out
 * keeps the agent already recorded; null clears it. Kept while the option is
 * off, in case it is turned on.
 */
export function recordEpicStart(
  project: Project,
  epicId: string,
  by: { approvedBy?: string | null; agent?: AgentEpicStarter | null },
): void {
  if (!project.autonomy || (!by.approvedBy && !by.agent)) return;
  getDb()
    .prepare(
      `INSERT INTO epic_plan_approvals
         (epic_id, approved_by, approved_at, agent_started, agent_id, agent_session_id)
       VALUES (@epicId, @approvedBy, CASE WHEN @approvedBy IS NULL THEN NULL ELSE datetime('now') END,
               @agentStarted, @agentId, @agentSessionId)
       ON CONFLICT(epic_id) DO UPDATE SET
         approved_by = COALESCE(excluded.approved_by, approved_by),
         approved_at = COALESCE(excluded.approved_at, approved_at),
         agent_started = IIF(@keepAgent, agent_started, excluded.agent_started),
         agent_id = IIF(@keepAgent, agent_id, excluded.agent_id),
         agent_session_id = IIF(@keepAgent, agent_session_id, excluded.agent_session_id)`,
    )
    .run({
      epicId,
      approvedBy: by.approvedBy ?? null,
      keepAgent: by.agent === undefined ? 1 : 0,
      agentStarted: by.agent ? 1 : 0,
      agentId: by.agent?.agentId ?? null,
      agentSessionId: by.agent?.sessionId ?? null,
    });
  stampProductEpicStart(epicId);
  if (by.approvedBy) withdrawPendingApproval(epicId, 'a person started the epic');
}

/** The epic went back to planning, so what a person approved may change. */
export function clearEpicPlanApproval(project: Project | null | undefined, epicId: string): void {
  if (!project?.autonomy) return;
  getDb().prepare('DELETE FROM epic_plan_approvals WHERE epic_id = ?').run(epicId);
  withdrawPendingApproval(epicId, 'the epic went back to planning');
}

export function epicPlanApproved(epicId: string): boolean {
  return !!getDb()
    .prepare('SELECT 1 FROM epic_plan_approvals WHERE epic_id = ? AND approved_by IS NOT NULL')
    .get(epicId);
}

export interface EpicStartRow {
  epic_id: string;
  approved_by: string | null;
  agent_started: number;
  agent_id: string | null;
  agent_session_id: string | null;
}

/** The recorded starts on a board. Empty on a project without the option. */
export function epicStartsOnBoard(boardId: string): EpicStartRow[] {
  return getDb()
    .prepare(
      `SELECT s.* FROM epic_plan_approvals s
         JOIN kanban_epics e ON e.id = s.epic_id
        WHERE e.board_id = ?`,
    )
    .all(boardId) as EpicStartRow[];
}

/** The recorded start of one epic, or null. */
export function epicStart(epicId: string): EpicStartRow | null {
  return (getDb().prepare('SELECT * FROM epic_plan_approvals WHERE epic_id = ?').get(epicId) ??
    null) as EpicStartRow | null;
}

registerAutomaticWorkCheck('plan_approval', (project, _kind, { epicId }) =>
  epicId && project.autonomy?.level === 'supervised' && !epicPlanApproved(epicId)
    ? PLAN_APPROVAL_REQUIRED
    : null,
);
