/** Schemas of `operations-reports.ts`. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import { REPORT_FREQUENCIES } from '../../shared/utils/operationsReport.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const ErrorBody = z.object({ error: z.string() });

export const ReportScheduleSchema = z
  .object({
    every: z
      .enum(REPORT_FREQUENCIES)
      .openapi({ description: '`month`: on the first day of each month.' }),
    weekday: z
      .number()
      .int()
      .min(0)
      .max(6)
      .openapi({ description: '0 is Sunday. Only used by `week`.' }),
    hour: z.number().int().min(0).max(23).openapi({ description: 'Hour of the day in UTC.' }),
  })
  .strict();

const listItem = {
  id: z.string(),
  periodStart: z.string().openapi({ description: 'Midnight UTC, included.' }),
  periodEnd: z.string().openapi({ description: 'Midnight UTC, excluded.' }),
  createdAt: z.string(),
  headline: z.string(),
};

const Reports = registerComponent(
  'OperationsReports',
  z
    .object({
      projectId: z.string(),
      schedule: ReportScheduleSchema,
      nextAt: z.string().openapi({ description: 'When the next report goes out.' }),
      canChange: z
        .boolean()
        .openapi({ description: 'Whether this caller may change the schedule.' }),
      reports: z
        .array(z.object({ ...listItem, waiting: z.number().int() }))
        .openapi({ description: 'Newest first.' }),
    })
    .strict(),
);

const Item = z.object({
  title: z.string(),
  detail: z.string().optional(),
  at: z.string().optional(),
  route: z.string().optional().openapi({ description: 'Hash path of the page it is on.' }),
});

const Report = registerComponent(
  'OperationsReport',
  z
    .object({
      ...listItem,
      projectId: z.string(),
      summary: z.string().nullable().openapi({
        description:
          'Sentences made from the figures. A model chose which of them and in what order.',
      }),
      summaryNote: z.string().nullable().openapi({ description: 'Why there is no summary.' }),
      emailNote: z
        .string()
        .nullable()
        .openapi({ description: 'What went wrong with the email. Null when nothing did.' }),
      settling: z.boolean().openapi({
        description:
          'The summary or the email is still to come. Ask again until it is false: only `summary`, `summaryNote` and `emailNote` change.',
      }),
      content: z.object({
        waiting: z.array(Item).openapi({ description: 'What only a person can do.' }),
        waitingUnknown: z.array(z.string()).openapi({
          description: 'Sections that could not say whether something waits.',
        }),
        sections: z.array(
          z.object({
            key: z.string(),
            title: z.string(),
            figures: z.array(
              z.object({
                key: z.string(),
                label: z.string(),
                value: z.number(),
                unit: z.enum(['count', 'usd', 'percent']),
                note: z.string().optional(),
              }),
            ),
            lists: z.array(
              z.object({
                title: z.string(),
                items: z.array(Item),
                more: z.number().int().openapi({ description: 'How many are not in `items`.' }),
              }),
            ),
            notes: z.array(z.string()),
            unavailable: z.string().nullable(),
          }),
        ),
      }),
    })
    .strict(),
);

const params = z.object({ projectId: z.string() });
const base = '/api/projects/{projectId}/operations-reports';
const notFound = {
  description:
    'No such project or report, or a project created without the self-running option or with it turned off.',
  content: json(ErrorBody),
};

registerPath({
  method: 'get',
  path: base,
  tags: ['Projects'],
  summary: 'The operations reports of a self-running project',
  description:
    'The reports that were sent and the schedule. A report covers whole UTC days since the one before it and is sent to the person automatic work reports to, in the inbox and by email, also while the project is paused or at a cap.',
  request: { params },
  responses: {
    200: { description: 'The reports.', content: json(Reports) },
    404: notFound,
  },
});

registerPath({
  method: 'get',
  path: `${base}/{reportId}`,
  tags: ['Projects'],
  summary: 'One operations report',
  description: 'As it was when it was made: figures that settled later are not changed in it.',
  request: { params: params.extend({ reportId: z.string() }) },
  responses: { 200: { description: 'The report.', content: json(Report) }, 404: notFound },
});

registerPath({
  method: 'put',
  path: `${base}/schedule`,
  tags: ['Projects'],
  summary: 'Change when the operations reports go out',
  description:
    'For an Admin or the person the reports go to, signed in. An agent is refused. Nothing is sent before the next time of the new schedule.',
  request: { params, body: { content: json(ReportScheduleSchema) } },
  responses: {
    200: { description: 'The reports with the new schedule.', content: json(Reports) },
    400: { description: 'Not a schedule.', content: json(ErrorBody) },
    403: { description: 'The caller may not change it.', content: json(ErrorBody) },
    404: notFound,
  },
});
