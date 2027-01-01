/** Schemas of `evidence-log.ts`. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  EVIDENCE_CSV_COLUMNS,
  EVIDENCE_KINDS,
  EVIDENCE_MAX_DAYS,
  EVIDENCE_RETENTION_DAYS,
} from '../../shared/utils/securityEvidence.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const ErrorBody = z.object({ error: z.string() });

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a day like 2026-12-21.')
  .openapi({ example: '2026-12-21' });

export const EvidencePeriodSchema = z.object({
  from: day.openapi({ description: 'First day, UTC. Included.' }),
  to: day.openapi({
    description: `The day after the last one, UTC. Excluded, as in the operations report. At most ${EVIDENCE_MAX_DAYS} days after \`from\`.`,
  }),
});

export const EvidenceExportSchema = EvidencePeriodSchema.extend({
  format: z.enum(['csv', 'json']).optional().openapi({ description: 'Default `json`.' }),
});

export const EvidenceRetentionSchema = z
  .object({
    retentionDays: z
      .number()
      .refine((days) => (EVIDENCE_RETENTION_DAYS as readonly number[]).includes(days), {
        message: `retentionDays is one of ${EVIDENCE_RETENTION_DAYS.join(', ')}.`,
      })
      .openapi({ description: `One of ${EVIDENCE_RETENTION_DAYS.join(', ')}.` }),
  })
  .strict();

const EvidenceLog = registerComponent(
  'EvidenceLog',
  z
    .object({
      projectId: z.string(),
      projectName: z.string(),
      periodStart: z.string().openapi({ description: 'Midnight UTC, included.' }),
      periodEnd: z.string().openapi({ description: 'Midnight UTC, excluded.' }),
      retentionDays: z.number().int().openapi({
        description: 'How long entries are kept. Older ones are not listed, whatever the period.',
      }),
      entries: z
        .array(
          z.object({
            id: z.string(),
            at: z.string(),
            kind: z.enum(EVIDENCE_KINDS),
            title: z.string(),
            result: z.string().openapi({
              description:
                'How it ended. A change reads "Merged, no checks recorded" when no Finalize run or checks are recorded for the commit that was merged.',
            }),
            people: z.array(
              z.object({
                role: z.string().openapi({ example: 'Merged by' }),
                userId: z
                  .string()
                  .nullable()
                  .openapi({ description: 'Null for Agent Hub itself and for removed accounts.' }),
                name: z.string(),
              }),
            ),
            details: z.array(z.string()),
            controls: z.array(z.string()).openapi({
              description: 'Control ids the scanner names for a finding, such as `SOC2-CC6.1`.',
            }),
            reference: z
              .string()
              .nullable()
              .openapi({ description: 'A commit, deployment or approval id.' }),
            route: z.string().nullable().openapi({ description: 'Hash path of its page.' }),
          }),
        )
        .openapi({ description: 'Oldest first.' }),
    })
    .strict(),
);

const params = z.object({ projectId: z.string() });
const base = '/api/projects/{projectId}/evidence-log';
const refused = {
  400: { description: 'Not a period.', content: json(ErrorBody) },
  403: {
    description: 'The caller is an agent, or below Admin.',
    content: json(ErrorBody),
  },
  404: {
    description: 'No such project, or one created without the self-running option.',
    content: json(ErrorBody),
  },
};

registerPath({
  method: 'get',
  path: base,
  tags: ['Projects'],
  summary: 'The evidence log of a self-running project',
  description:
    'Security scans and findings, merged changes with their review, tests and QA, deploys and rollbacks, approvals and who answered, and changes of the self-running option, for whole UTC days. For an Admin or Owner, signed in as a person. Entries cannot be changed or deleted. Also there while the option is off.',
  request: { params, query: EvidencePeriodSchema },
  responses: { 200: { description: 'The entries.', content: json(EvidenceLog) }, ...refused },
});

registerPath({
  method: 'get',
  path: `${base}/export`,
  tags: ['Projects'],
  summary: 'Export the evidence log of a period',
  description: `The same entries as the log, as a file. \`json\` is the answer of the log itself. \`csv\` has one line per entry with the columns ${EVIDENCE_CSV_COLUMNS.join(', ')}, and joins lists with "; ".`,
  request: { params, query: EvidenceExportSchema },
  responses: {
    200: {
      description: 'The file.',
      content: { ...json(EvidenceLog), 'text/csv': { schema: z.string() } },
    },
    ...refused,
  },
});

registerPath({
  method: 'put',
  path: `${base}/retention`,
  tags: ['Projects'],
  summary: 'Change how long evidence is kept',
  description:
    'For an Admin or Owner, signed in as a person. A shorter time removes older entries for good.',
  request: { params, body: { content: json(EvidenceRetentionSchema) } },
  responses: {
    200: {
      description: 'Stored.',
      content: json(z.object({ projectId: z.string(), retentionDays: z.number().int() })),
    },
    ...refused,
  },
});
