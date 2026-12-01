/**
 * Zod schemas + OpenAPI registrations for the Skill Builder eval routes
 * (Phase 3 — eval-driven test loop). Side-effect `registerPath` calls land in
 * `docs/api/openapi.yaml` via `server/openapi/generate.ts`, which imports every
 * `routes/*.ts` module. Keeps `routes/skill-evals.ts` focused on handlers.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { EVAL_ASSERTION_TYPES } from '../skill-evals.js';
import { LessonEvalEvidenceSchema } from './skills.openapi.js';

const AssertionSchema = z
  .object({
    type: z.enum(EVAL_ASSERTION_TYPES).openapi({
      description:
        'Check kind. `contains`/`not_contains` are case-sensitive substring; `icontains` is case-insensitive; `regex` is a JS regular-expression source matched against the output.',
    }),
    value: z.string().openapi({ example: 'cd server && npx vitest' }),
  })
  .strict()
  .openapi({ description: 'One objective pass/fail check applied to a run output.' });

const EvalSchema = z
  .object({
    id: z.string().openapi({
      description: 'Slug id (lowercase letters, digits, hyphens) — lets a single eval be re-run.',
      example: 'happy-path',
    }),
    prompt: z.string().openapi({
      description: 'Realistic user prompt fed identically to the with-skill and baseline runs.',
      example: 'How do I run only the server tests for the file I just edited?',
    }),
    assertions: z.array(AssertionSchema).optional().openapi({
      description:
        'Objective checks. Omit for a subjective eval that only gets a side-by-side diff (no auto pass/fail).',
    }),
  })
  .strict()
  .openapi({
    description:
      'A single eval: one prompt plus optional objective assertions. Unknown fields are rejected (a typo like "assertion" would otherwise silently drop the checks).',
  });

const EvalsBodySchema = registerComponent(
  'SkillEvalsBody',
  z
    .object({
      evals: z.array(EvalSchema),
      version: z.number().int().optional().openapi({
        description:
          'Optional, server-managed. The saved evals.json file carries `version` (currently 1); it is accepted here so the file can be round-tripped back verbatim, but clients normally send only `evals` and the server writes the canonical version.',
      }),
    })
    .openapi({ description: 'The eval suite for a skill (2-3 prompts is typical; max 10).' }),
);

const EvalsListSchema = registerComponent(
  'SkillEvalsList',
  z.object({ evals: z.array(EvalSchema) }).openapi({ description: 'The skill eval suite.' }),
);

const GradeSchema = z.object({
  graded: z.boolean(),
  passed: z.boolean(),
  assertionResults: z.array(
    z.object({
      assertion: AssertionSchema,
      passed: z.boolean(),
      timedOut: z.boolean().optional().openapi({
        description:
          'Set on a regex assertion aborted by the ReDoS time bound (treated as not matched).',
      }),
    }),
  ),
});

const VariantResultSchema = z.object({
  output: z.string(),
  grade: GradeSchema,
  error: z.string().optional(),
});

const EvalRunSummarySchema = registerComponent(
  'SkillEvalRunSummary',
  z
    .object({
      skillId: z.string(),
      total: z.number(),
      graded: z.number().openapi({ description: 'Count of evals with assertions (auto-graded).' }),
      withSkillPassed: z.number(),
      baselinePassed: z.number(),
      improvedCount: z
        .number()
        .openapi({ description: 'Objective evals that went baseline-fail → with-skill-pass.' }),
      results: z.array(
        z.object({
          evalId: z.string(),
          prompt: z.string(),
          graded: z.boolean(),
          withSkill: VariantResultSchema,
          baseline: VariantResultSchema,
          improved: z.boolean().nullable(),
        }),
      ),
      markdown: z
        .string()
        .openapi({ description: 'Rendered side-by-side report the coach surfaces / saves.' }),
      engine: z.string(),
      model: z.string(),
      runId: z.string().nullable().openapi({
        description:
          'Id of the stored history row for this run. Null when storing it failed; the run itself still succeeded.',
      }),
    })
    .openapi({ description: 'With-skill vs baseline run summary plus a Markdown report.' }),
);

const RunBodySchema = registerComponent(
  'SkillEvalRunBody',
  z
    .object({
      evals: z.array(EvalSchema).optional().openapi({
        description:
          'Inline eval suite to run instead of the saved evals.json — iterate on the suite without PUTting it first. Only skips saving the eval suite; the skill itself must already be saved (its SKILL.md is loaded from disk).',
      }),
      evalIds: z.array(z.string()).min(1).optional().openapi({
        description:
          'Restrict the run to these eval ids (single-prompt re-run). Must be non-empty when present — an empty array is a 400, not "run everything" (omit the field to run the whole suite). Every id must exist in the suite — a partial miss is a 400 listing the missing ids, never a silent run of the resolvable subset.',
      }),
      engine: z.enum(['claude-code', 'cursor-agent', 'codex-cli']).optional().openapi({
        description:
          'Engine to run on. Must be an agent CLI — Gemini is excluded. An unknown value is rejected (400). When set, this is the engine the run uses: if it is unavailable the request 400s rather than silently falling back to another CLI (which would make results misleading). Omit to fall back across the agent CLIs.',
      }),
      model: z.string().optional().openapi({ description: 'Model override (non-empty).' }),
      timeoutMs: z.number().int().optional().openapi({
        description:
          'Per-run timeout (ms). Must be an integer in [1000, 600000]; out of range is 400.',
      }),
    })
    .strict()
    .openapi({
      description:
        'Options for an eval run. All fields optional; unknown keys are rejected (400) so a typo cannot silently change the run.',
    }),
);

const ErrorResponse = registerComponent(
  'SkillEvalsError',
  z.object({ error: z.string(), code: z.string().optional() }),
);

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

const params = z.object({
  projectId: z.string().openapi({ description: 'Project ID (slug).' }),
  skillId: z.string().openapi({ description: 'Project skill slug (folder id).' }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills/{skillId}/evals',
  tags: ['Skills'],
  summary: 'Read a skill eval suite',
  description:
    'Returns the eval suite at `<dataDir>/project-skills/<projectId>/<skillId>/evals/evals.json`. An absent file yields `{ evals: [] }`. A present-but-invalid file returns 422.',
  request: { params },
  responses: {
    200: { description: 'The eval suite.', content: jsonContent(EvalsListSchema) },
    400: errorResponse('No project skill store / invalid skill id.'),
    404: errorResponse('Project or skill not found.'),
    422: errorResponse('evals.json present but invalid.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/skills/{skillId}/evals',
  tags: ['Skills'],
  summary: 'Write a skill eval suite',
  description:
    'Validates and writes the eval suite to `evals/evals.json`. Eval ids must be unique slugs; each prompt is required; assertions are optional objective checks (`regex` patterns are compiled at write time).',
  request: { params, body: { content: jsonContent(EvalsBodySchema) } },
  responses: {
    200: { description: 'The written eval suite.', content: jsonContent(EvalsListSchema) },
    400: errorResponse('Validation failed.'),
    401: errorResponse('Authentication required.'),
    403: errorResponse('Requires the Admin role or higher (project mutation).'),
    404: errorResponse('Project or skill not found.'),
    500: errorResponse('Filesystem write error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/evals/run',
  tags: ['Skills'],
  summary: 'Run a skill eval suite (with-skill vs baseline)',
  description:
    "Runs each eval prompt twice — once with the skill's SKILL.md injected as the system prompt (with-skill) and once without (baseline) — grades both against the eval assertions, and returns a structured summary plus a rendered Markdown report. Uses the saved evals.json unless an inline `evals` array is supplied. Gemini is excluded from the engine fallback chain.",
  request: { params, body: { content: jsonContent(RunBodySchema) } },
  responses: {
    200: { description: 'Run summary + report.', content: jsonContent(EvalRunSummarySchema) },
    400: errorResponse(
      'No evals defined / body validation failed / unknown evalIds / requested engine unavailable.',
    ),
    401: errorResponse('Authentication required.'),
    403: errorResponse('Requires the Admin role or higher (spawns agent CLIs).'),
    404: errorResponse('Project, skill, or SKILL.md not found.'),
    422: errorResponse('Saved evals.json invalid.'),
    500: errorResponse('Spawn / runtime error.'),
  },
});

const StoredVariantSchema = z.object({
  passed: z
    .boolean()
    .openapi({ description: 'All assertions passed. False for an ungraded case.' }),
  assertions: z.array(
    z.object({
      type: z.enum(EVAL_ASSERTION_TYPES),
      value: z.string(),
      passed: z.boolean(),
      timedOut: z.boolean().optional(),
    }),
  ),
  excerpt: z.string().openapi({
    description:
      'Redacted start of the model reply (at most 400 characters). The full reply is not stored.',
  }),
  error: z.string().optional(),
});

const StoredCaseSchema = z.object({
  evalId: z.string(),
  definitionHash: z
    .string()
    .openapi({ description: "Hash of this eval's prompt and assertions at run time." }),
  graded: z.boolean(),
  withSkill: StoredVariantSchema,
  baseline: StoredVariantSchema,
});

const runFields = {
  id: z.string(),
  projectId: z.string(),
  skillId: z.string(),
  kind: z.enum(['run', 'candidate']).openapi({
    description:
      '`run` is normal history. `candidate` is a run of a skill text not on disk (a pending lesson applied), linked by `candidateFor`.',
  }),
  candidateFor: z.string().nullable(),
  skillHash: z.string().openapi({
    description:
      'sha256 of the exact skill injection the with-skill variant was given, lessons included. Equal hashes mean the same skill.',
  }),
  evalsHash: z.string().openapi({ description: 'sha256 of the eval definitions that ran.' }),
  triggeredBy: z.string().nullable(),
  engine: z.string().nullable(),
  model: z.string().nullable(),
  total: z.number().int(),
  graded: z.number().int(),
  withSkillPassed: z.number().int(),
  baselinePassed: z.number().int(),
  createdAt: z.string().openapi({ description: 'ISO 8601.' }),
};

const RunListItemSchema = registerComponent(
  'SkillEvalHistoryItem',
  z.object(runFields).openapi({ description: 'A stored eval run without per-case results.' }),
);

const StoredRunSchema = registerComponent(
  'SkillEvalHistoryRun',
  z
    .object({ ...runFields, cases: z.array(StoredCaseSchema) })
    .openapi({ description: 'A stored eval run with per-case, per-assertion results.' }),
);

const VerdictPair = z.object({
  withSkill: z.enum(['pass', 'fail', 'ungraded']),
  baseline: z.enum(['pass', 'fail', 'ungraded']),
});
const ChangeEnum = z.enum([
  'newly_passing',
  'newly_failing',
  'unchanged',
  'added',
  'removed',
  'ungraded',
]);
const Totals = z.object({
  total: z.number().int(),
  graded: z.number().int(),
  withSkillPassed: z.number().int(),
  baselinePassed: z.number().int(),
});

const ComparisonSchema = registerComponent(
  'SkillEvalRunComparison',
  z
    .object({
      previousRunId: z.string(),
      currentRunId: z.string(),
      skillChanged: z.boolean(),
      evalsChanged: z.boolean(),
      cases: z.array(
        z.object({
          evalId: z.string(),
          change: ChangeEnum.openapi({
            description:
              'Judged on the with-skill variant. `ungraded` means one side had no assertions.',
          }),
          previous: VerdictPair.nullable(),
          current: VerdictPair.nullable(),
          definitionChanged: z.boolean(),
        }),
      ),
      counts: z.record(ChangeEnum, z.number().int()),
      previous: Totals,
      current: Totals,
    })
    .openapi({
      description: 'Per-case differences between two runs of the same skill, matched by eval id.',
    }),
);

const runParams = params.extend({ runId: z.string().openapi({ description: 'Eval run id.' }) });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills/{skillId}/evals/runs',
  tags: ['Skills'],
  summary: 'List stored eval runs for a skill',
  description:
    'Normal eval runs for the skill, newest first. Candidate runs are not listed. Only the last N runs per skill are kept (`skillEvalHistoryLimit`, default 50).',
  request: {
    params,
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({ example: 20 }),
      offset: z.coerce.number().int().min(0).optional().openapi({ example: 0 }),
    }),
  },
  responses: {
    200: {
      description: 'A page of runs.',
      content: jsonContent(
        z.object({
          runs: z.array(RunListItemSchema),
          total: z.number().int(),
          limit: z.number().int(),
          offset: z.number().int(),
        }),
      ),
    },
    400: errorResponse('Invalid skill id or query.'),
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills/{skillId}/evals/runs/{runId}',
  tags: ['Skills'],
  summary: 'Read one stored eval run',
  request: { params: runParams },
  responses: {
    200: {
      description: 'The run and the id of the previous normal run for the same skill.',
      content: jsonContent(
        z.object({ run: StoredRunSchema, previousRunId: z.string().nullable() }),
      ),
    },
    400: errorResponse('Invalid skill id.'),
    404: errorResponse('Project or run not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills/{skillId}/evals/runs/{runId}/compare',
  tags: ['Skills'],
  summary: 'Compare an eval run with the previous run',
  description:
    'Compares the run with the previous normal run for the same skill. `previous` and `comparison` are null for the first run.',
  request: { params: runParams },
  responses: {
    200: {
      description: 'The two runs and their comparison.',
      content: jsonContent(
        z.object({
          run: StoredRunSchema,
          previous: StoredRunSchema.nullable(),
          comparison: ComparisonSchema.nullable(),
        }),
      ),
    },
    400: errorResponse('Invalid skill id.'),
    404: errorResponse('Project or run not found.'),
  },
});

const LessonEvalRunBodySchema = z
  .object({
    mergeIntoLessonId: z
      .string()
      .regex(/^lesson-[0-9a-f]{8}$/)
      .nullable()
      .optional()
      .openapi({
        description:
          'Merge target picked on the pending item. The candidate skill text is built the way approving with this choice would build it.',
      }),
  })
  .strict();

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/improvements/{improvementId}/evals/run',
  tags: ['Skills'],
  summary: 'Run evals with and without a pending lesson',
  description:
    "Runs the skill's evals on the skill as it is and on the skill with the pending lesson applied (the way approving with the given merge target would apply it), with no tools, and stores the comparison on the pending item as `evidence.evals`. Starts in the background and broadcasts `skill_improvement_update` when it ends (action `evidence`, or `evidence_failed` with `error` when the evidence could not be stored; the pending list then shows `evalStatus.lastRunError`); a call while a run for the same item is in flight is a no-op. Never changes the item's status. Counts against a per-project daily cap (`lessonEvalDailyCap`, default 10).",
  request: {
    params: params.extend({
      improvementId: z.string().openapi({ description: 'Pending improvement id (UUID).' }),
    }),
    body: { content: jsonContent(LessonEvalRunBodySchema) },
  },
  responses: {
    200: {
      description: 'The run could not start (for example no AI account); stored as evidence.',
      content: jsonContent(
        z.object({ status: z.literal('failed'), evidence: LessonEvalEvidenceSchema }),
      ),
    },
    202: {
      description: 'Running. `alreadyRunning` is true when this call was a no-op.',
      content: jsonContent(z.object({ status: z.literal('running'), alreadyRunning: z.boolean() })),
    },
    400: errorResponse('Invalid skill id or body.'),
    401: errorResponse('Authentication required.'),
    403: errorResponse('Requires the Admin role or higher, same as approve.'),
    404: errorResponse('Project, skill or pending item not found.'),
    409: errorResponse(
      'Default skill, item already reviewed, merge target not an active lesson, or the skill has no evals (`code: no_evals`).',
    ),
    429: errorResponse("The project's daily lesson eval cap is used up (`code: daily_cap`)."),
    500: errorResponse('Runtime error.'),
  },
});
