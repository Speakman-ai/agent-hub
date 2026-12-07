/**
 * Zod schemas + OpenAPI registration for the local-branch merge route
 * (`server/routes/local-branch-merge.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});

const ErrorResponse = registerComponent('LocalBranchMergeError', z.object({ error: z.string() }));

const errorResponse = (description: string) => ({
  description,
  content: jsonContent(ErrorResponse),
});

export const LocalBranchMergeRequest = registerComponent(
  'LocalBranchMergeRequest',
  z
    .object({
      cardId: z.string().min(1).optional().openapi({
        description: 'Kanban card whose pr_url is a local-branch reference.',
      }),
      runId: z.string().min(1).optional().openapi({
        description: 'Finalize run whose pr_url is a local-branch reference.',
      }),
    })
    .refine((b) => !!b.cardId !== !!b.runId, { message: 'Send exactly one of cardId or runId' })
    .openapi({ description: 'Exactly one of cardId or runId.' }),
);

const LocalStaleWorktree = z.object({
  path: z.string(),
  oldSha: z.string(),
  command: z.string(),
});

const LocalBranchMergeResponse = registerComponent(
  'LocalBranchMergeResponse',
  z.object({
    merged: z.literal(true),
    baseBranch: z.string(),
    headBranch: z.string(),
    mergedSha: z.string(),
    note: z.string(),
    staleWorktrees: z.array(LocalStaleWorktree).openapi({
      description: 'Worktrees that checked out the base at its old commit while it moved.',
    }),
  }),
);

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/finalize/local-merge',
  tags: ['Finalize'],
  summary: 'Merge a branch Finalize shipped into the project folder',
  description:
    'For a desktop project with no remote, Finalize records `local-branch:<base>...<head>` in ' +
    'place of a PR URL. This merges head into base in the project folder (squash, the same rules ' +
    'as Auto Merge: a base checked out anywhere is refused), then moves the card to Done.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: { content: jsonContent(LocalBranchMergeRequest) },
  },
  responses: {
    200: { description: 'Merged.', content: jsonContent(LocalBranchMergeResponse) },
    400: errorResponse('Bad body, not a local-branch reference, or not a local project.'),
    401: errorResponse('Authentication required.'),
    403: errorResponse('Role too low.'),
    404: errorResponse('Project, card or run not found.'),
    409: errorResponse('A branch is missing or the merge was refused; the reason is returned.'),
  },
});
