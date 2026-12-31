/**
 * What a self-running project costs this month. Reading needs what every
 * `/api/projects/:projectId/*` route needs: the project visibility gate in
 * front of the routers answers 404 to anyone who cannot open the project.
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps } from '../types.js';
import { z, registerPath } from '../openapi/registry.js';
import { projectCosts } from '../project-costs.js';

const ErrorResponse = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

const amounts = {
  modelUsd: z.number(),
  hostingUsd: z.number(),
  databaseUsd: z.number(),
  totalUsd: z.number(),
};

const Basis = z
  .enum(['aws_bill', 'aws_estimate', 'recent_aws_rate', 'configured_rate'])
  .nullable()
  .openapi({
    description:
      'Where the estimate comes from: the settled AWS bill for that day, an AWS figure for it that is not final, the hourly rate of the latest days AWS reported, or the rate configured in the Hub. Null when the app used nothing that day.',
  });

const Part = z.object({
  usdPerHour: z.number().openapi({
    description: 'The rate for days without an AWS figure, per machine or for the service.',
  }),
  rateBasis: z.enum(['recent_aws_rate', 'configured_rate']),
  billedDays: z
    .number()
    .int()
    .openapi({ description: 'Days of this month split from the settled AWS bill.' }),
  provisionalDays: z.number().int().openapi({
    description: 'Days of this month split from an AWS figure that is not final.',
  }),
  rateDays: z.number().int().openapi({ description: 'Days of this month at an hourly rate.' }),
  sharePercent: z.number().nullable().openapi({
    description:
      "The app's part of what all apps use now: reserved size for hosting, storage for the database.",
  }),
});

const ProjectCostsResponse = z.object({
  projectId: z.string(),
  month: z.string().openapi({ description: 'The UTC month, `YYYY-MM`.' }),
  asOf: z.string(),
  capUsd: z
    .number()
    .nullable()
    .openapi({ description: '`autonomy.totalSpend.monthlyUsd`. Null: no cap.' }),
  capReached: z.boolean().openapi({
    description:
      'Stays true for the month once reached, also when the estimate falls below the cap, until a person raises or removes it or the settled AWS bill is so much less than was estimated that the total is below it. Figures that are not final never end it.',
  }),
  capActive: z
    .boolean()
    .openapi({ description: 'False while the self-running option is off: the cap stops nothing.' }),
  monthToDate: z.object(amounts),
  forecast: z.object(amounts).openapi({
    description:
      'At the end of the month: hosting and database at what they cost now, model spend at the daily average of the last 7 days.',
  }),
  model: z
    .object({ estimatedUsd: z.number(), estimatedRuns: z.number().int() })
    .openapi({ description: 'The part of the model spend that no engine reported.' }),
  hosting: Part,
  database: Part,
  days: z.array(
    z.object({ day: z.string(), ...amounts, hostingBasis: Basis, databaseBasis: Basis }),
  ),
  epics: z.array(
    z.object({
      epicId: z.string(),
      name: z.string().nullable().openapi({ description: 'Null when the epic was deleted.' }),
      modelUsd: z.number(),
      startedBy: z
        .object({
          agent: z.object({ id: z.string().nullable(), name: z.string().nullable() }).nullable(),
          person: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
        })
        .nullable(),
    }),
  ),
  outsideEpicsUsd: z.number().openapi({
    description: 'Model spend outside any epic. With `epics` it adds up to the model spend.',
  }),
  deploys: z.array(
    z.object({
      id: z.string(),
      environment: z.string(),
      ref: z.string(),
      completedAt: z.string(),
      before24hUsd: z
        .number()
        .openapi({ description: 'Model spend in the 24 hours before it succeeded.' }),
      after24hUsd: z.number(),
      afterOpen: z.boolean().openapi({ description: 'Those 24 hours are not over.' }),
    }),
  ),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/costs',
  tags: ['Projects'],
  summary: 'What a self-running project costs this month',
  description:
    'Only for projects created with the self-running option. Model spend, hosting, database and total for the current UTC month: to date, per day and as a forecast. Hosting and database are estimates: the cost of the shared machines and database service of a day, split between the apps that used them. Credits and refunds on the AWS bill are split the same way, so these figures can be zero or negative. Model runs that reported no cost count at a high estimate, as they do for the caps. Reads only what the Hub has stored and makes no call to AWS.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: { description: 'The costs.', content: json(ProjectCostsResponse) },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: json(ErrorResponse),
    },
    500: { description: 'The costs could not be read.', content: json(ErrorResponse) },
  },
});

export default function createProjectCostsRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();
  router.get('/api/projects/:projectId/costs', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) return res.status(404).json({ error: 'Project not found' });
    try {
      return res.json(projectCosts(project));
    } catch (err) {
      console.error('[costs] query failed:', err);
      return res.status(500).json({ error: 'The costs could not be read' });
    }
  });
  return router;
}
