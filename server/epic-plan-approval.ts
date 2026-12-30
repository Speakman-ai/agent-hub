/**
 * A person's approval of an epic's plan, given by starting the epic.
 *
 * On a supervised project automatic dispatch offers no cards of an epic
 * without one. `autonomous_enabled_by` cannot tell: an agent's key resolves to
 * the user it acts for, so an agent's start stores the same id as that
 * person's. Only projects created with the self-running option get a row.
 */
import type { Request } from 'express';
import type { AuthenticatedRequest } from './auth.js';
import { getDb } from './db.js';
import { registerAutomaticWorkCheck } from './project-autonomy.js';
import { isAgentCaller } from './routes/approvals.js';
import type { Project } from './types.js';

export const PLAN_APPROVAL_REQUIRED = 'plan_approval_required';

/**
 * Set by the desktop app's Hub gateway: whether the call it passes on came from
 * the person's window or from an agent. Both carry the person's own API key.
 */
export const GATEWAY_CALLER_HEADER = 'x-agent-hub-gateway-caller';

/**
 * Whether a person sent this start. A call with a person's API key counts only
 * when the gateway says so: a desktop app too old to say may be passing on an
 * agent's call.
 */
export function isPersonStart(req: Request): boolean {
  if (isAgentCaller(req)) return false;
  const caller = req.get(GATEWAY_CALLER_HEADER);
  return (req as AuthenticatedRequest).authViaUserApiKey ? caller === 'person' : caller !== 'agent';
}

/** A person started the epic. Kept while the option is off, in case it is turned on. */
export function recordEpicPlanApproval(project: Project, epicId: string, userId: string): void {
  if (!project.autonomy) return;
  getDb()
    .prepare(
      `INSERT INTO epic_plan_approvals (epic_id, approved_by) VALUES (?, ?)
       ON CONFLICT(epic_id) DO UPDATE SET
         approved_by = excluded.approved_by, approved_at = datetime('now')`,
    )
    .run(epicId, userId);
}

/** The epic went back to planning, so what a person approved may change. */
export function clearEpicPlanApproval(project: Project | null | undefined, epicId: string): void {
  if (!project?.autonomy) return;
  getDb().prepare('DELETE FROM epic_plan_approvals WHERE epic_id = ?').run(epicId);
}

export function epicPlanApproved(epicId: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM epic_plan_approvals WHERE epic_id = ?').get(epicId);
}

registerAutomaticWorkCheck('plan_approval', (project, _kind, { epicId }) =>
  epicId && project.autonomy?.level === 'supervised' && !epicPlanApproved(epicId)
    ? PLAN_APPROVAL_REQUIRED
    : null,
);
