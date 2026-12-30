/** Zod schemas + OpenAPI registrations for `server/routes/card-acceptance-cases.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  ACCEPTANCE_CASE_DECIDERS,
  ACCEPTANCE_CASE_LIMITS as LIMITS,
  ACCEPTANCE_CASE_STALE_REASONS,
  ACCEPTANCE_CASE_STATES,
  type AcceptanceCaseList,
} from '../../shared/utils/acceptanceCases.js';
import { QA_SCREEN_SIZES } from '../../shared/utils/qaScreenSize.js';

const TAGS = ['Acceptance cases'];

const ListComponent = registerComponent(
  'AcceptanceCaseList',
  z
    .object({
      state: z.enum(ACCEPTANCE_CASE_STATES).openapi({
        description:
          '`none`: there is no list. `drafting`: a session is writing it. `draft`: it waits for approval. `approved`. `stale`: it was approved or not needed, and then a case or the card description changed; its approval is gone. `not_needed`: someone decided there is nothing to test.',
      }),
      planId: z.string().nullable().openapi({ description: 'Null when the state is `none`.' }),
      projectId: z.string(),
      cardId: z.string().nullable().openapi({
        description: 'Null for the own list of a session without a card.',
      }),
      sessionId: z.string().nullable().openapi({
        description:
          "The session that drafted the list, or whose own list it is. Null when a person wrote a card's list.",
      }),
      revision: z.number().int().openapi({
        description:
          'Goes up with every change. Send it back as `expectedRevision` so that nobody approves or overwrites what they have not seen. 0 when the state is `none`.',
      }),
      cases: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          steps: z.string(),
          expected: z.string(),
          screenSize: z.enum(QA_SCREEN_SIZES),
          featureId: z.string().nullable().openapi({
            description: 'The feature-map entry the case is about.',
          }),
          covers: z.string().nullable().openapi({
            description: 'The acceptance criterion the case proves.',
          }),
        }),
      ),
      decision: z
        .object({
          by: z.enum(ACCEPTANCE_CASE_DECIDERS).openapi({
            description: '`user`: a person decided. `auto`: the Hub did, by itself.',
          }),
          userId: z.string().nullable().openapi({
            description: 'Null for `auto`, and on a Hub without accounts.',
          }),
          userName: z.string().nullable(),
          at: z.string(),
        })
        .nullable()
        .openapi({
          description:
            'Who approved the list, or decided that it is not needed. Still there while a new draft of such a list is written: the decision holds until that draft is ready. Null in every other state.',
        }),
      noCasesReason: z.string().nullable().openapi({
        description:
          'Why nothing needs testing. In a `draft` without cases it is a proposal, to be confirmed with `not-needed`.',
      }),
      staleReason: z.enum(ACCEPTANCE_CASE_STALE_REASONS).nullable(),
      staleAt: z.string().nullable(),
      draftError: z.string().nullable().openapi({
        description:
          'Why the last drafting failed, for a person to read. The list is then what it was before. The next draft or edit clears it.',
      }),
      updatedAt: z.string().nullable(),
    })
    .openapi({
      description:
        'The acceptance cases of a card, or of a session without a card, agreed before the change is built.',
    }) satisfies z.ZodType<AcceptanceCaseList>,
);

const expectedRevision = z.number().int().min(0).optional().openapi({
  description: 'The `revision` the caller has seen. Answered with 409 when the list has changed.',
});
const line = (max: number) => z.string().trim().min(1).max(max);

export const EditAcceptanceCasesRequestSchema = z.object({
  cases: z
    .array(
      z.object({
        id: z.string().min(1).optional().openapi({
          description: 'The case to keep and change. Leave it out for a new case.',
        }),
        title: line(LIMITS.title),
        steps: line(LIMITS.steps),
        expected: line(LIMITS.expected),
        screenSize: z.enum(QA_SCREEN_SIZES).optional().openapi({
          description: 'Left out: unchanged, or `desktop` for a new case.',
        }),
        featureId: line(LIMITS.featureId).nullable().optional(),
        covers: line(LIMITS.covers).nullable().optional(),
      }),
    )
    .min(1)
    .max(LIMITS.cases)
    .openapi({ description: 'The whole list, in order. Cases left out are deleted.' }),
  expectedRevision,
});
export const DraftAcceptanceCasesRequestSchema = z.object({
  replaceApproved: z.boolean().optional().openapi({
    description: 'Needed when the list is `approved` or `not_needed`: a new draft may replace it.',
  }),
  expectedRevision,
});
export const ApproveAcceptanceCasesRequestSchema = z.object({ expectedRevision });
export const AcceptanceCasesNotNeededRequestSchema = z.object({
  reason: z.string().max(LIMITS.reason).optional(),
  expectedRevision,
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});

const CONFLICT =
  '`code`: `revision_conflict` (the list changed since `expectedRevision`), `illegal_state`, or `no_cases`.';
const PERSON_ONLY = err('An agent asked. Only a person can decide this.');

for (const { path, params, whose, missing } of [
  {
    path: '/api/projects/{projectId}/board/cards/{cardId}/acceptance-cases',
    params: z.object({ projectId: z.string(), cardId: z.string() }),
    whose: "a card's acceptance cases",
    missing: 'Project or card not found',
  },
  {
    path: '/api/sessions/{sessionId}/acceptance-cases',
    params: z.object({ sessionId: z.string() }),
    whose: "a session's acceptance cases",
    missing: 'Session not found, or it belongs to someone else',
  },
]) {
  const ok = { description: 'The list as it is now.', content: json(ListComponent) };
  const note = path.startsWith('/api/sessions')
    ? " A session linked to a card uses the card's list, so this reads and changes that one. When a session is linked to a card without a list, its own list becomes the card's."
    : '';
  registerPath({
    method: 'get',
    path,
    summary: `Read ${whose}`,
    description: `Answers with state \`none\` when there is no list.${note}`,
    tags: TAGS,
    request: { params },
    responses: { 200: ok, 404: err(missing) },
  });
  registerPath({
    method: 'put',
    path,
    summary: `Replace ${whose}`,
    description: `Creates the list as a \`draft\` when there is none. Changing an approved list makes it \`stale\` and clears the approval; sending it back unchanged does not. A \`not_needed\` list becomes a \`draft\` again.${note}`,
    tags: TAGS,
    request: { params, body: { content: json(EditAcceptanceCasesRequestSchema) } },
    responses: {
      200: ok,
      400: err('Invalid body, or `code` `unknown_case`: an `id` that is not in this list.'),
      404: err(missing),
      409: err(CONFLICT),
    },
  });
  registerPath({
    method: 'post',
    path: `${path}/draft`,
    summary: `Have the QA agent draft ${whose}`,
    description: `Starts a hidden QA session that writes the cases from the card, or from the first request of a session without one, and answers with the list in state \`drafting\`. When it is done the state is \`draft\`, with cases or with a \`noCasesReason\`; clients get \`kanban_update\` or \`session-updated\`. When it fails, the list goes back to what it was and \`draftError\` says why. An approved list keeps its cases and its approval until the new draft is ready.${note}`,
    tags: TAGS,
    request: { params, body: { content: json(DraftAcceptanceCasesRequestSchema) } },
    responses: {
      202: { ...ok, description: 'Drafting has started.' },
      400: err('Invalid body'),
      404: err(missing),
      409: err(
        '`code`: `already_drafting`, `approved_needs_confirmation` (the list is approved or not needed, and `replaceApproved` is not true), or `revision_conflict`.',
      ),
    },
  });
  registerPath({
    method: 'post',
    path: `${path}/approve`,
    summary: `Approve ${whose}`,
    description: `Approves a \`draft\` or \`stale\` list as the calling user. Approving an approved list changes nothing.${note}`,
    tags: TAGS,
    request: { params, body: { content: json(ApproveAcceptanceCasesRequestSchema) } },
    responses: {
      200: ok,
      400: err('Invalid body'),
      403: PERSON_ONLY,
      404: err(missing),
      409: err(CONFLICT),
    },
  });
  registerPath({
    method: 'post',
    path: `${path}/not-needed`,
    summary: `Decide that ${whose} are not needed`,
    description: `Allowed in every state, also when there is no list yet. Clears an approval.${note}`,
    tags: TAGS,
    request: { params, body: { content: json(AcceptanceCasesNotNeededRequestSchema) } },
    responses: {
      200: ok,
      400: err('Invalid body'),
      403: PERSON_ONLY,
      404: err(missing),
      409: err(CONFLICT),
    },
  });
}
