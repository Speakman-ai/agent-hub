/**
 * Escaped defects: the links between production problems and the merged cards
 * that probably caused them (`../signals/escaped-defects.ts`).
 *
 * Whoever sees the project may read them, agents too. Confirming a link, naming
 * another cause and removing one are recorded as a person's decision, so an agent
 * may not.
 */
import { Router, type Request, type Response } from 'express';
import { acceptanceCaseTargetForCard } from '../card-acceptance-cases.js';
import { isAgentCaller } from '../person-caller.js';
import { resolveOwnerUserId } from '../session-ownership.js';
import type { AuthenticatedRequest } from '../auth.js';
import {
  cardEscapedDefects,
  changeEscapedDefectCause,
  confirmEscapedDefect,
  EscapedDefectError,
  pageEscapedDefects,
  removeEscapedDefect,
  settleProposedCase,
} from '../signals/escaped-defects.js';
import type { KanbanCardRow, RouteDeps } from '../types.js';
import type { CardEscapedDefects, EscapedDefectLink } from '../../shared/utils/escapedDefects.js';
import {
  ChangeEscapedDefectCauseSchema,
  EscapedDefectQuerySchema,
} from './escaped-defects.openapi.js';

export default function createEscapedDefectRoutes(
  deps: Pick<RouteDeps, 'stmts' | 'findProject' | 'broadcast'>,
): Router {
  const router = Router();

  function findCard(req: Request, res: Response): { projectId: string; cardId: string } | null {
    const { projectId, cardId } = req.params as Record<string, string>;
    const project = deps.findProject(projectId);
    const card = project && (deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined);
    if (card && acceptanceCaseTargetForCard(card).projectId === project.id) {
      return { projectId: project.id, cardId };
    }
    res.status(404).json({ error: project ? 'Card not found' : 'Project not found' });
    return null;
  }

  router.get('/api/projects/:projectId/escaped-defects', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const query = EscapedDefectQuerySchema.safeParse(req.query);
    if (!query.success) {
      const issue = query.error.issues[0];
      return res.status(400).json({ error: `${issue?.path.join('.')}: ${issue?.message}` });
    }
    const { limit, cursor, includeRemoved, ...filter } = query.data;
    const page = pageEscapedDefects(
      { ...filter, projectId: project.id, includeRemoved: includeRemoved === 'true' },
      { limit, cursor },
    );
    if (!page) return res.status(400).json({ error: 'cursor: not a cursor of this list' });
    return res.json(page);
  });

  const base = '/api/projects/:projectId/board/cards/:cardId/escaped-defects';
  router.get(base, (req: Request, res: Response) => {
    const card = findCard(req, res);
    if (card) res.json(cardEscapedDefects(card.projectId, card.cardId));
  });

  type Decision = Parameters<typeof confirmEscapedDefect>[1];
  type Answer = EscapedDefectLink | CardEscapedDefects;
  const decide =
    (run: (decision: Decision, req: Request) => Answer | Promise<Answer>) =>
    async (req: Request, res: Response): Promise<void> => {
      if (isAgentCaller(req)) {
        res.status(403).json({
          error: 'Only a person can decide what caused a defect.',
          code: 'person_only',
        });
        return;
      }
      const card = findCard(req, res);
      if (!card) return;
      const userId = resolveOwnerUserId(req as AuthenticatedRequest);
      try {
        res.json(await run({ ...card, linkId: req.params.linkId as string, userId }, req));
      } catch (e) {
        if (e instanceof EscapedDefectError) {
          res.status(e.status).json({ error: e.message });
          return;
        }
        console.error('[escaped-defects] a decision failed:', e);
        res.status(500).json({ error: 'The link could not be changed.' });
      }
    };

  router.post(
    `${base}/:linkId/confirm`,
    decide((decision) => confirmEscapedDefect(deps, decision)),
  );
  router.put(
    `${base}/:linkId/cause`,
    decide((decision, req) => {
      const body = ChangeEscapedDefectCauseSchema.safeParse(req.body ?? {});
      if (!body.success) throw new EscapedDefectError(400, 'Invalid request body');
      return changeEscapedDefectCause(deps, { ...decision, ...body.data });
    }),
  );
  router.delete(
    `${base}/:linkId`,
    decide((decision) => removeEscapedDefect(deps, decision)),
  );
  router.post(
    `${base}/:linkId/proposed-case`,
    decide((decision) => settleProposedCase(deps, decision, 'add')),
  );
  router.delete(
    `${base}/:linkId/proposed-case`,
    decide((decision) => settleProposedCase(deps, decision, 'dismiss')),
  );

  return router;
}
