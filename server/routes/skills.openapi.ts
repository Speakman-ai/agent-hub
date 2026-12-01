/**
 * Zod schemas + OpenAPI registrations for the write-side project skill routes
 * (Skill Builder, Phase 1).
 *
 * Imported for two reasons (same contract as the other `*.openapi.ts`
 * companions):
 *   1. `server/openapi/generate.ts` imports every `routes/*.ts` module so the
 *      side-effect `registerPath` calls land in `docs/api/openapi.yaml`.
 *   2. Keeps `routes/skills.ts` readable — the route file owns the handlers,
 *      this file owns the published contract.
 *
 * Only the new POST/PUT write routes are registered here; the legacy
 * read/delete/toggle routes remain pre-existing coverage debt tracked in
 * `scripts/openapi-coverage-baseline.json`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { ALLOWED_SKILL_CATEGORIES } from '../skill-write.js';

const SkillCredentialSpecSchema = z
  .object({
    name: z.string().openapi({
      description: 'POSIX env var name the credential is injected as.',
      example: 'EXAMPLE_API_KEY',
    }),
    label: z.string().optional(),
    description: z.string().optional(),
    required: z.boolean().optional(),
    type: z.enum(['string', 'secret', 'file', 'json']).optional(),
    docs_url: z.string().optional(),
  })
  .openapi({ description: 'A single declarative credential the skill needs at spawn time.' });

// Field fragments shared by every request variant
//
// The runtime contract (`validateAndComposeSkill`) accepts the skill identity
// (`name`) + `description` either as explicit structured fields OR parsed out
// of a raw `content` SKILL.md string. The published schema must model that as
// a union so generated clients/docs don't reject a valid `content`-only
// request — making the two identity fields blanket-required misrepresents the
// API. `z.union` emits an `anyOf` (not `oneOf`), which is the correct operator
// here: a body that carries BOTH structured fields and `content` legitimately
// satisfies both variants, and `oneOf` would reject that as ambiguous. Each
// variant below sets only the fields it genuinely requires; the rest are
// shared optionals.

const nameField = z.string().openapi({
  description:
    'Skill slug + frontmatter name: lowercase letters, digits and hyphens. On PUT it must match the `:skillId` path segment (rename is not supported).',
  example: 'jira-triage',
});
const descriptionField = z.string().openapi({
  description:
    'Trigger text — the single most important field. State WHAT the skill does and WHEN to use it.',
  example: 'Triage Jira issues. TRIGGER when the user mentions Jira tickets or sprint triage.',
});
const contentField = z.string().openapi({
  description:
    'Raw SKILL.md text (frontmatter + body). Its parsed frontmatter supplies any structured field omitted from the body; explicit fields win. Lets a minimal editor post a single textarea. The frontmatter MUST still yield a valid `name` (slug) and `description`. Frontmatter keys the server does not manage (anything other than name/description/category/version/credentials/keep-coding-instructions) are preserved verbatim, so fetching the raw file and PUTting it back is lossless.',
});

// Optional fields common to every variant (kept as a spreadable shape).
const sharedOptionalFields = {
  category: z
    .enum(ALLOWED_SKILL_CATEGORIES)
    .optional()
    .openapi({ description: 'Skill category. Defaults to `general`.' }),
  version: z.string().optional().openapi({ description: 'Optional semver-ish version string.' }),
  body: z
    .string()
    .optional()
    .openapi({ description: 'Markdown body of SKILL.md (no YAML frontmatter block).' }),
  keepCodingInstructions: z
    .boolean()
    .optional()
    .openapi({ description: 'Emit `keep-coding-instructions: true` in the frontmatter.' }),
  credentials: z
    .array(SkillCredentialSpecSchema)
    .optional()
    .openapi({ description: 'Optional declarative credentials injected at spawn time.' }),
};

// Variant A — structured fields supply the identity. `content` may still be
// included (explicit fields win over its parsed frontmatter).
const StructuredCreateVariant = z
  .object({
    name: nameField,
    description: descriptionField,
    content: contentField.optional(),
    ...sharedOptionalFields,
  })
  .openapi({
    title: 'StructuredSkillWrite',
    description: 'Structured form: `name` and `description` supplied explicitly.',
  });

// Variant B — a raw `content` SKILL.md supplies the identity via frontmatter.
// Structured fields are optional overrides.
const RawContentVariant = z
  .object({
    content: contentField,
    name: nameField.optional(),
    description: descriptionField.optional(),
    ...sharedOptionalFields,
  })
  .openapi({
    title: 'RawContentSkillWrite',
    description:
      'Raw form: a `content` SKILL.md string whose frontmatter carries name/description.',
  });

const CreateSkillBodySchema = registerComponent(
  'CreateSkillBody',
  z.union([StructuredCreateVariant, RawContentVariant]).openapi({
    description:
      'Create a project skill. Provide EITHER structured fields (`name` + `description` required) OR a raw `content` SKILL.md whose frontmatter yields a valid `name` + `description`. Either way the server validates the resolved frontmatter and returns 400 on a missing/invalid `name` or `description`.',
  }),
);

// On PUT the folder id comes from the `:skillId` path, so `name` need not be
// repeated in the structured form (when present it must match the path).
const StructuredUpdateVariant = z
  .object({
    description: descriptionField,
    name: nameField.optional(),
    content: contentField.optional(),
    ...sharedOptionalFields,
  })
  .openapi({
    title: 'StructuredSkillUpdate',
    description:
      'Structured form: `description` required; `name` optional (resolved from the path, must match when given).',
  });

const UpdateSkillBodySchema = registerComponent(
  'UpdateSkillBody',
  z.union([StructuredUpdateVariant, RawContentVariant]).openapi({
    description:
      'Update a project skill. Provide EITHER structured fields (`description` required; `name` optional, resolved from the path) OR a raw `content` SKILL.md. The resolved frontmatter is validated and returns 400 on a missing/invalid `description` (or a `name` that disagrees with the path).',
  }),
);

const expectedCredentialsField = z.array(SkillCredentialSpecSchema).optional().openapi({
  description:
    'Optimistic concurrency precondition for project skill updates. The write returns 409 unless the current credential declaration exactly matches this value.',
});

const ProjectUpdateSkillBodySchema = registerComponent(
  'ProjectUpdateSkillBody',
  z
    .union([
      StructuredUpdateVariant.extend({ expectedCredentials: expectedCredentialsField }),
      RawContentVariant.extend({ expectedCredentials: expectedCredentialsField }),
    ])
    .openapi({
      description:
        'Update a project skill, optionally requiring its current credential declaration to match `expectedCredentials` before the write is applied.',
    }),
);

const SkillWriteResultSchema = registerComponent(
  'SkillWriteResult',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      path: z.string().openapi({ description: 'Absolute path to the skill directory on disk.' }),
    })
    .openapi({ description: 'The created / updated project skill.' }),
);

const SkillErrorResponse = registerComponent(
  'SkillWriteError',
  z.object({ error: z.string() }).openapi({ description: 'Error envelope.' }),
);

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({
  description,
  content: jsonContent(SkillErrorResponse),
});

const projectIdParam = z.object({
  projectId: z.string().openapi({ description: 'Project ID (slug).' }),
});

const ProjectSkillListItemSchema = registerComponent(
  'ProjectSkillListItem',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      category: z.string().optional(),
      credentials: z.array(SkillCredentialSpecSchema).optional(),
      source: z.enum(['project', 'global', 'default']),
    })
    .openapi({
      description: 'A project-authored skill in `<dataDir>/project-skills/<projectId>`.',
    }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills',
  tags: ['Skills'],
  summary: 'List project skills library',
  description:
    'Returns project-authored skills only (`<dataDir>/project-skills/<projectId>`). Built-in and shared global skills are listed via `GET /api/global-skills`.',
  request: { params: projectIdParam },
  responses: {
    200: {
      description: 'Project-authored skills.',
      content: jsonContent(z.array(ProjectSkillListItemSchema)),
    },
    404: errorResponse('Project not found.'),
    500: errorResponse('Filesystem read error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills',
  tags: ['Skills'],
  summary: 'Create a project skill',
  description:
    'Validates the author payload, composes a canonical `SKILL.md` (YAML frontmatter + Markdown body), and writes it to `<dataDir>/project-skills/<projectId>/<slug>/SKILL.md`. Accepts EITHER structured fields (`name` + `description`) OR a raw `content` SKILL.md whose frontmatter carries them. Rejects a slug that shadows a bundled default skill (409) or an already-existing project skill (409 — use PUT). Invalid frontmatter (bad slug, missing description, disallowed category, malformed credentials) returns 400.',
  request: { params: projectIdParam, body: { content: jsonContent(CreateSkillBodySchema) } },
  responses: {
    201: { description: 'Skill created.', content: jsonContent(SkillWriteResultSchema) },
    400: errorResponse('Request body validation failed.'),
    404: errorResponse('Project not found.'),
    409: errorResponse('Slug collides with a bundled default or an existing project skill.'),
    500: errorResponse('Filesystem write error.'),
  },
});

// Global (shared) skills
// Same write contract as project skills, but the skill lands in the writable
// global tier (`<dataDir>/skills/<slug>`) and is visible to every agent in
// every project. Precedence on a same-id conflict: project > global > bundled
// default. See server/global-skills-dir.ts.

const GlobalSkillListItemSchema = registerComponent(
  'GlobalSkillListItem',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      path: z.string(),
      source: z.enum(['global', 'default']),
    })
    .openapi({ description: 'A built-in or user-authored global (shared) skill.' }),
);

const GlobalSkillDetailSchema = registerComponent(
  'GlobalSkillDetail',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      content: z.string().openapi({ description: 'Raw SKILL.md text (frontmatter + body).' }),
      path: z.string(),
      credentials: z.array(SkillCredentialSpecSchema),
      source: z.literal('global'),
    })
    .openapi({ description: 'A single global skill with its raw SKILL.md content.' }),
);

const GlobalSkillWriteResultSchema = registerComponent(
  'GlobalSkillWriteResult',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      path: z.string().openapi({ description: 'Absolute path to the skill directory on disk.' }),
      source: z
        .literal('global')
        .openapi({ description: 'Always `global` — lets clients pick the global delete path.' }),
    })
    .openapi({ description: 'The created / updated global (shared) skill.' }),
);

const skillIdParam = z.object({
  skillId: z.string().openapi({ description: 'Global skill slug (folder id).' }),
});

registerPath({
  method: 'get',
  path: '/api/global-skills',
  tags: ['Skills'],
  summary: 'List global skills catalog',
  description:
    'Returns the shared skills catalog: user-authored global skills (`<dataDir>/skills`) plus bundled built-in defaults. Project-authored skills are listed per project via `GET /api/projects/{projectId}/skills`.',
  responses: {
    200: {
      description: 'Global skills catalog (shared + built-in).',
      content: jsonContent(z.array(GlobalSkillListItemSchema)),
    },
    500: errorResponse('Filesystem read error.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/global-skills/{skillId}',
  tags: ['Skills'],
  summary: 'Get a global skill',
  description: "Returns a single global skill's raw SKILL.md content (for editing).",
  request: { params: skillIdParam },
  responses: {
    200: { description: 'Global skill.', content: jsonContent(GlobalSkillDetailSchema) },
    400: errorResponse('Invalid skill id or malformed credentials frontmatter.'),
    404: errorResponse('Global skill not found.'),
    500: errorResponse('Filesystem read error.'),
    503: errorResponse('Global skills directory unavailable (server data dir not configured).'),
  },
});

registerPath({
  method: 'post',
  path: '/api/global-skills',
  tags: ['Skills'],
  summary: 'Create a global (shared) skill',
  description:
    'Validates the author payload, composes a canonical `SKILL.md`, and writes it to `<dataDir>/skills/<slug>/SKILL.md`. Accepts EITHER structured fields (`name` + `description`) OR a raw `content` SKILL.md. Rejects a slug that shadows a bundled default skill (409) or an existing global skill (409 — use PUT). Invalid frontmatter returns 400.',
  request: { body: { content: jsonContent(CreateSkillBodySchema) } },
  responses: {
    201: { description: 'Skill created.', content: jsonContent(GlobalSkillWriteResultSchema) },
    400: errorResponse('Request body validation failed.'),
    409: errorResponse('Slug collides with a bundled default or an existing global skill.'),
    500: errorResponse('Filesystem write error.'),
    503: errorResponse('Global skills directory unavailable (server data dir not configured).'),
  },
});

registerPath({
  method: 'put',
  path: '/api/global-skills/{skillId}',
  tags: ['Skills'],
  summary: 'Update a global (shared) skill',
  description:
    "Rewrites an existing global skill's `SKILL.md`. A body `name` (or `content` frontmatter name) must equal the `:skillId` path segment — rename is not supported. Rejects bundled-default ids (409) and unknown global skills (404). Invalid frontmatter returns 400.",
  request: { params: skillIdParam, body: { content: jsonContent(UpdateSkillBodySchema) } },
  responses: {
    200: { description: 'Skill updated.', content: jsonContent(GlobalSkillWriteResultSchema) },
    400: errorResponse('Request body validation failed.'),
    404: errorResponse('Global skill not found.'),
    409: errorResponse('Slug is a bundled default skill.'),
    500: errorResponse('Filesystem write error.'),
    503: errorResponse('Global skills directory unavailable (server data dir not configured).'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/global-skills/{skillId}',
  tags: ['Skills'],
  summary: 'Delete a global (shared) skill',
  description: 'Removes a global skill directory from `<dataDir>/skills`.',
  request: { params: skillIdParam },
  responses: {
    200: { description: 'Deleted.', content: jsonContent(z.object({ ok: z.boolean() })) },
    400: errorResponse('Invalid skill id.'),
    500: errorResponse('Filesystem error.'),
    503: errorResponse('Global skills directory unavailable (server data dir not configured).'),
  },
});

const ProjectSkillDetailSchema = registerComponent(
  'ProjectSkillDetail',
  z
    .object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      content: z.string().openapi({ description: 'Raw SKILL.md text (frontmatter + body).' }),
      path: z.string(),
      credentials: z.array(SkillCredentialSpecSchema),
      source: z.literal('project'),
    })
    .openapi({ description: 'A single project-authored skill with its raw SKILL.md content.' }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skills/{skillId}',
  tags: ['Skills'],
  summary: 'Read a project skill',
  description:
    "Returns a single project-authored skill's raw `SKILL.md` (frontmatter + body) plus its credential schema. Project-owned read — does NOT require an agent and does NOT fall back to bundled defaults, so the editor can load a project skill even for an agentless project. Resolves directory (`<slug>/SKILL.md`) or flat (`<slug>.md`) form.",
  request: {
    params: projectIdParam.extend({
      skillId: z.string().openapi({ description: 'Project skill slug (folder id).' }),
    }),
  },
  responses: {
    200: {
      description: 'The project skill with its raw SKILL.md content.',
      content: jsonContent(ProjectSkillDetailSchema),
    },
    400: errorResponse('Invalid skill id or malformed credentials frontmatter.'),
    404: errorResponse('Project or project skill not found.'),
    500: errorResponse('Filesystem read error.'),
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/skills/{skillId}',
  tags: ['Skills'],
  summary: 'Update a project skill',
  description:
    "Rewrites an existing project skill's `SKILL.md` (frontmatter + body). Accepts EITHER structured fields (`description` required; `name` optional, resolved from the path) OR a raw `content` SKILL.md. A body `name` (or `content` frontmatter name) must equal the `:skillId` path segment — rename is not supported. `expectedCredentials` enables an optimistic concurrency check and returns 409 when authentication changed after the caller loaded the skill. Rejects bundled-default ids (409) and unknown project skills (404). Invalid frontmatter returns 400.",
  request: {
    params: projectIdParam.extend({
      skillId: z.string().openapi({ description: 'Project skill slug (folder id).' }),
    }),
    body: { content: jsonContent(ProjectUpdateSkillBodySchema) },
  },
  responses: {
    200: { description: 'Skill updated.', content: jsonContent(SkillWriteResultSchema) },
    400: errorResponse('Request body validation failed.'),
    404: errorResponse('Project or project skill not found.'),
    409: errorResponse(
      'Slug is a bundled default skill or the expected credential declaration no longer matches.',
    ),
    500: errorResponse('Filesystem write error.'),
  },
});

// Skill improvement review (Learned Lessons promotion)
// Agents suggest lessons via <agenthub:skill-improvement>; suggestions queue
// per skill in `.agenthub/pending-skill-improvements.jsonl` without touching
// SKILL.md. These routes are the review half: list, approve (promote into the
// `## Learned Lessons` section), or reject. Approve/reject require Admin+.

const LessonEvalVerdictSchema = z.enum(['pass', 'fail', 'ungraded']).nullable();

export const LessonEvalEvidenceSchema = registerComponent(
  'LessonEvalEvidence',
  z
    .object({
      status: z.enum(['complete', 'failed']).openapi({
        description: '`failed` when the run could not happen; `error` says why.',
      }),
      computedAt: z.string(),
      skillHash: z.string().openapi({ description: 'sha256 of SKILL.md on disk at run time.' }),
      lessonHash: z.string().openapi({ description: 'sha256 of the lesson text.' }),
      evalsHash: z.string().openapi({ description: 'Hash of the eval definitions that ran.' }),
      mergeIntoLessonId: z.string().nullable().openapi({
        description: 'Merge target the candidate was built with; null means a new lesson.',
      }),
      engine: z.string().nullable(),
      model: z.string().nullable(),
      triggeredBy: z.string().nullable(),
      error: z.string().optional().openapi({ description: 'Redacted, at most 400 characters.' }),
      withoutRunId: z.string().nullable().optional(),
      withRunId: z.string().nullable().optional(),
      total: z.number().int().optional(),
      graded: z.number().int().optional().openapi({
        description: 'Graded cases that ran on both sides; the denominator of both counts.',
      }),
      withLessonPassed: z.number().int().optional(),
      withoutLessonPassed: z.number().int().optional(),
      regressions: z.array(z.string()).optional().openapi({
        description: 'Eval ids that passed without the lesson and failed with it.',
      }),
      newlyPassing: z.array(z.string()).optional(),
      notRun: z.array(z.string()).optional().openapi({
        description:
          'Eval ids whose with-skill call errored on either side. They are not counted and are never regressions.',
      }),
      cases: z
        .array(
          z.object({
            evalId: z.string(),
            without: LessonEvalVerdictSchema,
            with: LessonEvalVerdictSchema,
            regression: z.boolean(),
          }),
        )
        .optional()
        .openapi({ description: 'Regressions first, then the rest in eval order.' }),
    })
    .openapi({
      description:
        "The skill's evals run on the skill as it is and with this lesson applied, in one request. Each is a single model reply per case, so results are noisy. Evidence for the reviewer only: nothing approves or rejects based on it.",
    }),
);

const LessonEvalStatusSchema = z
  .object({
    hasEvals: z.boolean(),
    running: z.boolean(),
    stale: z.boolean().nullable().openapi({
      description:
        'True when the skill, the lesson text or the evals changed since the evidence was computed; null with no evidence.',
    }),
    staleReasons: z.array(z.enum(['skill_changed', 'lesson_changed', 'evals_changed'])),
    lastRunEndedAt: z.string().nullable().openapi({
      description:
        'When the last run on this server ended, whether or not its evidence was stored.',
    }),
    lastRunError: z.string().nullable().openapi({
      description: 'Why the last run ended without storing its evidence (redacted).',
    }),
  })
  .openapi({ description: 'Pending records only: state of the eval evidence.' });

const SkillImprovementRecordSchema = registerComponent(
  'SkillImprovementRecord',
  z
    .object({
      id: z.string().openapi({ description: 'Improvement record id (UUID).' }),
      skillId: z.string().openapi({ description: 'Skill slug the lesson targets.' }),
      skillName: z
        .string()
        .optional()
        .openapi({ description: 'Display name of the skill (list responses only).' }),
      source: z.enum(['project', 'global']).openapi({
        description: 'Tier the skill resolved to when the lesson was captured.',
      }),
      entry: z.string().openapi({
        description:
          'The suggested lesson text (max 1200 chars, newlines collapsed). Untrusted agent output — render as plain text.',
      }),
      status: z.enum(['pending', 'approved', 'rejected']),
      createdAt: z.string().openapi({ description: 'ISO timestamp the lesson was suggested.' }),
      sessionId: z.string().nullable().optional().openapi({
        description: 'Originating session id — provenance for reviewers.',
      }),
      agentId: z.string().nullable().optional().openapi({
        description: 'Agent that suggested the lesson.',
      }),
      reviewedAt: z.string().nullable().optional(),
      rejectReason: z.string().nullable().optional(),
      lessonId: z.string().nullable().optional().openapi({
        description: 'Lesson entry the approval created or merged into (approved only).',
      }),
      mergedIntoLessonId: z.string().nullable().optional().openapi({
        description:
          'Set when approval merged this suggestion into an existing lesson (same text, or the lesson the reviewer chose) instead of appending.',
      }),
      origin: z.enum(['agent', 'reflector']).optional().openapi({
        description:
          '`agent` when the working agent suggested it, `reflector` when the reflector proposed it after a failed session. Absent on older records (agent). Only a request with a verified sign-in token can approve a reflector proposal.',
      }),
      evidence: z
        .object({
          triggerKind: z
            .enum(['fix_no_progress', 'repeated_review_finding', 'qa_finding'])
            .optional(),
          triggerRef: z.string().nullable().optional().openapi({
            description: 'Finalize run id, or the QA run id for a QA finding.',
          }),
          summary: z
            .string()
            .optional()
            .openapi({ description: 'The failure or finding (redacted).' }),
          fixRoundCount: z.number().int().nullable().optional(),
          injectedLessonIds: z.array(z.string()).optional().openapi({
            description: 'Lesson ids that were injected into the triggering session.',
          }),
          injectedMemoryIds: z.array(z.string()).optional().openapi({
            description: 'MEMORY.md entry ids that were injected into the triggering session.',
          }),
          traceExcerpt: z.string().optional().openapi({
            description:
              'Session trace text the proposal is based on, as quoted by the reflector (redacted). Untrusted; render as plain text.',
          }),
          traceExcerptFound: z.boolean().optional().openapi({
            description: 'False when the quote was not found in what the reflector was shown.',
          }),
          enforceable: z.boolean().optional().openapi({
            description:
              'The reflector thinks a lint rule, type or test could catch this; prefer adding that check over approving a lesson.',
          }),
          checkSuggestion: z.string().nullable().optional(),
          reflectorRunId: z.string().optional(),
          evals: LessonEvalEvidenceSchema.optional(),
        })
        .passthrough()
        .nullable()
        .optional()
        .openapi({
          description:
            'Reflector proposals carry the trigger fields (why it was proposed). Any record can carry `evals`, the eval evidence a reviewer asked for.',
        }),
      evalStatus: LessonEvalStatusSchema.optional(),
      similarLessons: z
        .array(
          z.object({
            lessonId: z.string(),
            text: z.string(),
            similarity: z.number().openapi({ description: 'Word-sequence similarity, 0 to 1.' }),
          }),
        )
        .optional()
        .openapi({
          description:
            'Pending records only: active lessons of the same skill at or above `skillLessonDedupThreshold` (default 0.8), most similar first. A hint for the reviewer, who may pass one as `mergeIntoLessonId` on approve; similarity alone never merges.',
        }),
    })
    .openapi({
      description:
        "One suggested skill lesson awaiting (or past) review. Approval stores it as a lesson entry (or merges it into a lesson with the same text or one the reviewer chose) rendered into the skill's `## Learned Lessons` section.",
    }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skill-improvements',
  tags: ['Skills'],
  summary: 'List skill improvement suggestions',
  description:
    'Returns agent-suggested skill lessons across the project + global skill tiers (bundled defaults are read-only and never listed). Filter with `status` (default `pending`). Sorted oldest-first.',
  request: {
    params: projectIdParam,
    query: z.object({
      status: z
        .enum(['pending', 'approved', 'rejected', 'all'])
        .optional()
        .openapi({ description: 'Filter by review status. Defaults to `pending`.' }),
    }),
  },
  responses: {
    200: {
      description: 'Improvement records matching the filter.',
      content: jsonContent(z.object({ improvements: z.array(SkillImprovementRecordSchema) })),
    },
    400: errorResponse('Invalid status filter.'),
    404: errorResponse('Project not found.'),
    500: errorResponse('Filesystem read error.'),
  },
});

const improvementParams = projectIdParam.extend({
  skillId: z.string().openapi({ description: 'Skill slug the improvement belongs to.' }),
  improvementId: z.string().openapi({ description: 'Improvement record id (UUID).' }),
});

const ReviewImprovementResultSchema = registerComponent(
  'ReviewSkillImprovementResult',
  z
    .object({ ok: z.literal(true), improvement: SkillImprovementRecordSchema })
    .openapi({ description: 'The reviewed record with its final status.' }),
);

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/improvements/{improvementId}/approve',
  tags: ['Skills'],
  summary: 'Approve a skill improvement (Admin+)',
  description:
    "Stores a pending suggestion as a lesson entry, re-renders the skill's `## Learned Lessons` section from the entries, and marks the record `approved` with its `lessonId`. It merges into an existing active lesson only when the text is identical apart from whitespace (case and every punctuation mark count: `file?` vs `file` is a different command) or when the body names `mergeIntoLessonId`, usually one of the record's `similarLessons`. A merge keeps the lesson's id and counters, makes the approved wording the live text (previous text kept in history), and sets `mergedIntoLessonId`. Similar but different text is appended: whether a reworded lesson means the same thing is the reviewer's call. Runs under the per-skill file lock. Requires Admin or Owner.",
  request: {
    params: improvementParams,
    body: {
      content: jsonContent(
        z.object({
          mergeIntoLessonId: z.string().optional().openapi({
            description:
              'Active lesson (`lesson-xxxxxxxx`) of the same skill to merge into, chosen by the reviewer.',
          }),
        }),
      ),
      required: false,
    },
  },
  responses: {
    200: {
      description: 'Approved and promoted.',
      content: jsonContent(ReviewImprovementResultSchema),
    },
    400: errorResponse('Invalid skill or improvement id.'),
    403: errorResponse(
      'Caller is below Admin, or the record is a reflector proposal and the request did not carry a verified sign-in token (`requires_person`): API keys, session spawn keys, and the no-login local mode cannot approve it.',
    ),
    404: errorResponse('Project, skill, or improvement not found.'),
    409: errorResponse(
      'Already reviewed, bundled default skill, or `mergeIntoLessonId` is not an active lesson of the skill (`merge_target_invalid`; nothing is written).',
    ),
    500: errorResponse('Filesystem write error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/improvements/{improvementId}/reject',
  tags: ['Skills'],
  summary: 'Reject a skill improvement (Admin+)',
  description:
    'Marks a pending suggestion `rejected` without touching SKILL.md. An optional `reason` is kept on the record for audit. Requires Admin or Owner.',
  request: {
    params: improvementParams,
    body: {
      content: jsonContent(
        z.object({
          reason: z
            .string()
            .optional()
            .openapi({ description: 'Optional reviewer note kept for audit.' }),
        }),
      ),
      required: false,
    },
  },
  responses: {
    200: { description: 'Rejected.', content: jsonContent(ReviewImprovementResultSchema) },
    400: errorResponse('Invalid skill or improvement id.'),
    403: errorResponse('Caller is below Admin.'),
    404: errorResponse('Project, skill, or improvement not found.'),
    409: errorResponse('Already reviewed, or bundled default skill.'),
    500: errorResponse('Filesystem write error.'),
  },
});

// Learned lessons: approved lessons stored as entries beside each skill
// (`.agenthub/skill-lessons.json`) and rendered into SKILL.md by code.

const SkillLessonSchema = registerComponent(
  'SkillLesson',
  z
    .object({
      id: z.string().openapi({
        description:
          'Stable lesson id (`lesson-xxxxxxxx`), rendered into SKILL.md as `[lesson-xxxxxxxx]`.',
      }),
      skillId: z.string(),
      skillName: z.string(),
      source: z.enum(['project', 'global']),
      text: z.string().openapi({ description: 'Lesson text. Render as plain text.' }),
      status: z.enum(['active', 'retired']).openapi({
        description: 'Retired lessons stay stored but are left out of SKILL.md.',
      }),
      origin: z.enum(['approved', 'migrated', 'manual']).openapi({
        description:
          '`approved` via review, `migrated` from a dated bullet, `manual` from a bullet added to SKILL.md by hand.',
      }),
      createdAt: z.string(),
      updatedAt: z.string(),
      sessionId: z.string().nullable(),
      agentId: z.string().nullable(),
      improvementId: z.string().nullable(),
      subsection: z.string().nullable().optional().openapi({
        description:
          'Subsection heading (`###` or deeper) the lesson sits under in SKILL.md; restores return it there.',
      }),
      helpful: z.number().int().openapi({
        description:
          'Sessions that loaded the skill while this lesson was active and whose Finalize run passed with zero fix rounds. Credited once per session.',
      }),
      harmful: z.number().int().openapi({
        description:
          'Sessions whose Finalize run ended in `fix_no_progress` or had a review finding raised again in a later round. Infra errors and cancellations never count.',
      }),
      history: z.array(
        z.object({
          at: z.string(),
          action: z.enum([
            'created',
            'imported',
            'merged',
            'edited',
            'retired',
            'restored',
            'removed-by-hand',
          ]),
          text: z.string().optional(),
          improvementId: z.string().nullable().optional(),
          sessionId: z.string().nullable().optional(),
          actor: z.string().nullable().optional(),
        }),
      ),
    })
    .openapi({ description: 'One stored skill lesson with counters and history.' }),
);

const SkillLessonListItemSchema = SkillLessonSchema.extend({
  review: z
    .object({
      flagged: z.boolean().openapi({
        description:
          'Advisory: at least `minSamples` credited runs and harmful ones a clear majority. Nothing is retired automatically.',
      }),
      samples: z.number().int().openapi({ description: 'Credited runs (helpful + harmful).' }),
      minSamples: z.number().int(),
    })
    .openapi({
      description:
        'Review flag from the outcome counters. Correlation only: a person decides whether to retire the lesson.',
    }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/skill-lessons',
  tags: ['Skills'],
  summary: 'List learned lessons',
  description:
    "Lessons across the project + global skill tiers (bundled defaults excluded), active and retired, reconciled with each SKILL.md's current `## Learned Lessons` section. Read-only: bullets not yet migrated are returned with the ids the next write assigns. `errors` lists skills whose lesson store could not be read.",
  request: { params: projectIdParam },
  responses: {
    200: {
      description: 'Lessons and per-skill read errors.',
      content: jsonContent(
        z.object({
          lessons: z.array(SkillLessonListItemSchema),
          errors: z.array(z.object({ skillId: z.string(), error: z.string() })),
        }),
      ),
    },
    404: errorResponse('Project not found.'),
    500: errorResponse('Filesystem read error.'),
  },
});

const lessonParams = projectIdParam.extend({
  skillId: z.string().openapi({ description: 'Skill slug the lesson belongs to.' }),
  lessonId: z.string().openapi({ description: 'Lesson id (`lesson-xxxxxxxx`).' }),
});

const LessonResultSchema = z.object({
  ok: z.literal(true),
  lesson: SkillLessonSchema.omit({ skillId: true, skillName: true, source: true }),
});

const lessonStatusResponses = {
  200: { description: 'Updated lesson.', content: jsonContent(LessonResultSchema) },
  400: errorResponse('Invalid skill or lesson id.'),
  403: errorResponse('Caller is below Admin.'),
  404: errorResponse('Project, skill, or lesson not found.'),
  409: errorResponse('Bundled default skill.'),
  500: errorResponse('Filesystem write error.'),
};

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/lessons/{lessonId}/retire',
  tags: ['Skills'],
  summary: 'Retire a learned lesson (Admin+)',
  description:
    'Removes the lesson from SKILL.md while keeping it in the store with its history, so it can be restored. Requires Admin or Owner.',
  request: { params: lessonParams },
  responses: lessonStatusResponses,
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/skills/{skillId}/lessons/{lessonId}/restore',
  tags: ['Skills'],
  summary: 'Restore a retired lesson (Admin+)',
  description: 'Puts a retired lesson back into SKILL.md. Requires Admin or Owner.',
  request: { params: lessonParams },
  responses: lessonStatusResponses,
});

// Per-project default-on skills
const DefaultSkillsResponse = z.object({
  skillIds: z
    .array(z.string())
    .openapi({ description: 'Skill ids auto-loaded into every session of the project.' }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/default-skills',
  tags: ['Skills'],
  summary: 'List the project default-on skills',
  description:
    'The skill ids the project owner marked "on by default for every session". Each is auto-loaded (its SKILL.md injected) into every session of the project.',
  request: { params: projectIdParam },
  responses: {
    200: { description: 'Default skill ids.', content: jsonContent(DefaultSkillsResponse) },
    404: errorResponse('Project not found.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/default-skills',
  tags: ['Skills'],
  summary: 'Mark a skill on-by-default for the project (Admin+)',
  request: {
    params: projectIdParam,
    body: {
      content: jsonContent(
        z.object({
          skillId: z.string().openapi({ description: 'Skill id to enable by default.' }),
        }),
      ),
    },
  },
  responses: {
    200: { description: 'Added.', content: jsonContent(DefaultSkillsResponse) },
    400: errorResponse('skillId is required.'),
    403: errorResponse('Caller is below Admin.'),
    404: errorResponse('Project not found.'),
    500: errorResponse('Write error.'),
  },
});

registerPath({
  method: 'delete',
  path: '/api/projects/{projectId}/default-skills/{skillId}',
  tags: ['Skills'],
  summary: 'Remove a skill from the project default-on list (Admin+)',
  request: {
    params: projectIdParam.extend({ skillId: z.string() }),
  },
  responses: {
    200: {
      description: 'Removed (or already absent).',
      content: jsonContent(DefaultSkillsResponse),
    },
    403: errorResponse('Caller is below Admin.'),
    404: errorResponse('Project not found.'),
  },
});
