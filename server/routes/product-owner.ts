/**
 * The product owner of a self-running project (`product-owner.ts`): what it planned and
 * why, and where its planning session hands in its case. Its settings are part of
 * `autonomy` and are changed with the project.
 */
import { Router, type Request, type Response } from 'express';
import { agentCallerSession } from '../agent-epic-start.js';
import { stayInOrg } from '../org-work.js';
import { handInPlan, productOwnerWire } from '../product-owner.js';
import type { Project, RouteDeps } from '../types.js';
import { AUTONOMY_ERROR } from '../../shared/utils/projectAutonomy.js';
import { PRODUCT_OWNER_ERROR } from '../../shared/utils/productOwner.js';
import { autonomyLooseningRefusal, autonomyWriteRefusal } from './project-autonomy.js';
import { CaseSchema, NothingSchema } from './product-owner.openapi.js';

export default function createProductOwnerRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'stmts'>,
): Router {
  const router = Router();

  const projectOf = (req: Request, res: Response): Project | null => {
    const project = deps.findProject(String(req.params.projectId));
    if (project?.autonomy) return project;
    res.status(404).json(
      project
        ? {
            error: 'Only a project created with the self-running option has a product owner.',
            code: AUTONOMY_ERROR.onlyAtCreation,
          }
        : { error: 'Project not found' },
    );
    return null;
  };

  router.get('/api/projects/:projectId/product-owner', (req: Request, res: Response) => {
    const project = projectOf(req, res);
    if (!project) return;
    const refused =
      autonomyWriteRefusal(req, project) ?? autonomyLooseningRefusal(req, { productOwner: {} });
    res.json(
      productOwnerWire(project, {
        canChange: refused === null,
        isSessionBusy: (id) => !!deps.stmts.getActiveTask.get(id),
      }),
    );
  });

  router.put('/api/projects/:projectId/product-owner/plan', async (req: Request, res: Response) => {
    const project = projectOf(req, res);
    if (!project) return;
    const body: unknown = req.body;
    const nothing = typeof body === 'object' && body !== null && 'nothing' in body;
    // One of the two, so that the answer names the field that is wrong.
    const parsed = nothing ? NothingSchema.safeParse(body) : CaseSchema.safeParse(body);
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      return res.status(400).json({ error });
    }
    const caller = agentCallerSession(req);
    const result = await stayInOrg(() => handInPlan(project, caller, parsed.data));
    if (result.ok) return res.json({ accepted: true });
    if (result.code === PRODUCT_OWNER_ERROR.notPlanning) {
      return res.status(403).json({
        error: 'Only the session that plans the next epic now can hand in a plan.',
        code: result.code,
      });
    }
    return res.status(422).json({
      error: 'The plan is not accepted yet. Repair what is listed and hand it in again.',
      code: result.code,
      problems: 'problems' in result ? result.problems : [],
    });
  });

  return router;
}
