/** Schemas of `project-goals.ts`. */
import { z, registerPath } from '../openapi/registry.js';
import {
  GOAL_MEASURE_NAME_MAX,
  GOAL_MEASURE_UNIT_MAX,
  GOAL_TEXT_MAX,
  MAX_GOAL_MEASURES,
  PROJECT_GOALS_FILE,
} from '../../shared/utils/projectGoals.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const ErrorBody = z.object({ error: z.string(), code: z.string().optional() });
const NOT_FOUND = {
  description:
    'Unknown project, one the caller cannot open, or one created without the self-running option.',
  content: json(ErrorBody),
};
const FORBIDDEN = {
  description:
    'Not a person (`goals_require_person`), or below the Admin role (`goals_require_admin`).',
  content: json(ErrorBody),
};
const Params = z.object({ projectId: z.string() });

const text = (description: string) => z.string().max(GOAL_TEXT_MAX).openapi({ description });

const Measure = z.object({
  id: z.string().openapi({
    description: 'Stable while the name changes. Entered numbers belong to it.',
    example: 'visits',
  }),
  name: z.string().max(GOAL_MEASURE_NAME_MAX),
  source: z.string().openapi({ description: 'A key of `sources`.', example: 'uptime' }),
  unit: z.string().max(GOAL_MEASURE_UNIT_MAX).nullable().openapi({
    description: 'What an entered number counts. Null for every other source.',
  }),
});

const Goals = z.object({
  audience: text('Who the product is for.'),
  must: text('What it must do.'),
  mustNot: text('What it must not become. Empty when nothing was ruled out.'),
  measures: z
    .array(Measure)
    .max(MAX_GOAL_MEASURES, `At most ${MAX_GOAL_MEASURES} measures are allowed.`),
  notes: text('The text under the frontmatter.'),
});

const Version = z.string().nullable().openapi({
  description: 'Changes whenever the file does. Null while there is no file.',
});

const Document = z.object({
  version: Version,
  goals: Goals.nullable().openapi({
    description: 'Null when there is no file or it could not be parsed.',
  }),
  parseError: z.string().nullable(),
  raw: z.string().nullable().openapi({
    description: 'The text of a file that could not be parsed.',
  }),
});

const Wire = z.object({
  projectId: z.string(),
  canEdit: z.boolean().openapi({
    description: 'Whether this caller may use the PUT routes: an Admin or Owner, as a person.',
  }),
  document: Document.nullable().openapi({
    description:
      'The goals document on the default branch. Null when the repository cannot be read.',
  }),
  measures: z
    .array(
      Measure.extend({
        sourceLabel: z.string().nullable().openapi({
          description: 'Null when no such source is registered.',
        }),
        sourceDescription: z.string().nullable(),
        valueUnit: z.string().openapi({
          description: '`percent` (0 to 100), `usd`, or the word after the number.',
        }),
        value: z.number().nullable().openapi({
          description: 'The current value. Null when it cannot be read now, with the `reason`.',
        }),
        readAt: z.string().nullable().openapi({
          description: 'ISO time the value was read, or entered by a person.',
        }),
        reason: z.string().nullable(),
        entered: z.boolean().openapi({ description: 'Whether a person enters its numbers.' }),
        enteredBy: z.string().nullable(),
      }),
    )
    .openapi({ description: 'The measures of the goals document, each with its current value.' }),
  sources: z
    .array(z.object({ key: z.string(), label: z.string(), description: z.string() }))
    .openapi({ description: 'What a measure can be read from. More can be added.' }),
  pending: z
    .object({
      sessionId: z.string(),
      agentId: z.string(),
      open: z.boolean().openapi({
        description:
          'Another edit goes into the same session. False while an agent or Finalize works on it.',
      }),
      document: Document,
    })
    .nullable()
    .openapi({ description: "The caller's last edit, while it is not merged." }),
});

export const GoalsEditSchema = z
  .object({
    version: Version,
    goals: Goals.optional(),
    content: z.string().optional().openapi({
      description: 'The whole file instead of `goals`, to repair one that does not parse.',
    }),
  })
  .strict()
  .refine((body) => (body.goals === undefined) !== (body.content === undefined), {
    message: 'Send either goals or content.',
  });

export const GoalValueSchema = z.object({ value: z.number().finite() }).strict();

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/goals',
  tags: ['Projects'],
  summary: 'The goals of a self-running project and the current value of each measure',
  description: `The parsed \`${PROJECT_GOALS_FILE}\` of the default branch. A file that does not parse is a 200 with \`document.parseError\`. Answers can be 15 seconds old. No outside service is called.`,
  request: { params: Params },
  responses: {
    200: {
      description: 'The goals document, and the current value of each measure with its read time.',
      content: json(Wire),
    },
    404: NOT_FOUND,
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/goals',
  tags: ['Projects'],
  summary: 'Edit the goals of a self-running project',
  description:
    'Commits the file in a session of the caller, a new one or the one of their last edit that is not merged. Finalize ships it; the goals change once it is merged. `version` is that of the document the edit started from: `pending.document` when there is one, else `document`.',
  request: {
    params: Params,
    body: { required: true, content: json(GoalsEditSchema) },
  },
  responses: {
    201: {
      description: 'Committed in `session`.',
      content: json(
        z.object({ session: z.object({ id: z.string(), agent_id: z.string() }).passthrough() }),
      ),
    },
    400: {
      description:
        'The goals do not fit (`goals_invalid`), or nothing changed (`nothing_changed`).',
      content: json(ErrorBody),
    },
    403: FORBIDDEN,
    404: NOT_FOUND,
    409: {
      description:
        '`goals_changed`: edited from an older version. `goals_edit_under_way`: the last edit is in Finalize. `no_repository`, `no_agent` or `no_worktree`: no session can hold the change.',
      content: json(ErrorBody),
    },
  },
});

registerPath({
  method: 'put',
  path: '/api/projects/{projectId}/goals/measures/{measureId}/value',
  tags: ['Projects'],
  summary: 'Enter the number of a measure',
  description: 'For a measure whose source is `entered_number`. Agents cannot enter one.',
  request: {
    params: Params.extend({ measureId: z.string() }),
    body: { required: true, content: json(GoalValueSchema) },
  },
  responses: {
    200: { description: 'The goals with the new value.', content: json(Wire) },
    400: { description: 'Not a number.', content: json(ErrorBody) },
    403: FORBIDDEN,
    404: {
      ...NOT_FOUND,
      description: `${NOT_FOUND.description} Or the goals have no such measure.`,
    },
    409: {
      description: 'Agent Hub reads the measure itself (`measure_not_entered`).',
      content: json(ErrorBody),
    },
  },
});
