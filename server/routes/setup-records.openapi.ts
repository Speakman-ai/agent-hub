/** Schemas of unattended setup (`setup-records.ts`), shared with the wizard routes. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  SETUP_FINALIZE_STATUSES,
  SETUP_KINDS,
  SETUP_START_REFUSALS,
  SETUP_STATUSES,
  SETUP_STOP_REASONS,
} from '../../shared/utils/setupRecord.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

export const UnattendedSetupBody = z
  .object({
    unattended: z.boolean().optional().openapi({
      description:
        '`true` starts a session that asks nothing, decides from the repository and ends with a setup record. Only on a project created with the self-running option, for an Admin or Owner in person.',
    }),
  })
  .openapi({ description: 'Leave out for the guided session.' });

/** Codes of a refused unattended start, for the 409 of each wizard route. */
export const UNATTENDED_START_CONFLICT = `With \`unattended\`: the project was created without the option (\`autonomy_only_at_creation\`), it is off (\`autonomy_off\`), automatic work is held (such as \`project_paused\` or \`model_spend_cap\`), or something is missing or in the way: ${Object.keys(
  SETUP_START_REFUSALS,
)
  .map((code) => `\`${code}\``)
  .join(', ')}. Nothing was started and the stored record did not change.`;

const SetupRecordSchema = registerComponent(
  'SetupRecord',
  z
    .object({
      kind: z.enum(SETUP_KINDS),
      status: z.enum(SETUP_STATUSES).openapi({
        description:
          '`running`: the agent is at work. `finalizing`: the Hub confirmed the result and its commit goes through Finalize. `complete`: Finalize passed, or there was nothing to commit. `stopped`: not set up; settings the run saved were put back.',
      }),
      reason: z
        .enum(SETUP_STOP_REASONS)
        .nullable()
        .openapi({ description: 'Null unless stopped.' }),
      detail: z.string().nullable().openapi({
        description:
          'The reason in full, such as the missing input, the question that was asked or the code Finalize failed with.',
      }),
      decisions: z.array(
        z.object({
          question: z.string(),
          decision: z.string(),
          why: z.string(),
          evidence: z.array(z.string()),
          alternative: z.string().nullable(),
        }),
      ),
      undecided: z.array(z.object({ question: z.string(), missing: z.string() })),
      verified: z.array(z.object({ what: z.string(), how: z.string(), result: z.string() })),
      commit: z.string().nullable().openapi({ description: 'The commit it was verified at.' }),
      branch: z.string().nullable(),
      finalize: z.object({
        status: z.enum(SETUP_FINALIZE_STATUSES),
        runId: z.string().nullable(),
        failureReason: z.string().nullable(),
        prUrl: z.string().nullable(),
        mergedAt: z.string().nullable().openapi({
          description:
            'ISO time the change reached the default branch. Null before that, also when a person still has to merge it.',
        }),
      }),
      sessionId: z.string(),
      agentId: z.string(),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
    })
    .openapi({ description: 'The latest unattended setup run of one kind.' }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/setup-records',
  tags: ['Projects'],
  summary: 'Read what unattended setup decided and whether it worked',
  description:
    'One record per kind of setup, the latest run only: a new run replaces it. Null for a kind that never ran unattended. Clients hear `setup_record_updated` over the WebSocket when one changes.',
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: {
      description: 'The records.',
      content: json(
        z.object({
          projectId: z.string(),
          records: z.object({
            finalize: SetupRecordSchema.nullable(),
            dev_server: SetupRecordSchema.nullable(),
            qa: SetupRecordSchema.nullable(),
            replay: SetupRecordSchema.nullable(),
          }),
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
