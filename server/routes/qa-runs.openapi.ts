/**
 * Zod schemas + OpenAPI registrations for what the QA agent sends during a run
 * (`server/routes/qa-runs.ts`). This companion owns the wire shape; lifecycle
 * rules live in `server/qa-status.ts`.
 */

import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  QA_BLOCKED_REASONS,
  QA_MISSING_DATA_MAX,
  QA_RUN_SCOPES,
  QA_RUN_STATUSES,
  QA_SIGN_IN_RESULTS,
  QA_VERDICTS,
} from '../qa-schema.js';

const ErrorResponse = registerComponent(
  'QaErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().optional().openapi({
        description:
          'Lifecycle error code from qa-status (e.g. run_not_running, out_of_scope, wrong_screen_size).',
      }),
      details: z.array(z.object({ path: z.array(z.any()), message: z.string() })).optional(),
    })
    .openapi({ description: 'Error envelope for QA routes.' }),
);

const RunScope = z.enum(QA_RUN_SCOPES);
const RunStatus = z.enum(QA_RUN_STATUSES);
const Verdict = z.enum(QA_VERDICTS);
const BlockedReason = z.enum(QA_BLOCKED_REASONS);

export const QaRunComponent = registerComponent(
  'QaRun',
  z.object({
    id: z.string(),
    planId: z.string(),
    iteration: z.number().int(),
    scope: RunScope,
    status: RunStatus,
    caseIds: z.array(z.string()).openapi({
      description: 'Case ids in scope, fixed when the run is queued.',
    }),
    sessionId: z.string().nullable(),
    startedBy: z.string().nullable(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    createdAt: z.string(),
  }),
);

export const QaResultComponent = registerComponent(
  'QaResult',
  z.object({
    id: z.string(),
    runId: z.string(),
    caseId: z.string(),
    caseVersion: z.number().int(),
    verdict: Verdict,
    actual: z.string(),
    notes: z.string(),
    blockedReason: BlockedReason.nullable().openapi({
      description: 'Set when the case is `blocked` for a reason Finalize can act on.',
    }),
    missingData: z.string().nullable().openapi({
      description: 'With `missing_test_data`: which records do not exist.',
    }),
    blockedAccount: z.object({ id: z.string(), label: z.string() }).nullable().openapi({
      description: 'With `login_refused` or `login_broken`: the test account that was tried.',
    }),
    screenshotArtifactIds: z.array(z.string()).openapi({
      description:
        "Artifact ids uploaded by the run's session. Ids from any other session are refused (400, code `artifact_not_owned`).",
    }),
    screenshots: z
      .array(z.object({ id: z.string(), filename: z.string(), contentType: z.string() }))
      .openapi({
        description:
          "Metadata for screenshotArtifactIds still present in the run session's artifacts, in order. Open each through that session's artifact content route.",
      }),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

export const RecordQaResultRequestSchema = z.object({
  caseId: z.string().min(1, 'caseId is required'),
  verdict: Verdict,
  actual: z.string().optional(),
  notes: z.string().optional(),
  blockedReason: BlockedReason.optional().openapi({
    description:
      'Only with verdict `blocked`. `missing_test_data`: the case needs records that do not exist and that the test account cannot create. `login_refused`: the app did not accept any account that could do the case. `login_broken`: the login page or its API does not work; stored as `fail` when a login worked before, since the change is then the likely cause.',
  }),
  missingData: z.string().max(QA_MISSING_DATA_MAX).optional().openapi({
    description: 'Required with `missing_test_data`: which records, in what state, for which user.',
  }),
  accountId: z.string().max(64).optional().openapi({
    description:
      'Required with `login_refused` and `login_broken`: a Finalize QA account whose sign-in was reported in this run.',
  }),
  otherAccountIds: z.array(z.string().min(1).max(64)).max(50).optional().openapi({
    description:
      'With `login_refused`: every other account that could do the case. Each must have been refused in this run with the username and password it has now, else 409 `login_not_reported`, `login_changed` or `login_works`. When the login of one was reported as broken, the case is recorded as `login_broken` with that account instead.',
  }),
  allRemaining: z.boolean().optional().openapi({
    description:
      'Only with `login_refused` or `login_broken`: also record every in-scope case without a result. Refused with 409 `try_another_account` or `login_works` unless the login failed for every account tried, the main one included. For `login_refused` that takes three refusals, or as many as there are accounts.',
  }),
  screenshotArtifactIds: z.array(z.string()).optional(),
});

export const ReportQaSignInRequestSchema = z.object({
  accountId: z.string().min(1).max(64),
  result: z.enum(QA_SIGN_IN_RESULTS).openapi({
    description:
      '`refused`: the app answered and did not accept the account. `broken`: the login page or its API does not work.',
  }),
  message: z.string().max(2000).optional().openapi({
    description: 'What the page showed, word for word, when it did not work.',
  }),
});

const runParams = z.object({ projectId: z.string(), planId: z.string(), runId: z.string() });

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorResponse) });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});

const TAGS = ['QA'];
const RUN = '/api/projects/{projectId}/qa/plans/{planId}/runs/{runId}';
const notFound = err('Project, case, or run not found.');
const conflict = err(
  'Refused by the run lifecycle (see `code`). `no_environment`: the run does not test an environment of its own.',
);
const invalid = err('Validation failed.');

const RunEnvelope = z.object({ run: QaRunComponent });

registerPath({
  method: 'get',
  path: RUN,
  tags: TAGS,
  summary: 'Get a run with its results',
  request: { params: runParams },
  responses: {
    200: ok('Run detail.', z.object({ run: QaRunComponent, results: z.array(QaResultComponent) })),
    404: notFound,
    409: conflict,
  },
});

registerPath({
  method: 'post',
  path: `${RUN}/finish`,
  tags: TAGS,
  summary: 'Finish a running run; passed/failed is derived from the verdicts',
  request: { params: runParams },
  responses: { 200: ok('Updated run.', RunEnvelope), 404: notFound, 409: conflict },
});

registerPath({
  method: 'post',
  path: `${RUN}/results`,
  tags: TAGS,
  summary: 'Record or replace the verdict for one case in a running run',
  description:
    "Once every in-scope case has a result the run finishes on its own, passed when all verdicts are `pass`, and the run session gets a chat summary. 409 `out_of_scope` for a case outside the run; 409 `wrong_screen_size` for a case tested before its turn while the browser had another case's screen size; 400 `artifact_not_owned` when a screenshot id was not uploaded by the run session; 400 `invalid_blocked_reason` for a `blockedReason` without its description, or with another verdict.",
  request: { params: runParams, body: { content: json(RecordQaResultRequestSchema) } },
  responses: {
    200: ok(
      'Stored result and the run, finished when this was the last in-scope case.',
      z.object({ result: QaResultComponent, run: QaRunComponent }),
    ),
    400: invalid,
    404: notFound,
    409: conflict,
  },
});

registerPath({
  method: 'post',
  path: `${RUN}/sign-ins`,
  tags: TAGS,
  summary: 'Report whether a test account could sign in during a Finalize QA run',
  description:
    'The report is checked against what the browser recorded. 409 `login_retry`: the login answered with an error of its own, so wait and try again before it counts. 409 `login_was_refused`: `broken` was reported, but the app refused the account. A refusal is kept for the project, and Admins are notified once, until the account signs in or is changed.',
  request: { params: runParams, body: { content: json(ReportQaSignInRequestSchema) } },
  responses: {
    200: ok(
      'The recorded sign-in.',
      z.object({
        signIn: z.object({
          accountId: z.string(),
          account: z.string(),
          result: z.enum(QA_SIGN_IN_RESULTS),
          detail: z.string(),
        }),
      }),
    ),
    400: invalid,
    404: notFound,
    409: conflict,
  },
});
