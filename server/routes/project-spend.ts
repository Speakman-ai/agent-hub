/**
 * Model spend of a project. Reading needs what every
 * `/api/projects/:projectId/*` route needs: the project visibility gate in
 * front of the routers answers 404 to anyone who cannot open the project.
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps } from '../types.js';
import { getDb } from '../db.js';
import { z, registerPath } from '../openapi/registry.js';
import { parseSpendWindow, projectSpend } from '../project-spend.js';

const ErrorResponse = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

const tokenCounts = {
  input_tokens: z.number().int().openapi({
    description:
      'Uncached input. Includes cached input for unpriced runs whose engine did not report it apart.',
  }),
  cached_input_tokens: z.number().int(),
  cache_write_tokens: z.number().int(),
  output_tokens: z.number().int(),
};

const amounts = {
  total_usd: z.number().openapi({ description: '`priced.usd` plus `estimated.usd`.' }),
  complete: z.boolean().openapi({
    description: 'False when some runs have no known cost, so `total_usd` is a lower bound.',
  }),
  priced: z
    .object({ turns: z.number().int(), usd: z.number() })
    .openapi({ description: 'Runs whose engine reported a cost.' }),
  estimated: z
    .object({ turns: z.number().int(), usd: z.number(), ...tokenCounts })
    .openapi({ description: 'Runs that reported only tokens, valued at list price.' }),
  unpriced: z
    .object({
      turns: z.number().int(),
      turns_without_tokens: z.number().int(),
      ...tokenCounts,
    })
    .openapi({
      description:
        'Runs with no reported cost and no estimate, including runs stopped before they reported a result.',
    }),
};

const ProjectSpendResponse = z.object({
  project_id: z.string(),
  from: z.string().nullable().openapi({ description: 'Start of the window in UTC, included.' }),
  to: z.string().nullable().openapi({ description: 'End of the window in UTC, excluded.' }),
  totals: z.object(amounts),
  by_epic: z.array(
    z.object({
      epic_id: z.string().nullable().openapi({ description: 'Null: work outside any epic.' }),
      name: z.string().nullable().openapi({ description: 'Null also when the epic was deleted.' }),
      ...amounts,
    }),
  ),
  by_agent: z.array(z.object({ agent_id: z.string(), name: z.string().nullable(), ...amounts })),
  by_day: z.array(z.object({ day: z.string().openapi({ description: 'UTC day.' }), ...amounts })),
});

const day = 'A UTC day (`YYYY-MM-DD`) or an ISO time with an offset.';

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/spend',
  tags: ['Projects'],
  summary: 'Model spend of a project',
  description:
    'Only for projects created with the self-running option. Totals, per epic, per agent and per UTC day, each split into priced, estimated and unpriced runs. Sessions that were deleted stay counted. A run counts toward the epic its session worked for when it ran, so moving a card to another epic does not move past spend.',
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      from: z
        .string()
        .optional()
        .openapi({ description: `${day} Omitted: from the first record.` }),
      to: z
        .string()
        .optional()
        .openapi({
          description: `${day} A day is included whole, a time is excluded. Omitted: until now.`,
        }),
    }),
  },
  responses: {
    200: { description: 'Model spend.', content: json(ProjectSpendResponse) },
    400: { description: 'Malformed or reversed window.', content: json(ErrorResponse) },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: json(ErrorResponse),
    },
    500: { description: 'Spend could not be read.', content: json(ErrorResponse) },
  },
});

export default function createProjectSpendRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'getEnrichedAgent'>,
): Router {
  const router = Router();

  router.get('/api/projects/:projectId/spend', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    // Spend is shown only on projects created with the self-running option.
    if (!project?.autonomy) return res.status(404).json({ error: 'Project not found' });
    const window = parseSpendWindow(req.query.from, req.query.to);
    if (!window) {
      return res.status(400).json({
        error: '`from` and `to` must be YYYY-MM-DD or an ISO time with an offset, in that order',
      });
    }
    try {
      const spend = projectSpend(getDb(), project.id, window);
      return res.json({
        project_id: project.id,
        from: window.from ?? null,
        to: window.to ?? null,
        ...spend,
        by_agent: spend.by_agent.map((row) => ({
          ...row,
          name: deps.getEnrichedAgent(row.agent_id)?.name ?? null,
        })),
      });
    } catch (err) {
      console.error('[spend] query failed:', err);
      return res.status(500).json({ error: 'Spend could not be read' });
    }
  });

  return router;
}
