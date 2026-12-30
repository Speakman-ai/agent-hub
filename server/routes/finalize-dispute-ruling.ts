/**
 * Rule on a session's disputed Finalize review. The session owner rules with
 * the buttons on the notice; an epic manager calls this from its own session.
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { userOwnsSession } from '../session-ownership.js';
import { readSessionIdHeader, isSingleSessionId } from '../kanban-caller-session.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { applyDisputeRuling } from '../finalize/apply-dispute-ruling.js';
import { DISPUTE_RULING_NOTE_LIMIT, DISPUTE_RULING_SIDES } from '../finalize/dispute-ruling.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import { restartDesktopFinalizeForRuling } from '../desktop-runner/finalize-handoff.js';
import { desktopRunnerTarget } from '../desktop-runner/session-runner.js';
import type { RouteDeps } from '../types.js';

const DisputeRulingRequest = registerComponent(
  'FinalizeDisputeRulingRequest',
  z
    .object({
      runId: z.string().min(1).openapi({ description: 'The disputed Finalize run.' }),
      ruling: z.enum(DISPUTE_RULING_SIDES).openapi({
        description:
          '`reviewer`: the finding stands; the worker gets a turn to make the change. `agent`: the worker is right; Finalize runs again and later reviews treat the findings as settled.',
      }),
      note: z.string().max(DISPUTE_RULING_NOTE_LIMIT).default('').openapi({
        description: 'Why. Shown to the worker (reviewer ruling) or the reviewer (agent ruling).',
      }),
    })
    .openapi({ description: 'A ruling on a disputed Finalize review.' }),
);

const DisputeRulingResponse = registerComponent(
  'FinalizeDisputeRulingResponse',
  z.object({
    ok: z.literal(true),
    ruling: z.enum(DISPUTE_RULING_SIDES),
    action: z.enum(['worker_turn', 'finalize_started']),
    finalize_run_id: z.string().nullable(),
  }),
);

const DisputeRulingError = registerComponent(
  'FinalizeDisputeRulingError',
  z.object({ error: z.string(), message: z.string() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/finalize/dispute-ruling',
  tags: ['Finalize'],
  summary: "Rule on a worker's disputed Finalize review",
  description:
    "Settles a Finalize run that stopped as `disputed`. An agent session (`X-Agent-Hub-Session-Id`) may rule only as the running epic manager of the worker's card; otherwise the caller must own the session. One ruling per run.",
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: json(DisputeRulingRequest) },
  },
  responses: {
    200: { description: 'Ruling applied.', content: json(DisputeRulingResponse) },
    400: { description: 'Invalid body.', content: json(DisputeRulingError) },
    403: {
      description:
        "The caller does not own the session named in `X-Agent-Hub-Session-Id`, or that session is not the worker's epic manager.",
      content: json(DisputeRulingError),
    },
    404: { description: 'Session not found.', content: json(DisputeRulingError) },
    409: {
      description:
        'Not the latest disputed run, no recorded disputes, stopped on a QA result (`qa_dispute`, which takes no ruling), already ruled, or Finalize could not start.',
      content: json(DisputeRulingError),
    },
    500: { description: 'The worker turn could not start.', content: json(DisputeRulingError) },
  },
});

export default function createFinalizeDisputeRulingRoutes(deps: RouteDeps): Router {
  const router = Router();

  router.post(
    '/api/sessions/:sessionId/finalize/dispute-ruling',
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      const parsed = DisputeRulingRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
      }
      const header = readSessionIdHeader(req);
      if (header && !isSingleSessionId(header)) {
        return res
          .status(400)
          .json({ error: 'invalid_session_header', message: 'Send one session id.' });
      }
      // An agent may only act as a session its caller owns: the header names
      // the manager, so the caller must own that manager session. A person
      // (no calling session) must own the worker.
      const actingAs = header ?? sessionId;
      if (!userOwnsSession(req as AuthenticatedRequest, actingAs)) {
        return res
          .status(header ? 403 : 404)
          .json(
            header
              ? { error: 'not_session_owner', message: 'You do not own the calling session.' }
              : { error: 'not_found', message: 'Session not found.' },
          );
      }
      const result = await applyDisputeRuling(
        {
          stmts: deps.stmts,
          db: getDb(),
          broadcast: deps.broadcast,
          findProjectForSession: (session) => deps.findAgent(session.agent_id)?.project ?? null,
          dispatchChat: (msg) => deps.handleChat(null, msg),
          // A desktop-run session's run goes back to its machine.
          startFinalize: async (args) =>
            desktopRunnerTarget(args.session)
              ? restartDesktopFinalizeForRuling(deps, args)
              : startFinalizeRunBackground(deps, { ...args, triggerSource: 'ui_button' }),
        },
        {
          sessionId,
          runId: parsed.data.runId,
          ruling: parsed.data.ruling,
          note: parsed.data.note,
          callerSessionId: header,
          userId: header ? null : ((req as AuthenticatedRequest).authUserId ?? null),
        },
      );
      return res.status(result.status).json(result.body);
    },
  );

  return router;
}
