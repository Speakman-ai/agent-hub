/**
 * Zod schemas + OpenAPI registration for server/routes/pull-intent.ts.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const PullIntentComponent = registerComponent(
  'PullIntent',
  z
    .object({
      sessionId: z.string(),
      sessionName: z.string(),
      agentId: z.string(),
      agentName: z.string().nullable(),
      createdAt: z.string(),
      promptVisible: z.boolean().openapi({
        description:
          'False when the caller cannot read the session; prompt, promptAt and followUpCount are then empty.',
      }),
      prompt: z.string().nullable().openapi({
        description: 'First user message of the session, cut at 8000 characters.',
      }),
      promptTruncated: z.boolean(),
      promptAt: z.string().nullable(),
      followUpCount: z
        .number()
        .int()
        .openapi({ description: 'User messages sent after the first prompt.' }),
    })
    .openapi({ description: 'The session that authored a pull request and what it was asked.' }),
);

const ErrorBody = { 'application/json': { schema: z.object({ error: z.string() }) } };

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/pulls/{number}/intent',
  tags: ['Pull Requests'],
  summary: 'The request behind a pull request',
  description:
    'Resolves an Agent Hub-hosted PR to the session whose worktree branch is its head branch (resolve-PR sessions on the same branch are skipped) and returns that session with its first user prompt, so reviewers can judge the diff against what the agent was asked to do. The prompt is only included when the caller can read the session. `intent` is null when no single session in the project authored the branch.',
  request: {
    params: z.object({
      projectId: z.string().openapi({ description: 'Project ID.' }),
      number: z.string().openapi({ description: 'Pull request number.' }),
    }),
  },
  responses: {
    200: {
      description: 'The authoring session and its prompt, or null when the PR has no session.',
      content: {
        'application/json': { schema: z.object({ intent: PullIntentComponent.nullable() }) },
      },
    },
    400: { description: 'Invalid PR number.', content: ErrorBody },
    404: { description: 'Project or pull request not found.', content: ErrorBody },
  },
});
