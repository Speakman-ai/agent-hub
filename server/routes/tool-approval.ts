/**
 * POST /api/sessions/:sessionId/tool-approval — called by the "Ask before
 * commands" PreToolUse hook (see `server/ask-before-commands.ts`) with
 * Claude's hook payload on the body. Answers with the hook's own JSON:
 * allow at once, or raise a chat approval card and hold the request open
 * until the person answers, the approval times out, or the turn stops.
 *
 * Every non-answer is a deny. The hook script also treats any non-2xx or
 * missing decision as a deny, so validation errors block the call too.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import type { RouteDeps, SessionRow } from '../types.js';
import {
  classifyToolCall,
  COMMAND_APPROVAL_TIMEOUT_MS,
  hookDecision,
  sessionAsksBeforeCommands,
} from '../ask-before-commands.js';
import { cancelApprovalRequest, requestHostApproval } from '../approval-requests.js';
import { findCommandApprovalRule, type ApprovalRequest } from '../approvals-store.js';
import { ToolApprovalRequestSchema } from './tool-approval.openapi.js';

export interface ToolApprovalRouteOptions {
  timeoutMs?: number;
}

function denyReason(a: ApprovalRequest, timeoutMs: number): string {
  switch (a.resolution) {
    case 'deny':
      return 'The person denied this tool call in Agent Hub. Do not retry it or find another way to do it; tell them in chat what you did not do and continue with anything that does not need it.';
    case 'timeout':
      return `Nobody answered the approval in Agent Hub within ${Math.round(timeoutMs / 60_000) || 1} minutes, so it was denied. Do not retry it; tell the person in chat that the task is waiting on this approval.`;
    default:
      return 'The approval ended before anyone answered (the turn was stopped or the request was dropped). Do not retry it.';
  }
}

export default function createToolApprovalRoutes(
  deps: Pick<RouteDeps, 'stmts' | 'findAgent' | 'broadcast'>,
  options: ToolApprovalRouteOptions = {},
): Router {
  const router = Router();
  const timeoutMs = options.timeoutMs ?? COMMAND_APPROVAL_TIMEOUT_MS;

  router.post('/api/sessions/:sessionId/tool-approval', async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId ?? '');
    const spawnSession = (req as AuthenticatedRequest).authSpawnSessionId;
    if (spawnSession && spawnSession !== sessionId) {
      res.status(403).json({ error: 'This key belongs to another session' });
      return;
    }
    const parsed = ToolApprovalRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'tool_name is required' });
      return;
    }
    const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const found = deps.findAgent(session.agent_id);
    if (!found) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    const { project, agent } = found;

    if (!sessionAsksBeforeCommands(project, session)) {
      // Turned off since the turn started: the person chose full access.
      res.json(hookDecision('allow', 'Ask before commands is off for this project.'));
      return;
    }

    const toolName = parsed.data.tool_name;
    const verdict = classifyToolCall({
      toolName,
      toolInput: parsed.data.tool_input ?? {},
      projectDir: project.cwd,
      cwd: parsed.data.cwd ?? null,
    });
    if (verdict.kind !== 'ask') {
      res.json(hookDecision(verdict.kind, verdict.reason));
      return;
    }

    const ownerUserId = (session as { owner_user_id?: string | null }).owner_user_id ?? null;
    if (verdict.ruleKey && ownerUserId) {
      const rule = findCommandApprovalRule({
        userId: ownerUserId,
        projectId: project.id,
        tool: toolName,
        ruleKey: verdict.ruleKey,
      });
      if (rule) {
        res.json(hookDecision('allow', `Allowed by a saved Always allow rule (${rule.ruleKey}).`));
        return;
      }
    }

    let pendingId: string | null = null;
    // The hook's curl went away (CLI killed, deadline hit): nothing would
    // act on an answer, so close the card instead of leaving it pending.
    res.on('close', () => {
      if (!res.writableFinished && pendingId) cancelApprovalRequest(pendingId, 'hook_disconnected');
    });

    const approval = await requestHostApproval(
      {
        profileId: null,
        action: verdict.action,
        target: verdict.target,
        domain: null,
        details: verdict.details,
        commandTool: toolName,
        commandKey: verdict.ruleKey,
      },
      {
        sessionId,
        ownerUserId,
        agentId: agent.id,
        agentName: agent.name,
        projectId: project.id,
        sessionName: session.name ?? null,
      },
      {
        broadcast: deps.broadcast,
        timeoutMs,
        onPending: (a) => {
          pendingId = a.id;
        },
      },
    );
    if (res.writableEnded || res.destroyed) return;
    if (approval.status === 'allowed') {
      res.json(
        hookDecision(
          'allow',
          approval.resolution === 'always_allow'
            ? 'The person chose Always allow in Agent Hub.'
            : 'The person allowed this tool call once in Agent Hub.',
        ),
      );
      return;
    }
    res.json(hookDecision('deny', denyReason(approval, timeoutMs)));
  });

  return router;
}
