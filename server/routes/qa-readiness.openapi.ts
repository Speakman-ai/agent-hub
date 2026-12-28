/**
 * Zod schemas + OpenAPI registrations for the QA readiness check
 * (`server/routes/qa-readiness.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  QA_READINESS_CHECK_IDS,
  QA_READINESS_CHECK_STATUSES,
  QA_READINESS_LEVELS,
} from '../../shared/utils/qaReadiness.js';

const BASE = '/api/projects/{projectId}/qa/readiness';
const TAGS = ['QA'];

export const QaReadinessQuerySchema = z.object({ sessionId: z.string().min(1).optional() });
export const StartQaReadinessRequestSchema = z.object({
  sessionId: z.string().min(1).optional().openapi({
    description:
      "Check this session's own commit (the HEAD of its worktree, without uncommitted edits) instead of the default branch. The caller must own the session.",
  }),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const projectParams = z.object({ projectId: z.string() });

const Level = z.enum(QA_READINESS_LEVELS);

const Check = registerComponent(
  'QaReadinessCheck',
  z
    .object({
      id: z.string(),
      projectId: z.string(),
      sessionId: z.string().nullable().openapi({
        description: 'The session whose own commit was checked. Null: the default branch.',
      }),
      branch: z.string().nullable(),
      headSha: z.string(),
      status: z.enum(['running', 'finished', 'could_not_check', 'cancelled']).openapi({
        description:
          '`could_not_check`: the runner, the QA agent or the Hub let it down. It says nothing about the project, so it has no level.',
      }),
      step: z.enum(['setup', 'boot', 'test']),
      waitingReason: z.string().nullable(),
      level: Level.nullable(),
      checks: z
        .array(
          z.object({
            id: z.enum(QA_READINESS_CHECK_IDS),
            status: z.enum(QA_READINESS_CHECK_STATUSES).openapi({
              description:
                '`warning`: something to fix that does not keep QA from testing the project, such as a test account other than the main one that is refused.',
            }),
            detail: z.string(),
            nextStep: z
              .string()
              .nullable()
              .openapi({ description: 'Set for a failed check or a warning.' }),
            blocker: z
              .enum(['secure_cookie', 'allow_list', 'wrong_password', 'no_account'])
              .optional()
              .openapi({ description: 'Why signing in failed, when the evidence shows it.' }),
          }),
        )
        .openapi({ description: 'All checks in order, once finished. Empty before.' }),
      screens: z.array(
        z.object({
          name: z.string(),
          route: z.string(),
          loaded: z.boolean(),
          hasData: z.boolean(),
          emptyByDesign: z.boolean(),
          missing: z.string().nullable(),
          screenshotArtifactId: z.string().nullable(),
        }),
      ),
      qaRunId: z.string().nullable().openapi({
        description:
          'The QA run that opened the screens. Its video is at `/qa/runs/{runId}/video`.',
      }),
      error: z.object({ code: z.string(), message: z.string() }).nullable(),
      promotedAt: z.number().nullable().openapi({
        description: "When a session's result began to count for the project, its work merged.",
      }),
      startedAt: z.number(),
      finishedAt: z.number().nullable(),
    })
    .openapi({ description: 'One QA readiness check. Times are epoch ms.' }),
);

const State = registerComponent(
  'QaReadinessState',
  z
    .object({
      level: Level.nullable(),
      outOfDate: z.boolean().openapi({
        description:
          'The environment, seed, test accounts or data setting changed since the result, or a QA run found a test account refused since. A new commit alone does not count.',
      }),
      brokenLogins: z
        .array(
          z.object({
            accountId: z.string(),
            label: z.string(),
            detail: z.string(),
            at: z.number(),
          }),
        )
        .optional()
        .openapi({
          description:
            'Test accounts refused after the result, that have not signed in or been changed since.',
        }),
      result: Check.nullable(),
      running: Check.nullable().openapi({
        description: "The project's one running check, whatever commit it is of.",
      }),
      lastAttempt: Check.nullable().openapi({
        description: 'The newest check that ended, also when it has no result.',
      }),
      canTurnOn: z.boolean().openapi({
        description: 'Whether `finalizeQa.mode` may be turned on. Always about the default branch.',
      }),
      gap: z
        .object({
          check: z.enum(QA_READINESS_CHECK_IDS).nullable(),
          message: z.string(),
          nextStep: z.string(),
        })
        .nullable(),
    })
    .openapi({ description: 'Whether Finalize QA can test a project.' }),
);

registerPath({
  method: 'get',
  path: BASE,
  tags: TAGS,
  summary: 'Read how ready a project is for Finalize QA',
  description:
    "The newest finished check of the default branch, or with `sessionId` of that session's own commit. A session's result counts for the project once its work is merged.",
  request: { params: projectParams, query: QaReadinessQuerySchema },
  responses: {
    200: { description: 'The state.', content: json(State) },
    400: err('Invalid query.'),
    404: err('Project or session not found.'),
    500: err('It could not be read.'),
  },
});

const Started = z.object({
  check: Check,
  joined: z.boolean(),
  wakesSession: z.boolean().openapi({
    description:
      "True when the session's own agent started or joined the check: Agent Hub starts its next turn when the check ends.",
  }),
});

registerPath({
  method: 'post',
  path: BASE,
  tags: TAGS,
  summary: 'Start a QA readiness check',
  description:
    'Boots the QA environment and has the QA agent sign in and open the main screens. It takes minutes and runs in the background: read the state, or listen for `qa_update` events with action `readiness_updated`. A project has one check at a time; a second request joins it (200, `joined: true`), so compare `headSha` and `sessionId`.',
  request: {
    params: projectParams,
    body: { content: json(StartQaReadinessRequestSchema), required: false },
  },
  responses: {
    200: {
      description: 'Joined the running check.',
      content: json(Started),
    },
    202: {
      description: 'Started.',
      content: json(Started),
    },
    400: err('Invalid body.'),
    404: err('Project or session not found.'),
    409: err('There is no commit to check.'),
    500: err('It could not be started.'),
  },
});

registerPath({
  method: 'post',
  path: `${BASE}/cancel`,
  tags: TAGS,
  summary: 'Cancel the running QA readiness check',
  request: { params: projectParams },
  responses: {
    200: {
      description: '`cancelled` is false when none was running.',
      content: json(z.object({ cancelled: z.boolean() })),
    },
    404: err('Project not found.'),
    500: err('It could not be cancelled.'),
  },
});

registerPath({
  method: 'get',
  path: `${BASE}/{checkId}/screenshots/{artifactId}`,
  tags: TAGS,
  summary: 'Read a screenshot of a QA readiness check',
  request: {
    params: projectParams.extend({ checkId: z.string(), artifactId: z.string() }),
  },
  responses: {
    200: {
      description: 'The image.',
      content: { 'image/png': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    404: err('Not a screenshot of this check.'),
    503: err('The artifact store is unavailable.'),
  },
});
