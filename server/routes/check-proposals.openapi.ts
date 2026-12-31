/** Zod schemas + OpenAPI registrations for `server/routes/check-proposals.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  CHECK_PROPOSAL_STATUSES,
  CHECK_PROPOSAL_TRIGGERS,
  PROPOSED_CHECK_KINDS,
  type CheckProposal,
  type CheckProposalStats,
} from '../../shared/utils/checkProposals.js';

const TAGS = ['Check proposals'];

const ProposalComponent = registerComponent(
  'CheckProposal',
  z
    .object({
      id: z.string(),
      projectId: z.string(),
      trigger: z.enum(CHECK_PROPOSAL_TRIGGERS).openapi({
        description:
          '`qa_failure`: Finalize QA failed for the same feature or case in two runs. `review_category`: a category of review finding in the same part of the code on three cards. `chat_correction`: a person told an agent the same rule twice, or asked for a rule. `escaped_defect`: a production defect was traced to a merged card. `tool_error`: agents reported the same tool error in three sessions.',
      }),
      status: z.enum(CHECK_PROPOSAL_STATUSES).openapi({
        description:
          '`proposed` waits for a person. `started`: approved, its card is ordinary work. `shipped`: that work merged. `dismissed`: turned down, or its card was cancelled after the approval.',
      }),
      checkKind: z.enum(PROPOSED_CHECK_KINDS),
      draft: z
        .object({
          title: z.string(),
          mistake: z.string().openapi({ description: 'What keeps going wrong.' }),
          check: z.string().openapi({ description: 'The check that would catch it.' }),
        })
        .nullable()
        .openapi({
          description:
            'What the model wrote. Null until the approval for a caller who may not read every session it comes from.',
        }),
      evidence: z
        .array(
          z.object({
            ref: z.string(),
            at: z.number().int().openapi({ description: 'Unix millis.' }),
            text: z.string().nullable().openapi({
              description:
                'Redacted and cut. Of a chat message only the sentence with the rule. Null when it comes from a session the caller may not read.',
            }),
            cardId: z.string().nullable(),
            cardTitle: z.string().nullable(),
            cardShortId: z.number().int().nullable(),
            runId: z.string().nullable().openapi({ description: 'The Finalize run.' }),
            sessionId: z
              .string()
              .nullable()
              .openapi({ description: 'Null when there is none or the caller may not read it.' }),
            agentId: z.string().nullable().openapi({ description: 'The agent of the session.' }),
          }),
        )
        .openapi({ description: 'The occurrences, oldest first, at most 50.' }),
      card: z
        .object({ id: z.string(), title: z.string(), shortId: z.number().int().nullable() })
        .nullable()
        .openapi({ description: 'The card to build it, on hold until the approval.' }),
      decidedByName: z.string().nullable(),
      createdAt: z.string(),
      approvedAt: z.string().nullable(),
      dismissedAt: z.string().nullable(),
      shippedAt: z.string().nullable(),
    })
    .openapi({
      description: 'A check the Hub proposes because the same mistake keeps coming back.',
    }) satisfies z.ZodType<CheckProposal>,
);

const COUNTS = {
  made: z.number().int(),
  approved: z.number().int(),
  dismissed: z.number().int(),
  shipped: z.number().int(),
};
const StatsSchema = z.object({
  ...COUNTS,
  byTrigger: z.object({
    qa_failure: z.object(COUNTS),
    review_category: z.object(COUNTS),
    chat_correction: z.object(COUNTS),
    escaped_defect: z.object(COUNTS),
    tool_error: z.object(COUNTS),
  }),
}) satisfies z.ZodType<CheckProposalStats>;

export const CheckProposalQuerySchema = z.object({
  status: z.enum([...CHECK_PROPOSAL_STATUSES, 'all']).default('proposed'),
});

const time = z.iso
  .datetime({ offset: true })
  .transform((value) => Date.parse(value))
  .optional();
export const CheckProposalStatsQuerySchema = z.object({
  since: time.openapi({ type: 'string', format: 'date-time', description: 'Included.' }),
  until: time.openapi({ type: 'string', format: 'date-time', description: 'Included.' }),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const params = z.object({ projectId: z.string() });

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/check-proposals',
  tags: TAGS,
  summary: 'List proposed checks',
  description: 'Newest first. Those that wait for a person, unless `status` says otherwise.',
  request: { params, query: CheckProposalQuerySchema },
  responses: {
    200: {
      description: 'The proposals.',
      content: json(z.object({ proposals: z.array(ProposalComponent) })),
    },
    400: err('Unknown status.'),
    404: err('Project not found.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/stats/check-proposals',
  tags: TAGS,
  summary: 'Count proposed checks',
  description:
    'How many were made, approved, dismissed and shipped, overall and per trigger. Each counts at the time that happened, so a check proposed before `since` and shipped after it counts as shipped only.',
  request: { params, query: CheckProposalStatsQuerySchema },
  responses: {
    200: { description: 'The counts.', content: json(StatsSchema) },
    400: err('`since` or `until` is no ISO time with an offset.'),
    404: err('Project not found.'),
  },
});

const decision = () => ({
  request: { params: params.extend({ proposalId: z.string() }) },
  responses: {
    200: { description: 'The proposal as it is now.', content: json(ProposalComponent) },
    403: err(
      '`code` `person_only`: an agent asked. Or the role is below Admin, or the caller may not read what an approval would publish.',
    ),
    404: err('Project or proposal not found.'),
    409: err('Someone already decided.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/check-proposals/{proposalId}/approve',
  tags: TAGS,
  summary: 'Approve a proposed check',
  description:
    'Its text goes on the card, for the whole project to read, and the card comes off hold as ordinary work. A card that was deleted or closed meanwhile is filed again. Admin or Owner.',
  ...decision(),
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/check-proposals/{proposalId}/dismiss',
  tags: TAGS,
  summary: 'Dismiss a proposed check',
  description:
    'Its card is cancelled, and the same cause is not proposed again for 90 days. Admin or Owner.',
  ...decision(),
});
