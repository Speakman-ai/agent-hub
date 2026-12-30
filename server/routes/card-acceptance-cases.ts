/**
 * REST for acceptance cases, by card and by session. States and rules are in
 * `../card-acceptance-cases.ts`.
 *
 * The card routes follow the board routes: whoever sees the project (the
 * visibility gate in front). The session routes follow the session routes:
 * readers may read, only the owner changes. Agents may read and edit, but not
 * approve or mark as not needed, because both are recorded as a person's
 * decision. Agents may also start a draft, which nobody has approved yet. What the Hub approves by itself does not come through here.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  AcceptanceCaseError,
  acceptanceCaseTargetForCard,
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  editAcceptanceCases,
  getAcceptanceCases,
  markAcceptanceCasesNotNeeded,
  type AcceptanceCaseTarget,
} from '../card-acceptance-cases.js';
import { startAcceptanceCaseDraft } from '../card-case-drafting.js';
import {
  getSessionOwner,
  resolveOwnerUserId,
  userCanReadSession,
  userOwnsSession,
} from '../session-ownership.js';
import type { KanbanCardRow, RouteDeps, SessionRow } from '../types.js';
import type { AcceptanceCaseList } from '../../shared/utils/acceptanceCases.js';
import { isAgentCaller } from './approvals.js';
import {
  AcceptanceCasesNotNeededRequestSchema,
  ApproveAcceptanceCasesRequestSchema,
  DraftAcceptanceCasesRequestSchema,
  EditAcceptanceCasesRequestSchema,
} from './card-acceptance-cases.openapi.js';
import { callingSessionId } from './qa-route-helpers.js';

type Access = 'read' | 'write';

export default function createCardAcceptanceCaseRoutes(
  deps: Pick<
    RouteDeps,
    'stmts' | 'findProject' | 'findAgent' | 'broadcast' | 'config' | 'handleChat' | 'handleCancel'
  >,
): Router {
  const router = Router();
  const { stmts, broadcast } = deps;

  function cardTarget(req: Request, res: Response): AcceptanceCaseTarget | null {
    const { projectId, cardId } = req.params as Record<string, string>;
    const project = deps.findProject(projectId);
    const card = project && (stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined);
    const target = card && acceptanceCaseTargetForCard(card);
    if (target && target.projectId === project.id) return target;
    res.status(404).json({ error: project ? 'Card not found' : 'Project not found' });
    return null;
  }

  function sessionTarget(req: Request, res: Response, access: Access): AcceptanceCaseTarget | null {
    const sessionId = req.params.sessionId as string;
    const caller = req as AuthenticatedRequest;
    const allowed = (access === 'read' ? userCanReadSession : userOwnsSession)(caller, sessionId);
    const session = allowed
      ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    const project = session && !session.deleted_at && deps.findAgent(session.agent_id)?.project;
    if (project) return acceptanceCaseTargetForSession(sessionId, project.id);
    res.status(404).json({ error: 'Session not found' });
    return null;
  }

  /** The session an agent calls from, when the caller owns it. */
  function draftingSession(req: Request): string | null {
    const id = isAgentCaller(req) ? callingSessionId(req) : null;
    return id && stmts.getSession.get(id) && userOwnsSession(req as AuthenticatedRequest, id)
      ? id
      : null;
  }

  for (const { base, targetOf } of [
    { base: '/api/projects/:projectId/board/cards/:cardId/acceptance-cases', targetOf: cardTarget },
    { base: '/api/sessions/:sessionId/acceptance-cases', targetOf: sessionTarget },
  ]) {
    const handle =
      (
        access: Access,
        run: (req: Request, target: AcceptanceCaseTarget) => AcceptanceCaseList,
        status = 200,
      ) =>
      (req: Request, res: Response) => {
        const target = targetOf(req, res, access);
        if (!target) return;
        try {
          res.status(status).json(run(req, target));
        } catch (e) {
          if (!(e instanceof AcceptanceCaseError)) throw e;
          res.status(e.status).json({ error: e.message, code: e.code });
        }
      };
    const decide =
      <T>(
        schema: { safeParse: (body: unknown) => { success: boolean; data?: T } },
        run: (
          target: AcceptanceCaseTarget,
          user: { by: 'user'; userId: string | null },
          body: T,
        ) => AcceptanceCaseList,
      ) =>
      (req: Request, res: Response) => {
        if (isAgentCaller(req)) {
          return res.status(403).json({
            error: 'Only a person can approve acceptance cases or decide that none are needed.',
            code: 'person_only',
          });
        }
        const parsed = schema.safeParse(req.body ?? {});
        if (!parsed.success) return res.status(400).json({ error: 'Invalid request body' });
        const user = {
          by: 'user',
          userId: resolveOwnerUserId(req as AuthenticatedRequest),
        } as const;
        return handle('write', (_req, target) => run(target, user, parsed.data as T))(req, res);
      };

    router.get(
      base,
      handle('read', (_req, target) => getAcceptanceCases(target)),
    );
    router.put(base, (req, res) => {
      const parsed = EditAcceptanceCasesRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return res.status(400).json({
          error: `Invalid request body: ${issue?.path.join('.')} ${issue?.message}`,
        });
      }
      return handle('write', (_req, target) =>
        editAcceptanceCases({ broadcast }, target, {
          ...parsed.data,
          sessionId: draftingSession(req),
          userId: resolveOwnerUserId(req as AuthenticatedRequest),
        }),
      )(req, res);
    });
    router.post(`${base}/draft`, (req, res) => {
      const parsed = DraftAcceptanceCasesRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid request body' });
      return handle(
        'write',
        (_req, target) => {
          const caller = draftingSession(req);
          return startAcceptanceCaseDraft(deps, target, {
            ...parsed.data,
            userId:
              resolveOwnerUserId(req as AuthenticatedRequest) ??
              (caller ? getSessionOwner(caller) : null),
          }).list;
        },
        202,
      )(req, res);
    });
    router.post(
      `${base}/approve`,
      decide(ApproveAcceptanceCasesRequestSchema, (target, approver, body) =>
        approveAcceptanceCases({ broadcast }, target, { approver, ...body }),
      ),
    );
    router.post(
      `${base}/not-needed`,
      decide(AcceptanceCasesNotNeededRequestSchema, (target, decider, body) =>
        markAcceptanceCasesNotNeeded({ broadcast }, target, { decider, ...body }),
      ),
    );
  }

  return router;
}
