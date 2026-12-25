/**
 * Setup of the Finalize QA stage.
 *
 * `GET /api/projects/:projectId/finalize/qa-setup`: whether QA could run on
 * the default branch, decided by the same policy a Finalize run uses.
 * `POST /api/projects/:projectId/qa/agent`: add the QA agent to a project
 * that has none.
 */
import { Router, type Request, type Response } from 'express';
import { resolveDefaultBranchHistory } from '../agent-quality-stats.js';
import { currentDbHandle } from '../db.js';
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import { loadStoredDeployConfig } from '../deploy/deploy-settings-lazy.js';
import { checkFinalizeQaSetup } from '../finalize/qa-gate-policy.js';
import type { PreviewConfigProbe } from '../preview/pr-environment-config.js';
import { readPreviewConfigAtSha } from '../preview/pr-environment-runtime-setup.js';
import { findProjectQaAgent } from '../qa-authoring.js';
import type { Project, RouteDeps } from '../types.js';
import {
  FINALIZE_QA_SKIP_MESSAGES,
  type FinalizeQaSetupWire,
} from '../../shared/utils/finalizeQa.js';

async function readSetup(project: Project): Promise<FinalizeQaSetupWire> {
  const org = currentDbHandle();
  const history = await resolveDefaultBranchHistory(project);
  let previewConfig: PreviewConfigProbe;
  let configError: string | null = null;
  try {
    // Saved Deployments settings need no commit, so they count without a repo.
    const preview = history
      ? await readPreviewConfigAtSha(project, history.headSha, history.repoPath, org)
      : (await loadStoredDeployConfig(project.id, org))?.preview;
    previewConfig = preview ? 'present' : preview === null ? 'absent' : 'unresolved';
  } catch (err) {
    previewConfig = 'unresolved';
    if (err instanceof DeployConfigError) configError = err.message;
    console.warn(
      `[finalize-qa] project=${project.id}: preview settings unreadable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const { environment, gaps } = checkFinalizeQaSetup({
    project,
    previewConfig,
    qaAgent: findProjectQaAgent(project),
  });
  return {
    branch: history?.defaultBranch ?? null,
    environment,
    gaps: gaps.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
    configError,
  };
}

export default function createFinalizeQaSetupRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'ensureQaAgents'>,
): Router {
  const router = Router();

  router.get('/api/projects/:projectId/finalize/qa-setup', async (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    try {
      return res.json(await readSetup(project));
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
