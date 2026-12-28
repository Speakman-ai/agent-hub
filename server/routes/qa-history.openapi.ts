/** Zod schemas + OpenAPI registrations for `server/routes/qa-history.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  QA_HISTORY_DEFAULT_FILTER,
  QA_HISTORY_FILTERS,
  QA_HISTORY_RESULTS,
  type QaHistoryEntry,
} from '../../shared/utils/qaHistory.js';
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

export const QaHistoryListQuery = z.object({
  result: z.enum(QA_HISTORY_FILTERS).default(QA_HISTORY_DEFAULT_FILTER).openapi({
    description: '`tested` leaves out runs that had nothing to test or skipped QA.',
  }),
  q: z.string().max(200).optional().openapi({ description: 'Part of the name of the change.' }),
  cursor: z.string().max(200).optional().openapi({
    description: '`nextCursor` of the page before.',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(30),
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
