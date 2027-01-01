/** Schema of `project-setup-status.ts`. */
import { z, registerPath } from '../openapi/registry.js';
import { SETUP_STATUSES, SETUP_STOP_REASONS } from '../../shared/utils/setupRecord.js';
import { SETUP_ITEM_STATES } from '../../shared/utils/setupStatus.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

const Item = z.object({
  id: z.string().openapi({ example: 'finalize_checks' }),
  label: z.string(),
  state: z.enum(SETUP_ITEM_STATES).openapi({
    description:
      '`ready`: it exists and nothing on record says it is broken. `missing`: it does not exist, or only in part. `failing`: it exists and its last real check failed, or it could not be read. `unknown`: the Hub looked and could not tell, and `reason` says why. `not_needed`: recorded as not applying to the project.',
  }),
  reason: z.string().openapi({ description: 'One line, for people.' }),
  checkedAt: z.string().openapi({ description: 'ISO time the Hub last worked this row out.' }),
  start: z
    .object({
      path: z.string().openapi({
        description: 'POST to `/api/projects/{projectId}/<path>` starts the setup session.',
        example: 'finalize/setup-wizard',
      }),
      unattended: z.boolean().openapi({
        description: 'Whether `{"unattended": true}` can be sent, for a session that asks nothing.',
      }),
    })
    .nullable()
    .openapi({ description: 'Null when no setup session exists or helps, or one is at work.' }),
  lastRun: z
    .object({
      status: z.enum(SETUP_STATUSES),
      reason: z.enum(SETUP_STOP_REASONS).nullable(),
      detail: z.string().nullable(),
      sessionId: z.string(),
      agentId: z.string(),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
      mergedAt: z.string().nullable(),
    })
    .nullable()
    .openapi({ description: 'The latest unattended setup run, for items that have them.' }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/setup-status',
  tags: ['Projects'],
  summary: 'What a self-running project has set up and what is missing',
  description:
    'One row per item, worked out from the default branch, the project settings and the database, not from whether a setup once ran. It calls no outside service. Rows can be 15 seconds old. More kinds of item can be added, so show whatever is returned.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: {
      description: 'The rows, in the order to show them.',
      content: json(
        z.object({
          projectId: z.string(),
          canStart: z.boolean().openapi({
            description: 'Whether this caller may start setup sessions: an Admin or Owner.',
          }),
          items: z.array(Item),
        }),
      ),
    },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: json(z.object({ error: z.string() })),
    },
  },
});
