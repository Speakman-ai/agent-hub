/**
 * A person's choice for a Finalize run that stopped because review kept
 * blocking on the same file. Agents cannot make it.
 */
import { Router, Request, Response } from 'express';
import { isAgentCredentialRequest, type AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { userOwnsSession } from '../session-ownership.js';
import { readSessionIdHeader } from '../kanban-caller-session.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { applyConvergenceChoice, CONVERGENCE_CHOICES } from '../finalize/convergence-choice.js';
import { fileLateFindingFollowUps } from '../finalize/late-finding-follow-up.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import { restartDesktopFinalizeForRuling } from '../desktop-runner/finalize-handoff.js';
import { desktopRunnerTarget } from '../desktop-runner/session-runner.js';
import type { RouteDeps } from '../types.js';

const ChoiceRequest = registerComponent(
  'FinalizeConvergenceChoiceRequest',
  z
    .object({
      runId: z.string().min(1).openapi({ description: 'The stopped Finalize run.' }),
      choice: z.enum(CONVERGENCE_CHOICES).openapi({
        description:
          '`ship`: the open findings go on follow-up cards and Finalize runs again without blocking on them. `keep_fixing`: the session agent gets a turn with the findings.',
      }),
    })
    .openapi({ description: 'How to go on after review kept blocking on the same file.' }),
);

const ChoiceResponse = registerComponent(
  'FinalizeConvergenceChoiceResponse',
  z.object({
    ok: z.literal(true),
    choice: z.enum(CONVERGENCE_CHOICES),
    finalize_run_id: z.string().nullable(),
    follow_up_cards: z.array(z.object({ id: z.string(), title: z.string() })),
  }),
);

const ChoiceError = registerComponent(
  'FinalizeConvergenceChoiceError',
  z.object({ error: z.string(), message: z.string() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/finalize/convergence-choice',
  tags: ['Finalize'],
  summary: 'Choose how to go on when review keeps blocking on the same file',
  description:
    'Answers a Finalize run that stopped as `review_not_converging` after a sweep round. Only a person who owns the session may choose; a request with an agent credential (a session key or the global API key) or an `X-Agent-Hub-Session-Id` header is refused. One choice per run; sending the same one again retries a step that failed.',
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: json(ChoiceRequest) },
  },
  responses: {
    200: { description: 'Choice applied.', content: json(ChoiceResponse) },
    400: { description: 'Invalid body.', content: json(ChoiceError) },
    403: { description: 'Sent by an agent.', content: json(ChoiceError) },
    404: { description: 'Session not found.', content: json(ChoiceError) },
    409: {
      description:
        'Not the latest run, not waiting for this choice, already chosen, the session refused the turn (`not_accepted`), or Finalize could not start.',
      content: json(ChoiceError),
    },
    500: {
      description: 'The follow-up cards or the agent turn failed.',
      content: json(ChoiceError),
    },
  },
});

export default function createFinalizeConvergenceChoiceRoutes(deps: RouteDeps): Router {
  const router = Router();

  router.post(
    '/api/sessions/:sessionId/finalize/convergence-choice',
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      const parsed = ChoiceRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
      }
      // The credential decides; the header only names a session and can be left out.
      if (isAgentCredentialRequest(req) || readSessionIdHeader(req)) {
        return res.status(403).json({
          error: 'person_required',
          message: 'A person has to make this choice, in the session.',
        });
      }
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'not_found', message: 'Session not found.' });
      }
      const result = await applyConvergenceChoice(
        {
          stmts: deps.stmts,
          broadcast: deps.broadcast,
          findProjectForSession: (session) => deps.findAgent(session.agent_id)?.project ?? null,
          fileFollowUps: (args) =>
            fileLateFindingFollowUps(
              { db: getDb(), stmts: deps.stmts, broadcast: deps.broadcast },
              args,
            ),
          dispatchChat: (msg) => deps.handleChat(null, msg),
          startFinalize: async (args) =>
            desktopRunnerTarget(args.session)
              ? restartDesktopFinalizeForRuling(deps, args)
              : startFinalizeRunBackground(deps, { ...args, triggerSource: 'ui_button' }),
        },
        {
          sessionId,
          runId: parsed.data.runId,
          choice: parsed.data.choice,
          userId: (req as AuthenticatedRequest).authUserId ?? null,
        },
      );
      return res.status(result.status).json(result.body);
    },
  );

  return router;
}
