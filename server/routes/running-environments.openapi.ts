/**
 * Zod schemas + OpenAPI registrations for the running environments admin page
 * (`server/routes/running-environments.ts`). The wire types the clients use are
 * in `shared/utils/runningEnvironments.ts`; the route is typed against both.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string() })),
});

const EnvironmentProject = z.discriminatedUnion('state', [
  z.object({ state: z.literal('known'), id: z.string(), name: z.string() }),
  z.object({ state: z.literal('gone'), id: z.string() }),
  z.object({ state: z.literal('hidden') }),
]);
const EnvironmentKind = z.enum(['qa', 'pr', 'production']);

const RunningEnvironment = registerComponent(
  'RunningEnvironment',
  z
    .object({
      kind: EnvironmentKind,
      id: z.string(),
      project: EnvironmentProject.openapi({
        description:
          '`hidden` when the caller has no access to the project, or it was removed; its commit, links and errors are then null.',
      }),
      purpose: z.enum(['finalize', 'readiness']).nullable().openapi({
        description: 'QA: started for a Finalize run, or for a readiness check. Null for a PR.',
      }),
      runId: z.string().nullable().openapi({ description: 'QA: the Finalize run.' }),
      session: z.object({ id: z.string(), agentId: z.string() }).nullable(),
      prNumber: z.number().int().nullable(),
      commit: z.string().nullable().openapi({ description: 'Short SHA.' }),
      runsOn: z.enum(['hub', 'fleet', 'production_host']),
      runner: z.string().nullable().openapi({ description: 'The fleet machine that took it.' }),
      status: z.string(),
      waitingReason: z.string().nullable().openapi({
        description: 'Why it waits. Production: what is wrong with it.',
      }),
      createdAt: z.number().openapi({ description: 'Epoch ms, like every time here.' }),
      deadlineAt: z.number().nullable().openapi({
        description: 'When it ends by itself, or when one that waits gives up. Null: no limit.',
      }),
      cleanup: z
        .object({
          attempts: z.number().int().openapi({ description: 'Failed attempts so far.' }),
          since: z.number(),
          nextAt: z.number().nullable(),
          error: z.string().nullable(),
          stuck: z.boolean().openapi({ description: 'Long enough that admins are notified.' }),
        })
        .nullable()
        .openapi({ description: 'Set while a wanted teardown is not confirmed.' }),
      canStop: z.boolean(),
    })
    .openapi({
      description:
        'A QA, PR or production environment that exists or may still exist. Production ones exist only in projects created with the self-running option.',
    }),
);

const EnvironmentSweepEntry = registerComponent(
  'EnvironmentSweepEntry',
  z
    .object({
      outcome: z.enum(['removed', 'failed', 'kept']),
      kind: z.enum(['local', 'runner_job']),
      owner: z
        .object({
          kind: EnvironmentKind.nullable(),
          project: EnvironmentProject.nullable(),
          prNumber: z.number().int().nullable(),
          commit: z.string().nullable(),
          ref: z.string().nullable(),
        })
        .nullable()
        .openapi({ description: 'Null when no organization is known for it.' }),
      reason: z.string(),
      error: z.string().nullable(),
      attempts: z.number().int(),
      at: z.number(),
    })
    .openapi({ description: 'What the leftover sweep did with one environment.' }),
);

export const RunningEnvironments = registerComponent(
  'RunningEnvironments',
  z
    .object({
      organization: z.string(),
      now: z.number(),
      environments: z.array(RunningEnvironment),
      qaSlots: z
        .object({
          used: z.number().int(),
          perHub: z.number().int(),
          perProject: z.number().int(),
        })
        .openapi({ description: 'QA environments counted over every organization.' }),
      sweep: z.object({
        removed24h: z.number().int(),
        removed7d: z.number().int(),
        entries: z.array(EnvironmentSweepEntry),
      }),
    })
    .openapi({ description: "The active organization's running environments." }),
);

export const StopParams = z.object({ kind: EnvironmentKind, id: z.string().min(1) });

const forbidden = err('Not an Admin, or an agent credential.');

registerPath({
  method: 'get',
  path: '/api/running-environments',
  tags: ['Environments'],
  summary: 'List running QA, PR and production environments (Admin)',
  description:
    'Every environment of the active organization that is waiting, starting, running, or not confirmed removed, and what the leftover sweep did in the last 7 days.',
  responses: {
    200: { description: 'The environments.', content: json(RunningEnvironments) },
    403: err('Not an Admin.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/running-environments/{kind}/{id}/stop',
  tags: ['Environments'],
  summary: 'Stop one running environment (Admin)',
  description:
    'People only: agent credentials are refused. The teardown goes on in the background. One that has ended already gets its cleanup retried. A QA environment stopped during a Finalize run makes QA `not_verified` (`environment_stopped`) with no replacement.',
  request: { params: StopParams },
  responses: {
    200: {
      description: '`stopped` is false when it was gone already.',
      content: json(z.object({ stopped: z.boolean() })),
    },
    400: err('Unknown kind.'),
    403: forbidden,
    404: err('No such environment in this organization.'),
    409: err(
      'Its project no longer exists, so only its time limit can end it. Or it is a version of a production app that may still get visitors.',
    ),
    500: err('It could not be stopped.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/running-environments/stop-all-qa',
  tags: ['Environments'],
  summary: 'Stop every QA environment of the organization (Admin)',
  description:
    'People only: agent credentials are refused. Includes the ones waiting for a slot. PR environments keep running.',
  responses: {
    200: {
      description: 'How many were stopped.',
      content: json(z.object({ stopped: z.number().int() })),
    },
    403: forbidden,
  },
});
