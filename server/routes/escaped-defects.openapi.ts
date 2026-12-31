/** Zod schemas + OpenAPI registrations for `server/routes/escaped-defects.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  ESCAPED_DEFECT_CONFIDENCES,
  ESCAPED_DEFECT_KINDS,
  ESCAPED_DEFECT_MATCHES,
  ESCAPED_DEFECT_STATES,
  type CardEscapedDefects,
  type EscapedDefectLink,
  type EscapedDefectPage,
} from '../../shared/utils/escapedDefects.js';

const TAGS = ['Escaped defects'];

export const EscapedDefectLinkSchema = registerComponent(
  'EscapedDefectLink',
  z
    .object({
      id: z.string(),
      projectId: z.string(),
      defect: z.object({
        kind: z.enum(ESCAPED_DEFECT_KINDS).openapi({
          description:
            '`signal_card`: a card the Hub filed from a production signal. `rollback`: a rollback a person or a failed health check started. `revert`: a reverted pull request.',
        }),
        id: z.string().openapi({
          description: 'The signal, the rollback deployment, or the revert commit.',
        }),
        title: z.string(),
        firstSeenAt: z.string(),
        cardId: z.string().nullable().openapi({
          description:
            'The card that stands for the defect. A rollback has one when a failed health check started it.',
        }),
        cardTitle: z.string().nullable(),
        cardShortId: z.number().int().nullable(),
      }),
      cause: z.object({
        cardId: z.string(),
        cardTitle: z.string().nullable().openapi({ description: 'Null for a deleted card.' }),
        cardShortId: z.number().int().nullable(),
        prUrl: z.string().nullable(),
        finalizeRunId: z.string().nullable(),
        sessionId: z.string().nullable().openapi({ description: 'The session that built it.' }),
        agentId: z.string().nullable().openapi({ description: 'The agent that built it.' }),
        mergedAt: z.string().nullable().openapi({
          description: 'Null when a person named a card whose merge the Hub did not see.',
        }),
      }),
      matchedBy: z.enum(ESCAPED_DEFECT_MATCHES),
      confidence: z.enum(ESCAPED_DEFECT_CONFIDENCES).openapi({
        description:
          '`certain`: the defect names the change. `high`: few cards of the release at fault fit. `medium` and `low`: more cards fit, or the release is not known.',
      }),
      state: z.enum(ESCAPED_DEFECT_STATES).openapi({
        description:
          '`confirmed` and `removed` were decided by a person. A removed link is kept so that it is not made again.',
      }),
      decidedByName: z.string().nullable(),
      decidedAt: z.string().nullable(),
      createdAt: z.string(),
    })
    .openapi({
      description: 'A production defect and the merged card that probably caused it.',
    }) satisfies z.ZodType<EscapedDefectLink>,
);

const PageComponent = registerComponent(
  'EscapedDefectPage',
  z.object({
    links: z.array(EscapedDefectLinkSchema),
    nextCursor: z.string().nullable(),
  }) satisfies z.ZodType<EscapedDefectPage>,
);

const CardComponent = registerComponent(
  'CardEscapedDefects',
  z.object({
    suspectedCauses: z.array(EscapedDefectLinkSchema).openapi({
      description: 'The card stands for a defect; the merged cards that may have caused it.',
    }),
    escapedDefects: z.array(EscapedDefectLinkSchema).openapi({
      description: 'The defects traced to this merged card.',
    }),
    proposedCase: z
      .object({
        linkId: z.string(),
        title: z.string(),
        steps: z.string(),
        expected: z.string(),
      })
      .nullable()
      .openapi({
        description:
          "An acceptance case proposed for the defect of this card. It waits here because the card's list was already decided when it was proposed.",
      }),
  }) satisfies z.ZodType<CardEscapedDefects>,
);

const time = z.iso
  .datetime({ offset: true })
  .transform((value) => Date.parse(value))
  .optional();

export const EscapedDefectQuerySchema = z.object({
  since: time.openapi({
    type: 'string',
    format: 'date-time',
    description: 'Defects first seen at or after this time.',
  }),
  until: time.openapi({
    type: 'string',
    format: 'date-time',
    description: 'Defects first seen at or before this time.',
  }),
  minConfidence: z.enum(ESCAPED_DEFECT_CONFIDENCES).optional().openapi({
    description: 'At least this sure. A link a person confirmed always counts.',
  }),
  agentId: z.string().min(1).optional().openapi({
    description: 'Only causes this agent built.',
  }),
  includeRemoved: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const ChangeEscapedDefectCauseSchema = z.object({
  causeCardId: z.string().min(1).openapi({ description: 'A card of the same project.' }),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string().optional() })),
});
const PERSON_ONLY = err('`code` `person_only`: an agent asked. Only a person can decide this.');

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/escaped-defects',
  summary: "List a project's escaped defects",
  description:
    'The links between production defects and the merged cards that probably caused them, the defect seen last first. Links a person removed are left out unless `includeRemoved` is `true`.',
  tags: TAGS,
  request: { params: z.object({ projectId: z.string() }), query: EscapedDefectQuerySchema },
  responses: {
    200: { description: 'One page of links.', content: json(PageComponent) },
    400: err('Invalid query'),
    404: err('Project not found'),
  },
});

const CARD_PATH = '/api/projects/{projectId}/board/cards/{cardId}/escaped-defects';
const cardParams = z.object({ projectId: z.string(), cardId: z.string() });
const linkParams = cardParams.extend({ linkId: z.string() });

registerPath({
  method: 'get',
  path: CARD_PATH,
  summary: "Read a card's escaped defects",
  description: 'Both sides: what may have caused it, and what it may have caused.',
  tags: TAGS,
  request: { params: cardParams },
  responses: {
    200: { description: 'The links, removed ones included.', content: json(CardComponent) },
    404: err('Project or card not found'),
  },
});

const linkOk = (description: string) => ({ description, content: json(EscapedDefectLinkSchema) });
registerPath({
  method: 'post',
  path: `${CARD_PATH}/{linkId}/confirm`,
  summary: 'Confirm the cause of an escaped defect',
  description: 'Also brings back a removed link.',
  tags: TAGS,
  request: { params: linkParams },
  responses: {
    200: linkOk('The confirmed link.'),
    403: PERSON_ONLY,
    404: err('Project, card or link not found'),
  },
});
registerPath({
  method: 'put',
  path: `${CARD_PATH}/{linkId}/cause`,
  summary: 'Name another card as the cause of an escaped defect',
  description: 'The old link is kept as removed. The answer is the link to the named card.',
  tags: TAGS,
  request: { params: linkParams, body: { content: json(ChangeEscapedDefectCauseSchema) } },
  responses: {
    200: linkOk('The link to the named card, confirmed.'),
    400: err('Invalid body, or not a card that can be the cause'),
    403: PERSON_ONLY,
    404: err('Project, card or link not found'),
  },
});
registerPath({
  method: 'delete',
  path: `${CARD_PATH}/{linkId}`,
  summary: 'Remove a link to an escaped defect',
  description: 'The card did not cause the defect. The link is not made again.',
  tags: TAGS,
  request: { params: linkParams },
  responses: {
    200: linkOk('The link, now removed.'),
    403: PERSON_ONLY,
    404: err('Project, card or link not found'),
  },
});
const cardNow = {
  description: 'The links of the card as they are now.',
  content: json(CardComponent),
};
registerPath({
  method: 'post',
  path: `${CARD_PATH}/{linkId}/proposed-case`,
  summary: 'Add the proposed case of an escaped defect to the acceptance cases',
  description:
    'For a `proposedCase` that waits on the card. As with any edit, an approved list becomes `stale` and has to be approved again, and a `not_needed` one becomes a `draft`.',
  tags: TAGS,
  request: { params: linkParams },
  responses: {
    200: cardNow,
    403: PERSON_ONLY,
    404: err('Project, card or link not found, or no proposed case waits on the card'),
    409: err('The cases are being drafted, or the list is full'),
  },
});
registerPath({
  method: 'delete',
  path: `${CARD_PATH}/{linkId}/proposed-case`,
  summary: 'Turn down the proposed case of an escaped defect',
  tags: TAGS,
  request: { params: linkParams },
  responses: {
    200: cardNow,
    403: PERSON_ONLY,
    404: err('Project, card or link not found, or no proposed case waits on the card'),
  },
});
