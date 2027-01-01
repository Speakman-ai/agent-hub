/**
 * Where visitors of a self-running project's app come from. Reading needs what every
 * `/api/projects/:projectId/*` route needs: the project visibility gate in front of the
 * routers answers 404 to anyone who cannot open the project.
 */
import { Router, type Request, type Response } from 'express';
import { z, registerPath } from '../openapi/registry.js';
import { projectAcquisition } from '../project-acquisition.js';
import { VISIT_RETENTION_DAYS } from '../project-acquisition-store.js';
import type { RouteDeps } from '../types.js';
import { SOURCE_KINDS } from '../visit-counter/visit-wire.js';
import { DEFAULT_SOURCE_PERIOD, sourcePeriod } from '../../shared/utils/projectAcquisition.js';

const ErrorResponse = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

const PeriodQuery = z.object({
  from: z.iso
    .date()
    .optional()
    .openapi({ description: 'First UTC day, `YYYY-MM-DD`. By default 29 days before the last.' }),
  to: z.iso.date().optional().openapi({ description: 'Last UTC day, included. Default today.' }),
});

const totals = {
  visits: z.number().int().openapi({
    description: 'Visits, not people. Another day, or half an hour later, is a new visit.',
  }),
  signUps: z.number().int().nullable().openapi({
    description:
      'Visits that reached the sign-up page. Null when that is unknown for any of the visits, because they came while the app had no sign-up page that can be counted.',
  }),
};
const Source = z.object({
  key: z.string().openapi({ description: 'Stable, such as `campaign:spring-launch`.' }),
  kind: z.enum(SOURCE_KINDS).openapi({
    description:
      '`other` has the sources that are not named: among them a site that brought a single visit on a day.',
  }),
  name: z.string().openapi({ description: 'A host or a campaign. Empty for the other kinds.' }),
  ...totals,
});

const AcquisitionResponse = z.object({
  projectId: z.string(),
  from: z.string(),
  to: z.string(),
  signUpPage: z.object({
    path: z.string().nullable(),
    problem: z.string().nullable().openapi({ description: 'Why sign-ups are not counted.' }),
  }),
  countedUntil: z
    .string()
    .nullable()
    .openapi({ description: 'When the edge last reported. Null before the first visit.' }),
  totals: z.object(totals),
  sources: z.array(Source),
  days: z.array(z.object({ day: z.string(), ...totals, sources: z.array(Source) })).openapi({
    description: 'Days with visits, newest first.',
  }),
  landingPages: z.array(z.object({ page: z.string(), visits: z.number().int() })).openapi({
    description:
      'Where visits began: the first part of the path, `/*` for more below it. Empty for pages that are not named.',
  }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/acquisition',
  tags: ['Projects'],
  summary: 'Where visitors and sign-ups of a self-running project come from',
  description:
    'Only for projects created with the self-running option. Visits and sign-ups of the production app by source, for a period and per UTC day. Counts only: nothing that identifies a visitor is stored.',
  request: { params: z.object({ projectId: z.string() }), query: PeriodQuery },
  responses: {
    200: { description: 'The sources.', content: json(AcquisitionResponse) },
    400: { description: 'Not a valid period.', content: json(ErrorResponse) },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: json(ErrorResponse),
    },
  },
});

const DAY_MS = 86_400_000;

export default function createProjectAcquisitionRoutes(
  deps: Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();
  router.get('/api/projects/:projectId/acquisition', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) return res.status(404).json({ error: 'Project not found' });
    const query = PeriodQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: 'from and to are days: YYYY-MM-DD' });
    const to = query.data.to ?? sourcePeriod(1).to;
    const from = query.data.from ?? sourcePeriod(DEFAULT_SOURCE_PERIOD, Date.parse(to)).from;
    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    if (days < 1 || days > VISIT_RETENTION_DAYS) {
      return res
        .status(400)
        .json({ error: `The period is at least one day and at most ${VISIT_RETENTION_DAYS}.` });
    }
    return res.json(projectAcquisition(project, { from, to }));
  });
  return router;
}
