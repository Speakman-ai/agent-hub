/** GET /api/launch-options: what New Project may offer for a launch (`launch-options.ts`). */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { launchOptions } from '../launch-options.js';
import { z, registerPath } from '../openapi/registry.js';
import { hasAtLeastRole } from '../roles.js';

registerPath({
  method: 'get',
  path: '/api/launch-options',
  tags: ['Projects'],
  summary: 'What New Project may offer for launching an app',
  description:
    'Whether this Hub can host the app of a self-running project, the sizes for `appSize`, and the actions such a project always asks a person about. The option exists only when a project is created.',
  responses: {
    200: {
      description: 'The options.',
      content: {
        'application/json': {
          schema: z.object({
            available: z.boolean().openapi({
              description:
                'Whether a launch can end in a live app here. New Project hides it otherwise.',
            }),
            reason: z.string().nullable().openapi({
              description: 'What is missing when it is not available. For an Admin or Owner only.',
            }),
            sizes: z
              .array(
                z.object({
                  name: z.string(),
                  cpus: z.number(),
                  memoryMib: z.number(),
                  diskGib: z.number(),
                }),
              )
              .openapi({ description: 'Smallest first.' }),
            defaultSize: z.string(),
            alwaysAsk: z.array(
              z.object({ kind: z.string(), label: z.string(), description: z.string() }),
            ),
          }),
        },
      },
    },
  },
});

export default function createLaunchOptionsRoutes(): Router {
  const router = Router();
  router.get('/api/launch-options', (req: Request, res: Response) => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    const options = launchOptions();
    const admin = !!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin');
    res.json(admin ? options : { ...options, reason: null });
  });
  return router;
}
