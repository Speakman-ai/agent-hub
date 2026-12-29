/** Zod schemas + OpenAPI registrations for `server/routes/qa-history.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  QA_HISTORY_DEFAULT_FILTER,
  QA_HISTORY_FILTERS,
  QA_HISTORY_RESULTS,
  type QaHistoryEntry,
} from '../../shared/utils/qaHistory.js';
import { FINALIZE_QA_MODES } from '../../shared/utils/finalizeQa.js';
import {
  QA_MISS_NOTE_MAX,
  QA_REPORT_DEFAULT_DAYS,
  QA_REPORT_GROUPS,
  QA_REPORT_REASONS,
  type QaReport,
} from '../../shared/utils/qaReport.js';
import {
  FinalizeQaEnvironmentLogSchema,
  FinalizeQaProgressComponent,
  FinalizeQaReportResponseSchema,
} from './finalize.openapi.js';

const BASE = '/api/projects/{projectId}/qa';
const TAGS = ['QA'];

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string() })),
});

const WHO =
  'Readable by the owner of the finalized session, the owner of a QA session that tested it, and Admins; when the finalized session is gone, also by whoever started the run.';

const reportDays = z.coerce
  .number()
  .int()
  .min(1)
  .max(365)
  .default(QA_REPORT_DEFAULT_DAYS)
  .openapi({ description: 'The period of the report, back from now.' });

export const QaHistoryListQuery = z.object({
  result: z.enum(QA_HISTORY_FILTERS).default(QA_HISTORY_DEFAULT_FILTER).openapi({
    description: '`tested` leaves out runs that had nothing to test or skipped QA.',
  }),
  q: z.string().max(200).optional().openapi({ description: 'Part of the name of the change.' }),
  cursor: z.string().max(200).optional().openapi({
    description: '`nextCursor` of the page before.',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  group: z.enum(QA_REPORT_GROUPS).optional().openapi({
    description:
      'Only the changes behind this number of `GET /qa/report`, over its `days`. `result` still applies, so send `all` with it. Changes that are still being tested are left out.',
  }),
  days: reportDays,
});

export const QaReportQuery = z.object({ days: reportDays });

export const QaMissRequestSchema = z.object({
  note: z.string().trim().max(QA_MISS_NOTE_MAX).default(''),
});

export const QaHistoryLinkQuery = z.object({
  plan: z.string().max(200).optional(),
  run: z.string().max(200).optional(),
});

export const QaHistoryEntrySchema = registerComponent(
  'QaHistoryEntry',
  z
    .object({
      id: z.string().openapi({ description: 'Id of the first Finalize run of the family.' }),
      name: z.string(),
      open: z.boolean().openapi({ description: 'The Finalize run is still going.' }),
      result: z.enum(QA_HISTORY_RESULTS),
      tone: z.enum(['ok', 'bad', 'warn', 'active', 'idle']),
      headline: z.string(),
      reason: z.string().nullable(),
      mode: z.enum(['advisory', 'required']),
      casesPassed: z.number().int(),
      casesTotal: z.number().int(),
      fixRounds: z.number().int(),
      at: z.number().openapi({
        description: 'Epoch ms: when the result came in; for an open run, when it started.',
      }),
      headSha: z.string(),
      videoMs: z.number().nullable().openapi({
        description: 'Length of the videos of the newest round. Null when there is none to watch.',
      }),
      pullRequest: z.object({ url: z.string(), number: z.number().int().nullable() }).nullable(),
      session: z.object({ id: z.string(), agentId: z.string() }).nullable().openapi({
        description: "Null when it was archived or deleted, or is not the caller's to open.",
      }),
      missed: z
        .object({ note: z.string(), by: z.string().nullable(), at: z.number() })
        .nullable()
        .openapi({ description: 'A person marked that a problem in this change got past QA.' }),
    })
    .openapi({
      description:
        'What Finalize QA said about one change: a Finalize run with its automatic retries and fix rounds.',
    }) satisfies z.ZodType<QaHistoryEntry>,
);

registerPath({
  method: 'get',
  path: `${BASE}/history`,
  tags: TAGS,
  summary: 'List what Finalize QA tested',
  description: `Newest first, one entry per change. ${WHO}`,
  request: { params: z.object({ projectId: z.string() }), query: QaHistoryListQuery },
  responses: {
    200: {
      description: 'One page. `open` has the runs still going, only on the first page.',
      content: json(
        z.object({
          open: z.array(QaHistoryEntrySchema),
          entries: z.array(QaHistoryEntrySchema),
          nextCursor: z.string().nullable(),
        }),
      ),
    },
    400: err('Invalid query.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/history-link`,
  tags: TAGS,
  summary: 'Find the entry a QA link points at',
  description:
    'For `/projects/<id>/qa?plan=&run=` links, as pull request notes have them. `removed_plan`: a plan of the removed QA module. `not_found` also covers entries the caller may not read.',
  request: { params: z.object({ projectId: z.string() }), query: QaHistoryLinkQuery },
  responses: {
    200: {
      description: 'What it points at.',
      content: json(
        z.object({
          kind: z.enum(['entry', 'removed_plan', 'not_found']),
          id: z.string().optional().openapi({ description: 'Set for `entry`.' }),
        }),
      ),
    },
    400: err('Invalid query.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/history/{entryId}`,
  tags: TAGS,
  summary: 'Read one QA result with its rounds',
  description: `Rounds are newest first, each as in a \`finalize_qa_round\` timeline message. ${WHO}`,
  request: { params: z.object({ projectId: z.string(), entryId: z.string() }) },
  responses: {
    200: {
      description: 'The entry and its rounds.',
      content: json(
        z.object({
          entry: QaHistoryEntrySchema,
          rounds: z.array(
            z.object({
              key: z.string(),
              at: z.number(),
              progress: FinalizeQaProgressComponent,
            }),
          ),
        }),
      ),
    },
    404: err('QA result not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/runs/{runId}/evidence`,
  tags: TAGS,
  summary: 'What QA saw in the round a QA run belongs to',
  description: `The same report as \`GET /api/sessions/{sessionId}/finalize-qa?qaRunId=\`, without needing the session. Only for QA runs of Finalize. ${WHO}`,
  request: { params: z.object({ projectId: z.string(), runId: z.string() }) },
  responses: {
    200: {
      description: 'Every case with its attempts.',
      content: json(FinalizeQaReportResponseSchema),
    },
    404: err('QA run not found.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/runs/{runId}/screenshots/{artifactId}`,
  tags: TAGS,
  summary: 'Download a screenshot of a QA run',
  description: `Only images attached to a result of a QA run of Finalize. ${WHO}`,
  request: {
    params: z.object({ projectId: z.string(), runId: z.string(), artifactId: z.string() }),
  },
  responses: {
    200: {
      description: 'The image.',
      content: { 'image/*': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    404: err('Screenshot not found.'),
    503: err('The artifact storage is unavailable.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/run-environments/{environmentId}/log`,
  tags: TAGS,
  summary: 'Start log of an environment QA tested in',
  description: `What the app printed while it was brought up, known passwords removed. ${WHO}`,
  request: { params: z.object({ projectId: z.string(), environmentId: z.string() }) },
  responses: {
    200: {
      description: 'The log, oldest line first.',
      content: json(FinalizeQaEnvironmentLogSchema),
    },
    404: err('QA environment not found.'),
  },
});

const spread = z.object({
  medianMs: z.number().nullable(),
  slowestTenthMs: z.number().nullable().openapi({
    description: 'The slowest tenth took at least this long. Null when too few were measured.',
  }),
  longestMs: z.number().nullable(),
  count: z.number().int(),
});
const count = z.number().int();

export const QaReportSchema = registerComponent(
  'QaReport',
  z
    .object({
      days: count,
      from: z.number(),
      to: z.number(),
      mode: z.enum(FINALIZE_QA_MODES),
      partial: z.boolean().openapi({
        description: 'The caller does not see every change of the project, so it covers a part.',
      }),
      tested: count.openapi({
        description: 'Changes QA set out to test: `passed` + `failed` + `couldNotTest`.',
      }),
      passed: count,
      failed: count,
      couldNotTest: count,
      reasons: z.array(z.object({ reason: z.enum(QA_REPORT_REASONS), changes: count })),
      outages: z
        .array(z.object({ from: z.number(), to: z.number(), changes: count, ongoing: z.boolean() }))
        .openapi({ description: 'Stretches in which QA itself was broken.' }),
      nothingToTest: count.openapi({ description: 'Left out of every rate.' }),
      caught: count.openapi({
        description:
          'Cases that failed twice and passed after the agent changed product code, and apps that did not start and then did.',
      }),
      caughtUnchecked: count.openapi({
        description: 'Of `caught`: it was not recorded which files the fix changed.',
      }),
      wrong: count.openapi({ description: 'Findings QA withdrew after the agent disputed them.' }),
      wrongChanges: count.openapi({
        description: 'Of `passed` and `failed`: changes with a wrong finding.',
      }),
      unsettled: count.openapi({ description: 'Failed twice, and not seen passing since.' }),
      flaky: count,
      testData: count.openapi({ description: 'Cases that could be judged once data was added.' }),
      missed: count.openapi({ description: 'Changes a person marked as missed by QA.' }),
      missedJudged: count.openapi({
        description: 'Of `passed` and `failed`: changes marked as missed.',
      }),
      waited: spread.openapi({
        description: 'Per change: from the end of the CI checks to the end of QA, over its rounds.',
      }),
      fixing: spread.openapi({ description: 'Per change that had one: time in QA fix rounds.' }),
      startUp: spread,
      testing: spread,
      catches: z.array(
        z.object({
          entryId: z.string(),
          change: z.string(),
          caseId: z.string().nullable(),
          title: z.string(),
          saw: z.string(),
          at: z.number(),
          videoRunId: z.string().nullable(),
        }),
      ),
    })
    .openapi({
      description: 'How well Finalize QA works in a project.',
    }) satisfies z.ZodType<QaReport>,
);

registerPath({
  method: 'get',
  path: `${BASE}/report`,
  tags: TAGS,
  summary: 'How well Finalize QA works',
  description: `Computed from the same entries as the history, over the ones the caller may read. ${WHO}`,
  request: { params: z.object({ projectId: z.string() }), query: QaReportQuery },
  responses: {
    200: { description: 'The report.', content: json(QaReportSchema) },
    400: err('Invalid query.'),
    404: err('Project not found.'),
  },
});

const missParams = z.object({ projectId: z.string(), entryId: z.string() });
const missResponses = {
  200: { description: 'The entry as it is now.', content: json(QaHistoryEntrySchema) },
  403: err('An agent asked: only a person can judge this.'),
  404: err('QA result not found.'),
};

registerPath({
  method: 'put',
  path: `${BASE}/history/{entryId}/missed`,
  tags: TAGS,
  summary: 'Mark that QA missed a problem in a change',
  description: `Counts as a miss in the report. Repeating it replaces the note. Who may read the entry may mark it. ${WHO}`,
  request: { params: missParams, body: { content: json(QaMissRequestSchema) } },
  responses: {
    ...missResponses,
    400: err('Invalid body.'),
    409: err('The change is still being tested, or QA did not test it.'),
  },
});

registerPath({
  method: 'delete',
  path: `${BASE}/history/{entryId}/missed`,
  tags: TAGS,
  summary: 'Undo "QA missed this"',
  request: { params: missParams },
  responses: missResponses,
});
