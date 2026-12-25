/**
 * Zod schemas + OpenAPI registrations for the Finalize QA setup routes
 * (`server/routes/finalize-qa-setup.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string() })),
});
const request = { params: z.object({ projectId: z.string() }) };

const FinalizeQaSetup = registerComponent(
  'FinalizeQaSetup',
  z
    .object({
      branch: z.string().nullable().openapi({
        description: 'The branch that was checked. Null when the project has no readable repo.',
      }),
      environment: z.enum(['preview', 'dev_server']).nullable().openapi({
        description:
          'What QA would boot: the preview stack, or the dev server. Null when nothing is set up or it is unknown.',
      }),
      gaps: z
        .array(
          z.object({
            code: z.enum([
              'preview_config_unreadable',
              'no_environment',
              'no_qa_agent',
              'browser_tools_off',
            ]),
            message: z.string(),
          }),
        )
        .openapi({
          description: 'Everything missing, in the order a run reports it. Empty: QA can run.',
        }),
      configError: z.string().nullable().openapi({
        description: 'What is wrong with deploy.yaml, when that is why it could not be read.',
      }),
    })
    .openapi({ description: 'Whether Finalize QA could run on the default branch.' }),
);

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/finalize/qa-setup',
  tags: ['Finalize'],
  summary: 'Check whether Finalize QA can run',
  description:
    'Evaluates the default branch with the policy a Finalize run uses. Does not depend on the saved `finalizeQa` mode, and never blocks saving one.',
  request,
  responses: {
    200: { description: 'The setup and its gaps.', content: json(FinalizeQaSetup) },
    404: err('Project not found.'),
    500: err('The setup could not be checked.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/qa/agent',
  tags: ['QA'],
  summary: 'Add the QA agent to a project',
  description: 'Creates the same QA agent new projects get. Does nothing when there is one.',
  request,
  responses: {
    200: {
      description: "The project's QA agent.",
      content: json(z.object({ agentId: z.string() })),
    },
    404: err('Project not found.'),
    409: err('The project has no agents yet, or another agent has the QA agent id.'),
  },
});
