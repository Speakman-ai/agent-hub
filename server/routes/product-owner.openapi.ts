/** Schemas of `product-owner.ts`. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  PRODUCT_HOLDS,
  PRODUCT_OWNER_LIMITS,
  PRODUCT_OWNER_SETTING_KEYS,
  PRODUCT_RUN_STATES,
  type ProductOwnerSettingKey,
} from '../../shared/utils/productOwner.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const ErrorBody = z.object({ error: z.string(), code: z.string().optional() });

const text = (max: number, description: string) =>
  z.string().trim().min(1).max(max).openapi({ description });

const LeftOut = z
  .array(
    z
      .object({
        id: z.string().min(1).max(200),
        reason: text(1000, 'Why it can wait.'),
      })
      .strict(),
  )
  .max(100)
  .default([])
  .openapi({
    description:
      'Production cards nobody works on, by card id, and failing setup rows, by row id, that the plan leaves out.',
  });

export const CaseSchema = z
  .object({
    goal: text(1000, 'The goal the epic serves.'),
    measureId: z.string().max(100).nullable().openapi({
      description: 'Id of the measure in the goals. Null only when the goals have none.',
    }),
    direction: z.enum(['up', 'down']).nullable().default(null).openapi({
      description: 'Where the measure should go.',
    }),
    why: text(4000, 'Why this epic, and why now.'),
    alternatives: text(4000, 'What else was considered, and why not that.'),
    notDoing: text(4000, 'What it chose not to do.'),
    boundary: text(2000, 'How the plan keeps to what the product must not become.'),
    leftOut: LeftOut,
  })
  .strict();

export const NothingSchema = z
  .object({
    nothing: text(4000, 'Why nothing is worth building now.'),
    leftOut: LeftOut,
  })
  .strict();

const HandInSchema = z.union([NothingSchema, CaseSchema]);

const Review = z.object({
  epicId: z.string(),
  epicName: z.string(),
  measureName: z.string().nullable(),
  unit: z.string(),
  direction: z.enum(['up', 'down']).nullable(),
  before: z.number().nullable().openapi({ description: 'When the epic started.' }),
  after: z.number().nullable().openapi({
    description: 'When the measure had had its time (`measureDays`) after the epic shipped.',
  }),
  result: z.enum(['moved', 'not_moved', 'unknown']).openapi({
    description: 'Worked out by Agent Hub, not by the agent. `unknown`: `reason` says why.',
  }),
  reason: z.string().nullable(),
  shippedAt: z.string(),
  judgedAt: z.string(),
});

const Settings = z.object(
  Object.fromEntries(
    PRODUCT_OWNER_SETTING_KEYS.map((key) => {
      const { label, hint, min, max } = PRODUCT_OWNER_LIMITS[key];
      return [
        key,
        z
          .number()
          .int()
          .openapi({ description: `${label}. ${hint} From ${min} to ${max}.` }),
      ];
    }),
  ) as Record<ProductOwnerSettingKey, z.ZodNumber>,
);

const ProductOwner = registerComponent(
  'ProductOwner',
  z
    .object({
      projectId: z.string(),
      settings: Settings.openapi({
        description: 'Changed as `autonomy.productOwner` of the project, by an Admin in person.',
      }),
      canChange: z.boolean(),
      hold: z
        .object({
          code: z.enum(Object.keys(PRODUCT_HOLDS) as [string, ...string[]]),
          text: z.string(),
        })
        .nullable()
        .openapi({
          description:
            'Why it plans or starts nothing now. Null while a session plans or a person is asked.',
        }),
      nextLookAt: z.string().nullable().openapi({
        description: 'When it looks again by itself, unless something holds it.',
      }),
      runs: z
        .array(
          z.object({
            id: z.string(),
            trigger: z.enum(['epic_completed', 'schedule']),
            state: z.enum(PRODUCT_RUN_STATES).openapi({
              description:
                '`waiting`: the epic waits for a person to approve its start. `nothing_to_do`: it decided that nothing is worth building, `reason` says why.',
            }),
            sessionId: z.string().nullable(),
            epicId: z.string().nullable(),
            epicName: z.string().nullable(),
            case: CaseSchema.extend({
              measureName: z.string().nullable(),
              reviews: z.array(Review),
            })
              .nullable()
              .openapi({ description: 'The written case of the epic.' }),
            reason: z.string().nullable(),
            leftOut: LeftOut.openapi({
              description:
                'For `nothing_to_do`: the production cards and failing setup rows it left as they are, each with its reason. For an epic they are in its case.',
            }),
            approvalId: z.string().nullable(),
            result: Review.nullable().openapi({ description: 'What became of its own epic.' }),
            createdAt: z.string(),
            epicStartedAt: z.string().nullable(),
            epicShippedAt: z.string().nullable(),
            endedAt: z.string().nullable(),
          }),
        )
        .openapi({ description: 'The latest 20, newest first.' }),
    })
    .strict(),
);

const params = z.object({ projectId: z.string() });
const notFound = {
  description:
    'No such project, or one created without the self-running option (`autonomy_only_at_creation`).',
  content: json(ErrorBody),
};

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/product-owner',
  tags: ['Projects'],
  summary: 'What the product owner of a self-running project planned, and why',
  description:
    'The product owner decides what is built next when an epic an agent started is complete, or on its schedule.',
  request: { params },
  responses: {
    200: { description: 'Its settings and runs.', content: json(ProductOwner) },
    404: notFound,
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/product-owner/plan',
  tags: ['Projects'],
  summary: 'Hand in the written case of the epic that is being planned',
  description:
    'Only for the session that plans now. The case says which goal and measure the epic serves; `nothing` says why no epic is worth building. The epic itself is what the session wrote on the board, and it is checked again when the turn ends.',
  request: { params, body: { content: json(HandInSchema) } },
  responses: {
    200: {
      description: 'Accepted as it stands.',
      content: json(z.object({ accepted: z.literal(true) })),
    },
    400: { description: 'The body is not valid.', content: json(ErrorBody) },
    403: {
      description: 'The caller is not the planning session (`not_planning`).',
      content: json(ErrorBody),
    },
    404: notFound,
    422: {
      description: 'What is wrong with the plan (`plan_refused`).',
      content: json(ErrorBody.extend({ problems: z.array(z.string()) })),
    },
  },
});
