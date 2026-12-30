/** Zod schemas + OpenAPI registrations for `server/routes/signal-cards.ts`. */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  SIGNAL_HELD_REASONS,
  SIGNAL_SOURCES,
  type SignalList,
  type SignalOwnerList,
} from '../../shared/utils/signals.js';

const TAGS = ['Production signals'];

const SignalSchema = z.object({
  id: z.string(),
  source: z.enum(SIGNAL_SOURCES),
  sourceId: z.string().openapi({ description: 'Id of the problem in its source.' }),
  title: z.string(),
  count: z.number().int().openapi({ description: 'Occurrences so far.' }),
  firstSeen: z.string(),
  lastSeen: z.string(),
  resolvedAt: z.string().nullable().openapi({
    description: 'When the source said the problem is over. A recurrence clears it.',
  }),
  cardId: z.string().nullable().openapi({
    description: 'Null when no card was filed yet, or it was deleted.',
  }),
  cardTitle: z.string().nullable(),
  cardShortId: z.number().int().nullable(),
  cardColumn: z.string().nullable().openapi({ description: 'Name of the column the card is in.' }),
  cardState: z.enum(['open', 'done', 'cancelled']).nullable().openapi({
    description: '`open` is every column that is not done or cancelled. Null without a card.',
  }),
  previousCardId: z.string().nullable().openapi({
    description: 'The card of the same signal before this one, when it came back.',
  }),
  sessionId: z.string().nullable().openapi({
    description: 'The session that works on the card, also one a person started.',
  }),
  heldReason: z.enum(SIGNAL_HELD_REASONS).nullable().openapi({
    description:
      'What held the signal back. No card: `daily_limit`, or `card_cancelled` within a day after a person cancelled or deleted the card. Card without a session: `missing_owner`, `session_limit`, `project_paused`, `automatic_work` (another limit of a self-running project) or `start_failed`.',
  }),
  heldDetail: z.string().nullable().openapi({
    description: 'More about `heldReason`, such as why the start failed.',
  }),
});

const SignalListComponent = registerComponent(
  'SignalList',
  z.object({
    signals: z.array(SignalSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().openapi({ description: 'Signals that match, on all pages.' }),
  }) satisfies z.ZodType<SignalList>,
);

const SignalOwnerListComponent = registerComponent(
  'SignalOwnerList',
  z.object({
    owners: z.array(z.object({ userId: z.string(), name: z.string() })).openapi({
      description:
        'Users who can open the project. On a Hub without accounts, one entry with the id `local`.',
    }),
    current: z
      .object({ userId: z.string(), name: z.string().nullable(), available: z.boolean() })
      .nullable()
      .openapi({
        description:
          'The stored `signals.sessionOwnerUserId`. While `available` is false, cards are filed and no session starts.',
      }),
    canChange: z.boolean().openapi({
      description: 'Whether the caller may choose the owner: an Admin or Owner, as a person.',
    }),
  }) satisfies z.ZodType<SignalOwnerList>,
);

export const SignalListQuerySchema = z.object({
  source: z.enum(SIGNAL_SOURCES).optional(),
  held: z.enum(['true', 'false']).optional().openapi({
    description: 'Only signals that are held back, or only those that are not.',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(500).optional().openapi({ description: '`nextCursor` of the last page.' }),
});

const Params = z.object({ projectId: z.string() });
const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ error: z.string() }) } },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/signals',
  tags: TAGS,
  summary: 'List the production signals of a project, last seen first',
  description:
    'One row per problem the Hub filed a card for or held back, with its current card and session. The WebSocket event `signals_updated` with the `projectId` says that the list changed.',
  request: { params: Params, query: SignalListQuerySchema },
  responses: {
    200: {
      description: 'A page of signals.',
      content: { 'application/json': { schema: SignalListComponent } },
    },
    400: error('Invalid filter, limit or cursor.'),
    404: error('Unknown project.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/signals/owners',
  tags: TAGS,
  summary: 'List who may own the sessions started from signals',
  request: { params: Params },
  responses: {
    200: {
      description: 'The choices and the stored owner.',
      content: { 'application/json': { schema: SignalOwnerListComponent } },
    },
    404: error('Unknown project.'),
  },
});
