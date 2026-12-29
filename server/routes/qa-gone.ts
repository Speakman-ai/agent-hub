/**
 * QA reads that installed mobile apps from before the QA history screen still
 * make. An unknown GET under `/api` answers with the web page and status 200,
 * which those apps show as a JSON error, so these say what to do instead.
 *
 * Delete this file, with its mount in `index.ts`, once no app older than the
 * first release after 2.31.345 is in use.
 */
import { Router } from 'express';
import { registerPath, z } from '../openapi/registry.js';

const GONE = {
  error: 'Update the app to see QA results.',
  code: 'app_update_required',
};

const PATHS = [
  '/qa/plans',
  '/qa/plans/:planId',
  '/qa/settings',
  '/qa/release-sweeps',
  '/qa/release-sweeps/settings',
] as const;

const PROJECT = '/api/projects/:projectId';

export default function createQaGoneRoutes(): Router {
  const router = Router();
  router.get(
    PATHS.map((p) => `${PROJECT}${p}`),
    (_req, res) => void res.status(410).json(GONE),
  );
  return router;
}

for (const p of PATHS) {
  registerPath({
    method: 'get',
    path: `${PROJECT}${p}`.replace(/:(\w+)/g, '{$1}'),
    tags: ['QA'],
    deprecated: true,
    summary: 'Removed; tells an old mobile app to update',
    request: {
      params: z.object({
        projectId: z.string(),
        ...(p.includes(':planId') ? { planId: z.string() } : {}),
      }),
    },
    responses: {
      410: {
        description: 'Always.',
        content: {
          'application/json': { schema: z.object({ error: z.string(), code: z.string() }) },
        },
      },
    },
  });
}
