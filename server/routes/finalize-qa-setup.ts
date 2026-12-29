/**
 * Setup of the Finalize QA stage.
 *
 * `GET /api/projects/:projectId/finalize/qa-setup`: whether QA could run on
 * the default branch, decided by the same policy a Finalize run uses.
 * `POST /api/projects/:projectId/qa/agent`: add the QA agent to a project
 * that has none.
 */
import { Router, type Request, type Response } from 'express';
import { currentDbHandle } from '../db.js';
import { defaultBranchCommit, readFinalizeQaSetup } from '../finalize/qa-setup.js';
import { findProjectQaAgent } from '../qa-agent-prompt.js';
import type { RouteDeps } from '../types.js';

export default function createFinalizeQaSetupRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'ensureQaAgents'>,
): Router {
  const router = Router();

  router.get('/api/projects/:projectId/finalize/qa-setup', async (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    try {
      const org = currentDbHandle();
      const { setup } = await readFinalizeQaSetup(project, await defaultBranchCommit(project), org);
      return res.json(setup);
    } catch (err) {
      console.error(`[finalize-qa] setup check failed for project=${project.id}:`, err);
      return res.status(500).json({ error: 'The QA setup could not be checked.' });
    }
  });

  router.post('/api/projects/:projectId/qa/agent', (req: Request, res: Response) => {
    const projectId = req.params.projectId as string;
    const project = deps.findProject(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    deps.ensureQaAgents(projectId);
    const agent = findProjectQaAgent(deps.findProject(projectId) ?? project);
    if (!agent) {
      return res.status(409).json({
        error: `A QA agent could not be added. The project needs another agent first, and the id "${projectId}-qa" must be free.`,
      });
    }
    return res.json({ agentId: agent.id });
  });

  return router;
}
