/**
 * "Turn into a check" (see `server/correction-checks.ts`).
 *
 *   POST  /api/correction-checks                       start a check session from a message or finding
 *   GET   /api/projects/:projectId/correction-checks   list the project's records
 *   PATCH /api/sessions/:sessionId/correction-check    the check session names its rule
 */
import { randomUUID } from 'crypto';
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { resolveOrchestrateForwardAgent } from '../background-agent-session.js';
import {
  buildCorrectionCheckPrompt,
  CORRECTION_CHECK_ORIGINS,
  CORRECTION_CHECK_SKILL,
  CORRECTION_CHECK_SOURCE_TYPES,
  CORRECTION_CHECK_STATUSES,
  CorrectionCheckError,
  correctionCheckSessionName,
  getCorrectionCheckForSession,
  insertCorrectionCheck,
  listCorrectionChecks,
  MAX_RULE_NAME_CHARS,
  resolveCorrectionSource,
  setCorrectionCheckRuleName,
  sweepShippedCorrectionChecks,
  type CorrectionCheckRow,
} from '../correction-checks.js';
import { resolveGoogleConnectionUserId } from '../google-connection-user.js';
import { registerComponent, registerPath, z } from '../openapi/registry.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { userCanReadSession } from '../session-ownership.js';
import type { MessageRow, RouteDeps, SessionRow } from '../types.js';
import { dispatchProjectSession, type SessionDispatchDeps } from './session-dispatch.js';

export const StartCorrectionCheckRequestSchema = z
  .object({
    sourceType: z.enum(CORRECTION_CHECK_SOURCE_TYPES).openapi({
      description: '`message` (a user chat message) or `finding` (a Finalize reviewer finding).',
    }),
    sourceId: z.string().trim().min(1).max(200).openapi({
      description:
        'Message id, or a review finding id (`finalize_review_findings.id`). The reviewer thread id shown in the session timeline is accepted for a finding too.',
    }),
  })
  .openapi('StartCorrectionCheckRequest');

export const SetCorrectionCheckRuleRequestSchema = z
  .object({
    ruleName: z.string().trim().min(1).max(MAX_RULE_NAME_CHARS).openapi({
      description: 'Name of the check the session added: a lint rule id, script step, or test.',
    }),
  })
  .openapi('SetCorrectionCheckRuleRequest');

const CorrectionCheck = registerComponent(
  'CorrectionCheck',
  z.object({
    id: z.string(),
    project_id: z.string(),
    source_type: z.enum(CORRECTION_CHECK_ORIGINS).openapi({
      description: '`proposal`: the Hub proposed it and a person approved it.',
    }),
    source_id: z.string(),
    finding_key: z.string().nullable().openapi({
      description: 'Finding fingerprint (file + category); null for a message.',
    }),
    session_id: z.string().nullable().openapi({
      description:
        'The session the action started, or for a proposal the one on its card, null until there is one.',
    }),
    rule_name: z.string().nullable(),
    status: z.enum(CORRECTION_CHECK_STATUSES).openapi({
      description: '`started` until the session’s change merges, then `shipped`.',
    }),
    created_by: z.string().nullable(),
    created_at: z.number().int().openapi({ description: 'Unix millis.' }),
    shipped_at: z.number().int().nullable().openapi({ description: 'Merge time, unix millis.' }),
  }),
);

const StartCorrectionCheckResponse = z.object({
  check: CorrectionCheck,
  session: z.object({
    sessionId: z.string(),
    agentId: z.string(),
    projectId: z.string(),
    name: z.string(),
    ref: z.string(),
  }),
});

const ErrorResponse = z.object({ error: z.string(), code: z.string().optional() });
const errorContent = { 'application/json': { schema: ErrorResponse } };

registerPath({
  method: 'post',
  path: '/api/correction-checks',
  tags: ['Sessions'],
  summary: 'Turn a correction into a check',
  description:
    "Starts a session on the project's Dev agent, owned by the caller, with the `correction-to-check` skill loaded and the correction text plus file context in the first message, and records it. A repeat for the same source returns the session already started (200).",
  request: {
    body: { content: { 'application/json': { schema: StartCorrectionCheckRequestSchema } } },
  },
  responses: {
    201: {
      description: 'Session started and check recorded.',
      content: { 'application/json': { schema: StartCorrectionCheckResponse } },
    },
    200: {
      description: 'The session an earlier request for this source started.',
      content: { 'application/json': { schema: StartCorrectionCheckResponse } },
    },
    400: {
      description: 'Invalid body, a non-user message, or no Dev agent.',
      content: errorContent,
    },
    401: { description: 'No user identity to own the session.', content: errorContent },
    404: { description: 'Source not found or not visible.', content: errorContent },
    409: { description: 'A session for this source is already starting.', content: errorContent },
    503: { description: 'Session dispatch is not ready.', content: errorContent },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/correction-checks',
  tags: ['Sessions'],
  summary: 'List checks started from corrections',
  description:
    'Newest first. Records whose session merged are marked `shipped` before listing. Proposed checks nobody approved are left out, see `/check-proposals`.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: {
      description: 'Records for the project.',
      content: {
        'application/json': { schema: z.object({ checks: z.array(CorrectionCheck) }) },
      },
    },
    404: { description: 'Project not found or not visible.', content: errorContent },
  },
});

registerPath({
  method: 'patch',
  path: '/api/sessions/{sessionId}/correction-check',
  tags: ['Sessions'],
  summary: 'Name the check a correction session added',
  description: 'Called by the check session once its rule, script step, or test has a name.',
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: { 'application/json': { schema: SetCorrectionCheckRuleRequestSchema } } },
  },
  responses: {
    200: {
      description: 'The updated record.',
      content: { 'application/json': { schema: z.object({ check: CorrectionCheck }) } },
    },
    400: { description: 'Invalid body.', content: errorContent },
    404: {
      description: 'Session not found, or it was not started as a check.',
      content: errorContent,
    },
  },
});

export type CorrectionCheckRouteDeps = Pick<RouteDeps, 'findProject' | 'findAgent'> &
  SessionDispatchDeps;

export default function createCorrectionCheckRoutes(deps: CorrectionCheckRouteDeps): Router {
  const router = Router();
  const getSession = (id: string) => deps.stmts.getSession.get(id) as SessionRow | undefined;

  router.post('/api/correction-checks', (req: Request, res: Response) => {
    const parsed = StartCorrectionCheckRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    const { sourceType, sourceId } = parsed.data;
    let source;
    try {
      source = resolveCorrectionSource(
        {
          getSession,
          getMessage: (id) => deps.stmts.getMessageById.get(id) as MessageRow | undefined,
          findAgent: deps.findAgent,
          findProject: deps.findProject,
        },
        sourceType,
        sourceId,
      );
    } catch (err) {
      if (err instanceof CorrectionCheckError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
    const authReq = req as AuthenticatedRequest;
    const visible =
      canViewProject(source.project, resolveVisibilityCaller(req)) &&
      (sourceType !== 'message' ||
        !source.sourceSessionId ||
        userCanReadSession(authReq, source.sourceSessionId));
    if (!visible) {
      res.status(404).json({ error: 'Source not found', code: 'source_not_found' });
      return;
    }
    const ownerUserId = resolveGoogleConnectionUserId(req, { getSession: deps.stmts.getSession });
    if (!ownerUserId) {
      res.status(401).json({
        error: 'A user identity is required to own the session',
        code: 'authentication_required',
      });
      return;
    }
    const dev = resolveOrchestrateForwardAgent(source.project.agents, null);
    if ('error' in dev) {
      res.status(400).json({ error: dev.error, code: 'no_session_agent' });
      return;
    }
    const outcome = dispatchProjectSession(deps, {
      project: source.project,
      body: {
        prompt: buildCorrectionCheckPrompt(source),
        agentId: dev.agentId,
        name: correctionCheckSessionName(source),
        skills: [CORRECTION_CHECK_SKILL],
        // One session per source per user: a double click or a second device
        // gets the session the first press started.
        idempotencyKey: `correction-check:${source.sourceType}:${source.sourceId}`,
      },
      ownerUserId,
      callingSession: undefined,
    });
    if (outcome.status !== 200 && outcome.status !== 201) {
      res.status(outcome.status).json(outcome.body);
      return;
    }
    const started = outcome.body as {
      sessionId: string;
      agentId: string;
      projectId: string;
      name: string;
      ref?: string;
    };
    const check = insertCorrectionCheck({
      id: randomUUID(),
      projectId: source.project.id,
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      findingKey: source.findingKey,
      sessionId: started.sessionId,
      createdBy: ownerUserId,
    });
    res.status(outcome.status).json({
      check,
      session: {
        sessionId: started.sessionId,
        agentId: started.agentId,
        projectId: started.projectId,
        name: started.name,
        ref: started.ref ?? '',
      },
    });
  });

  router.get('/api/projects/:projectId/correction-checks', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project || !canViewProject(project, resolveVisibilityCaller(req))) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    // Catches merges whose broadcast this process never saw (a restart).
    sweepShippedCorrectionChecks(project, getSession);
    res.json({ checks: listCorrectionChecks(project.id) });
  });

  router.patch('/api/sessions/:sessionId/correction-check', (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const existing: CorrectionCheckRow | null = userCanReadSession(
      req as AuthenticatedRequest,
      sessionId,
    )
      ? getCorrectionCheckForSession(sessionId)
      : null;
    if (!existing) {
      res.status(404).json({ error: 'No correction check for this session' });
      return;
    }
    const parsed = SetCorrectionCheckRuleRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    res.json({ check: setCorrectionCheckRuleName(sessionId, parsed.data.ruleName) });
  });

  return router;
}
