/**
 * Zod schemas + OpenAPI registrations for `server/routes/session-handoffs.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  HANDOFF_SUMMARY_MAX_CHARS,
  HANDOFF_TRANSCRIPT_MAX_BYTES,
  HANDOFF_TRANSCRIPT_MAX_MESSAGES,
} from '../session-handoff.js';

const ProjectIdParam = z.object({ projectId: z.string() });

export const HandoffTranscriptMessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  created_at: z
    .string()
    .nullable()
    .optional()
    .openapi({ description: 'When the message was sent locally (ISO 8601).' }),
});

export const CreateHandoffBodySchema = registerComponent(
  'CreateSessionHandoffRequest',
  z
    .object({
      branch: z.string().min(1).max(255).openapi({
        description:
          "Branch already pushed to the project's repo: the Hub-hosted repo, or GitHub when the project is backed by a GitHub repo.",
      }),
      baseBranch: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .openapi({ description: "PR target branch. Defaults to the repo's default branch." }),
      headSha: z
        .string()
        .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
        .openapi({ description: 'Commit the client pushed. The branch head must still be this.' }),
      automation: z
        .enum(['manual', 'review', 'push', 'merge'])
        .default('merge')
        .openapi({ description: 'Finalize automation level for the new session.' }),
      agentId: z
        .string()
        .min(1)
        .optional()
        .openapi({ description: "Agent for the session. Defaults to the project's dev agent." }),
      cardIds: z
        .array(z.string().min(1).max(64))
        .max(50)
        .optional()
        .openapi({ description: 'Cards on this project to link to the new session.' }),
      title: z.string().max(200).optional().openapi({ description: 'Session name.' }),
      sourceHost: z
        .string()
        .max(200)
        .optional()
        .openapi({ description: 'Machine the work came from, shown in the handoff banner.' }),
      transcript: z
        .array(HandoffTranscriptMessageSchema)
        .max(HANDOFF_TRANSCRIPT_MAX_MESSAGES)
        .default([])
        .openapi({
          description: `Local transcript, oldest first. At most ${HANDOFF_TRANSCRIPT_MAX_MESSAGES} messages and ${HANDOFF_TRANSCRIPT_MAX_BYTES} bytes of content.`,
        }),
      summary: z.string().max(HANDOFF_SUMMARY_MAX_CHARS).optional().openapi({
        description: 'What the local work did. Built from the transcript when omitted.',
      }),
    })
    .strict()
    .openapi({ description: 'Hand a pushed local branch to a cloud session that runs Finalize.' }),
);

export const SessionHandoffSchema = registerComponent(
  'SessionHandoff',
  z
    .object({
      handoffId: z.string(),
      sessionId: z.string(),
      finalizeRunId: z.string().nullable().openapi({
        description:
          'Set once Finalize starts. Setup clones the branch first, so it is usually null in the create response; poll `GET /api/sessions/{sessionId}/finalize-runs/latest` or this handoff.',
      }),
      status: z.enum(['provisioning', 'finalize_started', 'failed']),
      error: z.string().nullable(),
      sessionUrl: z
        .string()
        .nullable()
        .openapi({ description: 'Web link to the session when the Hub has a public URL.' }),
      ignoredCardIds: z
        .array(z.string())
        .openapi({ description: 'Requested card ids that are missing or on another project.' }),
      created: z
        .boolean()
        .openapi({ description: 'False when an earlier handoff of the same push was returned.' }),
    })
    .openapi({ description: 'A handoff and the cloud session it created.' }),
);

const ErrorSchema = z.object({ error: z.string(), message: z.string().optional() });
const json = (schema: z.ZodTypeAny) => ({ content: { 'application/json': { schema } } });

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/handoffs',
  summary: 'Hand a pushed local branch to a cloud session',
  description:
    "Creates a session owned by the caller whose worktree checks out the pushed branch, imports the local transcript as read-only messages, links the cards, and starts Finalize at the requested automation level. Repeating the same (branch, headSha) returns the first handoff. Requires a per-user identity (JWT or `ahub_` key); the global API key is refused. For a project the Hub hosts, the branch is checked in the hosted repo. For a project backed by GitHub (`githubRepo` or a github.com `repoUrl`), the branch head and default branch are read from GitHub with the caller's own GitHub token, else an org Owner's token that can read the repo, and Finalize then opens and merges the PR on GitHub.",
  tags: ['Sessions'],
  request: { params: ProjectIdParam, body: json(CreateHandoffBodySchema) },
  responses: {
    200: { description: 'An earlier handoff of this push.', ...json(SessionHandoffSchema) },
    201: { description: 'Session created; setup is running.', ...json(SessionHandoffSchema) },
    400: {
      description:
        'Invalid body, unknown agent, or a project neither hosted on this Hub nor backed by GitHub.',
      ...json(ErrorSchema),
    },
    401: { description: 'No per-user identity.', ...json(ErrorSchema) },
    403: {
      description:
        'Caller is not a member of the project, or (`github_no_access`) no GitHub token the Hub holds can read the GitHub repo.',
      ...json(ErrorSchema),
    },
    404: {
      description:
        'Unknown project, or the branch (`branch_not_found`) or base (`base_not_found`) is missing on origin.',
      ...json(ErrorSchema),
    },
    409: { description: 'The branch head is not `headSha`.', ...json(ErrorSchema) },
    413: { description: 'Transcript over the size cap.', ...json(ErrorSchema) },
    422: {
      description: 'Branch is the default branch or has no commits ahead of the base.',
      ...json(ErrorSchema),
    },
    502: {
      description: '`github_unavailable`: GitHub could not be read (network, rate limit, outage).',
      ...json(ErrorSchema),
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/handoffs/{handoffId}',
  summary: 'Get a handoff',
  description: 'Setup progress for a handoff. Only the user who created it can read it.',
  tags: ['Sessions'],
  request: { params: ProjectIdParam.extend({ handoffId: z.string() }) },
  responses: {
    200: { description: 'The handoff.', ...json(SessionHandoffSchema) },
    401: { description: 'No per-user identity.', ...json(ErrorSchema) },
    404: { description: 'Not found.', ...json(ErrorSchema) },
  },
});
