/**
 * /api/me/approvals — a human answers the approvals their agents asked for,
 * and manages the always-allow rules those answers saved.
 *
 * An approval belongs to the owner of the session that raised it; only that
 * user may read or answer it. A request from a session with no owner can be
 * answered by an Admin or Owner. One from a self-running project exists only in
 * the organization it was raised in. Agents must never answer their own
 * approvals, so calls made with agent credentials (the global API key, a
 * per-session spawn key, or the `X-Agent-Hub-Session-Id` header the bundled
 * wrappers send) are refused, with one exception: the list is readable by an
 * agent of a session, and shows that session owner's approvals, so an
 * assistant can tell the person what is waiting on them.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { hasAtLeastRole } from '../roles.js';
import { isSingleSessionId, readSessionIdHeader } from '../kanban-caller-session.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import {
  ANY_APPROVAL_ACTION,
  deleteApprovalRuleForUser,
  deleteCommandApprovalRuleForUser,
  listCommandApprovalRulesForUser,
  getApprovalRequest,
  listApprovalRequestsForUser,
  listApprovalRulesForUser,
  saveApprovalRule,
  type ApprovalRequest,
  type ApprovalStatus,
} from '../approvals-store.js';
import {
  answerApprovalRequest,
  isApprovalDecision,
  normalizeApprovalAction,
  serializeApproval,
} from '../approval-requests.js';
import { getBrowserProfileForUser } from '../browser-profiles-store.js';
import { normalizeBrowserLoginDomain } from '../browser-login-handoff.js';
import { getActiveOrgId } from '../orgs.js';
import type { RouteDeps } from '../types.js';

const STATUSES: readonly ApprovalStatus[] = ['pending', 'allowed', 'denied', 'cancelled'];

export { isAgentCaller };

export interface ApprovalsRouteDeps extends Partial<Pick<RouteDeps, 'findProject'>> {
  /** Owner and name of a session, null when it does not exist. */
  sessionInfo?: (sessionId: string) => { ownerUserId: string | null; name: string | null } | null;
}

export default function createApprovalsRoutes(deps: ApprovalsRouteDeps = {}): Router {
  const router = Router();

  /** Settings shows the project name; a project that no longer resolves keeps its id. */
  function projectName(projectId: string): string {
    try {
      return deps.findProject?.(projectId)?.name || projectId;
    } catch {
      return projectId;
    }
  }

  /** The human caller's user id, or null after sending the error response. */
  function human(req: Request, res: Response): string | null {
    if (isAgentCaller(req)) {
      res.status(403).json({ error: 'Approvals must be answered by a person, not an agent' });
      return null;
    }
    const userId = (req as AuthenticatedRequest).authUserId;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return null;
    }
    return userId;
  }

  /**
   * Whose approvals a list call reads: the person calling, or for an agent the
   * owner of the session it runs in (its spawn key's session first, since that
   * binding is verified). A caller with an identity reads only its own: a
   * session it names must belong to it, so a header can't reach another
   * user's approvals. Only the global key, which carries no identity and is
   * already Owner everywhere, is trusted to name any session. Null after
   * sending the error response.
   */
  function listReader(req: Request, res: Response): string | null {
    if (!isAgentCaller(req)) return human(req, res);
    const authed = req as AuthenticatedRequest;
    const header = readSessionIdHeader(req);
    const sessionId =
      authed.authSpawnSessionId?.trim() || (isSingleSessionId(header) ? header : null);
    const owner = sessionId ? (deps.sessionInfo?.(sessionId)?.ownerUserId ?? null) : null;
    const caller = authed.authUserId ?? null;
    const trusted = caller ? owner === caller : authed.authViaApiKey === true;
    if (!owner || !trusted) {
      res.status(403).json({
        error: 'Agents can list approvals only from a session their caller owns',
      });
      return null;
    }
    return owner;
  }

  function sessionName(sessionId: string): string | null {
    try {
      return deps.sessionInfo?.(sessionId)?.name ?? null;
    } catch {
      return null;
    }
  }

  const callerOrg = (req: Request) => (req as AuthenticatedRequest).authOrgId || getActiveOrgId();

  function visibleApproval(req: Request, res: Response, userId: string): ApprovalRequest | null {
    const a = getApprovalRequest(String(req.params.approvalId ?? ''));
    const role = (req as AuthenticatedRequest).authRole;
    const allowed =
      a &&
      (!a.orgId || a.orgId === callerOrg(req)) &&
      (a.userId ? a.userId === userId : hasAtLeastRole(role, 'Admin'));
    if (!a || !allowed) {
      res.status(404).json({ error: 'Approval not found' });
      return null;
    }
    return a;
  }

  router.get('/api/me/approvals', (req: Request, res: Response) => {
    const userId = listReader(req, res);
    if (!userId) return;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (status && !STATUSES.includes(status as ApprovalStatus)) {
      res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')}` });
      return;
    }
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const approvals = listApprovalRequestsForUser(userId, {
      status: status as ApprovalStatus | undefined,
      sessionId,
      orgId: callerOrg(req),
      // Asked by a person only: an agent reads its session owner's list.
      includeUnownedAsks:
        !isAgentCaller(req) && hasAtLeastRole((req as AuthenticatedRequest).authRole, 'Admin'),
    });
    res.json({
      approvals: approvals.map((a) => ({
        ...serializeApproval(a),
        sessionName: sessionName(a.sessionId),
        projectName: a.projectId ? projectName(a.projectId) : null,
      })),
    });
  });

  router.get('/api/me/approvals/:approvalId', (req: Request, res: Response) => {
    const userId = human(req, res);
    if (!userId) return;
    const a = visibleApproval(req, res, userId);
    if (a) res.json(serializeApproval(a));
  });

  router.post('/api/me/approvals/:approvalId/answer', (req: Request, res: Response) => {
    const userId = human(req, res);
    if (!userId) return;
    const decision = (req.body as { decision?: unknown } | undefined)?.decision;
    if (!isApprovalDecision(decision)) {
      res
        .status(400)
        .json({ error: 'decision must be allow_once, always_allow, allow_session or deny' });
      return;
    }
    const a = visibleApproval(req, res, userId);
    if (!a) return;
    // An agent on a desktop asks through its gateway with the person's own key.
    if (a.askKind && !isPersonStart(req)) {
      res.status(403).json({
        error: 'This always waits for a person. Answer it in the Agent Hub app, signed in.',
      });
      return;
    }
    const result = answerApprovalRequest(a.id, decision, userId);
    if (!result.ok) {
      if (result.code === 'not_found') {
        res.status(404).json({ error: 'Approval not found' });
        return;
      }
      if (result.code === 'session_grant_unavailable') {
        res.status(400).json({ error: 'This approval cannot be allowed for the whole session' });
        return;
      }
      res.status(409).json({
        error:
          result.code === 'expired'
            ? 'This approval expired and was denied'
            : 'This approval was already answered or is no longer waiting',
        approval: result.approval ? serializeApproval(result.approval) : undefined,
      });
      return;
    }
    res.json({ approval: serializeApproval(result.approval), ruleId: result.rule?.id ?? null });
  });

  router.get('/api/me/approval-rules', (req: Request, res: Response) => {
    const userId = human(req, res);
    if (!userId) return;
    res.json({
      rules: listApprovalRulesForUser(userId),
      commandRules: listCommandApprovalRulesForUser(userId).map((r) => ({
        ...r,
        projectName: projectName(r.projectId),
      })),
    });
  });

  router.post('/api/me/approval-rules', (req: Request, res: Response) => {
    const userId = human(req, res);
    if (!userId) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const effect = body.effect ?? 'require';
    if (effect !== 'allow' && effect !== 'require') {
      res.status(400).json({ error: 'effect must be allow or require' });
      return;
    }
    const domain = normalizeBrowserLoginDomain(body.domain);
    if (!domain) {
      res.status(400).json({ error: 'domain must be a hostname such as example.com' });
      return;
    }
    const action =
      body.action === ANY_APPROVAL_ACTION
        ? ANY_APPROVAL_ACTION
        : normalizeApprovalAction(body.action);
    if (!action || (action === ANY_APPROVAL_ACTION && effect !== 'require')) {
      res.status(400).json({
        error: 'action must be a verb such as click, type or send ("*" only for require rules)',
      });
      return;
    }
    const profile = getBrowserProfileForUser(userId, String(body.profileId ?? ''));
    if (!profile) {
      res.status(404).json({ error: 'Browser profile not found' });
      return;
    }
    const rule = saveApprovalRule({ profileId: profile.id, userId, domain, action, effect });
    res.status(201).json({ rule });
  });

  router.delete('/api/me/approval-rules/:ruleId', (req: Request, res: Response) => {
    const userId = human(req, res);
    if (!userId) return;
    const ruleId = String(req.params.ruleId ?? '');
    if (
      !deleteApprovalRuleForUser(userId, ruleId) &&
      !deleteCommandApprovalRuleForUser(userId, ruleId)
    ) {
      res.status(404).json({ error: 'Approval rule not found' });
      return;
    }
    res.json({ ok: true });
  });

  return router;
}
