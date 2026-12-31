/** Schemas of `launch-run.ts`. */
import { z, registerComponent, registerPath } from '../openapi/registry.js';
import {
  LAUNCH_ACTORS,
  LAUNCH_FAILURES,
  LAUNCH_MAX_ATTEMPTS,
  LAUNCH_RUN_STATES,
  LAUNCH_STEPS,
  LAUNCH_STEP_STATES,
  LAUNCH_WAITS,
} from '../../shared/utils/launchRun.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const ErrorBody = z.object({ error: z.string(), code: z.string().optional() });

const Links = z.object({
  sessionId: z.string().nullable(),
  epicId: z.string().nullable(),
  deploymentId: z.string().nullable(),
});
const reasonFields = {
  code: z
    .enum([...Object.keys(LAUNCH_WAITS), ...Object.keys(LAUNCH_FAILURES)] as [string, ...string[]])
    .openapi({ description: 'Stable. More can be added.' }),
  text: z.string().openapi({ description: 'The code in a sentence, for people.' }),
  detail: z.string().nullable().openapi({
    description: 'What exactly, such as the question that was asked or the error.',
  }),
};

const LaunchRun = registerComponent(
  'LaunchRun',
  z
    .object({
      projectId: z.string(),
      state: z.enum(LAUNCH_RUN_STATES).openapi({
        description:
          '`running`: Agent Hub or an agent is at work. `waiting`: a person has to act. `failed`: stopped at a step, which can be retried. `done`: the app is live and was checked.',
      }),
      steps: z
        .array(
          z.object({
            id: z.enum(LAUNCH_STEPS),
            label: z.string(),
            state: z.enum(LAUNCH_STEP_STATES),
            failedAttempts: z
              .number()
              .int()
              .openapi({
                description: `Since the step began or was last retried. After ${LAUNCH_MAX_ATTEMPTS} the launch stops. Waiting never counts.`,
              }),
            reason: z.object(reasonFields).nullable(),
            links: Links,
            startedAt: z.string().nullable(),
            endedAt: z.string().nullable(),
          }),
        )
        .openapi({ description: 'Every step, in the order they are done.' }),
      waitingOn: z
        .object({
          step: z.enum(LAUNCH_STEPS),
          from: z.enum(LAUNCH_ACTORS).openapi({ description: 'Who has to act.' }),
          ...reasonFields,
          since: z.string(),
          links: Links,
          approvalId: z.string().nullable().openapi({
            description:
              'The approval request that is open for it, for `POST /api/me/approvals/{approvalId}/answer`. Only the person it was sent to can answer. Null when it waits for something else.',
          }),
        })
        .nullable()
        .openapi({ description: 'What it waits for or is busy with. Null once it ended.' }),
      epicId: z.string().nullable(),
      liveUrl: z.string().nullable().openapi({ description: 'Null until the app is live.' }),
      canRetry: z.boolean().openapi({ description: 'Whether this caller may retry it now.' }),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
    })
    .strict(),
);

const params = z.object({ projectId: z.string() });
const notFound = {
  description: 'No such project, or one without a launch (`no_launch_run`).',
  content: json(ErrorBody),
};

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/launch-run',
  tags: ['Projects'],
  summary: 'The launch of a self-running project',
  description:
    'From the description a project was created with to its live app. It is recorded when a project is created from a description with the self-running option, once per project, and no route starts one. A `launch_run_updated` event with `projectId` says that it changed.',
  request: { params },
  responses: {
    200: { description: 'The launch.', content: json(LaunchRun) },
    404: notFound,
    409: {
      description: 'The project was created without the option (`autonomy_only_at_creation`).',
      content: json(ErrorBody),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/launch-run/retry',
  tags: ['Projects'],
  summary: 'Retry the failed step of a launch',
  description:
    'For an Admin or Owner in person. Goes on at the step that failed; finished steps are not repeated. A live app that did not stay healthy is deployed again.',
  request: { params },
  responses: {
    200: { description: 'The launch, running again.', content: json(LaunchRun) },
    403: {
      description:
        'Not an Admin (`autonomy_requires_admin`), or not a person (`autonomy_requires_person`).',
      content: json(ErrorBody),
    },
    404: notFound,
    409: {
      description:
        'The project was created without the option (`autonomy_only_at_creation`), or the launch did not fail (`launch_not_failed`).',
      content: json(ErrorBody),
    },
  },
});
