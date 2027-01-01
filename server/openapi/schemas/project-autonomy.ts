import { z, registerComponent } from '../registry.js';
import { AUTONOMY_LEVELS } from '../../../shared/utils/projectAutonomy.js';

export const ProjectAutonomySchema = registerComponent(
  'ProjectAutonomy',
  z
    .object({
      enabled: z.boolean().openapi({
        description:
          'Off means the project works like one created without the option: no gate and no limits.',
      }),
      level: z.enum(AUTONOMY_LEVELS).openapi({
        description:
          '`supervised`: a person approves each plan before it runs. `self_running`: agents start work themselves inside the limits.',
      }),
      ownerUserId: z.string().nullable().openapi({
        description:
          'The person automatic work runs as and reports to: whoever created the project, or took over since. Null on installs with no sign-in.',
      }),
      paused: z.boolean(),
      pausedReason: z.string().nullable(),
      pausedAt: z.string().nullable().openapi({ description: 'ISO time of the pause.' }),
      modelSpend: z
        .object({ dailyUsd: z.number().nullable(), monthlyUsd: z.number().nullable() })
        .optional()
        .openapi({
          description:
            'Model spend in USD at which automatic work stops until the UTC day or month ends. Null: no cap for that window. Absent: never set.',
        }),
      totalSpend: z.object({ monthlyUsd: z.number().nullable() }).optional().openapi({
        description:
          'Model spend plus estimated hosting and database cost in USD at which automatic work stops until the UTC month ends. Null: no cap. Absent: never set.',
      }),
      alwaysAsk: z.array(z.string()).optional().openapi({
        description:
          'Kinds of action that always wait for a person, such as `production_deploy`. Absent means every default kind.',
      }),
      alwaysAskRemoved: z.array(z.string()).optional().openapi({
        description:
          'Kinds a person took off the list. A default kind in neither list came with a later version and is asked about.',
      }),
      productOwner: z.record(z.string(), z.number()).optional().openapi({
        description:
          'What bounds the product owner: `maxTickets`, `minHoursBetweenEpics`, `maxEpicsPerWeek`, `planEveryDays`, `measureDays`. A value that is absent has its default.',
      }),
      outreach: z
        .object({
          everyDays: z.number().optional(),
          dailyLimits: z.record(z.string(), z.number()).optional(),
          senderName: z.string().optional(),
          senderAddress: z.string().optional(),
          unaskedFrom: z.object({ accountId: z.string(), email: z.string() }).optional().openapi({
            description:
              'The Gmail account the owner was shown when they let messages go out without asking. With another one messages are asked about again.',
          }),
        })
        .optional()
        .openapi({
          description:
            'Settings of the outreach agent, changed with `PUT /api/projects/{projectId}/outreach/settings`. What is absent has its default.',
        }),
      ownerChanges: z
        .array(
          z.object({
            fromUserId: z.string().nullable(),
            toUserId: z.string(),
            at: z.string().openapi({ description: 'ISO time.' }),
          }),
        )
        .optional()
        .openapi({
          description: 'Every time a person took over as `ownerUserId`, oldest first.',
        }),
    })
    .openapi({
      description:
        'The self-running option. Written only at project creation; a project without it was created without it and can never get one.',
    }),
);
