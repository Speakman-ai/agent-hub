/**
 * Zod schemas + OpenAPI registrations for the pending memory-change review
 * routes. `server/openapi/generate.ts` imports every `routes/*.ts` module, so
 * these side-effect registrations land in `docs/api/openapi.yaml`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorSchema = registerComponent(
  'MemoryProposalError',
  z
    .object({
      error: z.string(),
      code: z.string().optional(),
      currentText: z.string().optional().openapi({
        description:
          'With code `stale`: the target entry text as it is now. Approve again with it as `confirmedTargetText` to apply against it.',
      }),
    })
    .openapi({ description: 'Error envelope.' }),
);

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorSchema),
});

const DeltaSchema = z
  .discriminatedUnion('op', [
    z.object({ op: z.literal('add'), text: z.string(), section: z.string().optional() }),
    z.object({ op: z.literal('update'), id: z.string(), text: z.string() }),
    z.object({ op: z.literal('retire'), id: z.string(), reason: z.string() }),
  ])
  .openapi({ description: 'The proposed change: add an entry, update one, or retire one.' });

const MemoryProposalSchema = registerComponent(
  'MemoryProposal',
  z
    .object({
      id: z.string(),
      delta: DeltaSchema,
      status: z.enum(['pending', 'approved', 'rejected']),
      origin: z.enum(['reflector']),
      createdAt: z.string(),
      sessionId: z.string().nullable(),
      baseText: z.string().nullable().openapi({
        description: 'Target entry text when the change was proposed (update and retire).',
      }),
      shownIds: z.array(z.string()).openapi({
        description: 'Memory entry ids the session was shown; the only valid targets.',
      }),
      evidence: z
        .object({
          triggerKind: z.enum(['fix_no_progress', 'repeated_review_finding', 'qa_finding']),
          triggerRef: z.string().nullable(),
          summary: z.string(),
          fixRoundCount: z.number().int().nullable(),
          injectedLessonIds: z.array(z.string()),
          injectedMemoryIds: z.array(z.string()),
          traceExcerpt: z.string().openapi({ description: 'Untrusted; render as plain text.' }),
          traceExcerptFound: z.boolean(),
          enforceable: z.boolean(),
          checkSuggestion: z.string().nullable(),
          reflectorRunId: z.string(),
        })
        .nullable(),
      reviewedAt: z.string().nullable().optional(),
      rejectReason: z.string().nullable().optional(),
      entryId: z.string().nullable().optional().openapi({
        description: 'Entry the approval added, updated, retired or confirmed.',
      }),
      approvedAgainstText: z.string().nullable().optional(),
      target: z
        .object({ id: z.string(), text: z.string(), status: z.enum(['active', 'retired']) })
        .nullable()
        .optional()
        .openapi({ description: 'List only: the target entry as it is now.' }),
      stale: z.boolean().optional().openapi({
        description:
          'List only: the target was edited, retired or removed since the proposal. Approval then needs `confirmedTargetText`.',
      }),
    })
    .openapi({
      description:
        "A MEMORY.md change proposed by the reflector, held for a person's review. Never applied until approved.",
    }),
);

const projectIdParam = z.object({
  projectId: z.string().openapi({ description: 'Project ID (slug).' }),
});
const proposalParams = projectIdParam.extend({
  proposalId: z.string().openapi({ description: 'Proposal id (UUID).' }),
});
const ReviewResultSchema = z.object({ ok: z.literal(true), proposal: MemoryProposalSchema });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/memory-proposals',
  tags: ['Memory'],
  summary: 'List proposed memory changes',
  description:
    "Proposed MEMORY.md changes for the project's workspace, oldest first, each with its target entry's current text. Filter with `status` (default `pending`).",
  request: {
    params: projectIdParam,
    query: z.object({
      status: z.enum(['pending', 'approved', 'rejected', 'all']).optional(),
    }),
  },
  responses: {
    200: {
      description: 'Proposals matching the filter.',
      content: jsonContent(z.object({ proposals: z.array(MemoryProposalSchema) })),
    },
    400: errorResponse('Invalid status filter.'),
    404: errorResponse('Project not found.'),
    500: errorResponse('Unreadable store.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/memory-proposals/{proposalId}/approve',
  tags: ['Memory'],
  summary: 'Approve a proposed memory change (Admin+, signed-in person)',
  description:
    'Applies the change to MEMORY.md through the memory delta applier and its guards, then marks it `approved`. An update or retire must target an active entry the session was shown. When the target changed since the proposal, nothing is applied and 409 `stale` returns its current text; approve again with `confirmedTargetText` equal to that text to apply against it. If the applier refuses, 409 `refused` gives the reason and the proposal stays pending.',
  request: {
    params: proposalParams,
    body: {
      content: jsonContent(
        z.object({
          confirmedTargetText: z.string().optional().openapi({
            description: "The target entry's current text, as shown to the reviewer.",
          }),
        }),
      ),
      required: false,
    },
  },
  responses: {
    200: { description: 'Applied.', content: jsonContent(ReviewResultSchema) },
    400: errorResponse('Invalid body.'),
    403: errorResponse(
      'Caller is below Admin, or the request did not carry a verified sign-in (`requires_person`).',
    ),
    404: errorResponse('Project, workspace or proposal not found.'),
    409: errorResponse(
      'Already reviewed, target gone or not shown to the session, target changed (`stale`), or refused by the applier.',
    ),
    500: errorResponse('Filesystem error.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/memory-proposals/{proposalId}/reject',
  tags: ['Memory'],
  summary: 'Reject a proposed memory change (Admin+)',
  description:
    'Marks the proposal `rejected` without touching MEMORY.md. `reason` is kept for audit.',
  request: {
    params: proposalParams,
    body: {
      content: jsonContent(z.object({ reason: z.string().optional() })),
      required: false,
    },
  },
  responses: {
    200: { description: 'Rejected.', content: jsonContent(ReviewResultSchema) },
    403: errorResponse('Caller is below Admin.'),
    404: errorResponse('Project, workspace or proposal not found.'),
    409: errorResponse('Already reviewed.'),
    500: errorResponse('Filesystem error.'),
  },
});
