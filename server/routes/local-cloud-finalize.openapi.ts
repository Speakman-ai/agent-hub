/**
 * Zod schemas + OpenAPI registrations for `server/routes/local-cloud-finalize.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'CloudFinalizeErrorResponse',
  z
    .object({
      error: z.string(),
      code: z.string().openapi({
        description:
          'Machine-readable reason: `requires_local_mode`, `agent_caller`, `invalid_request`, `unknown_session`, `not_linked`, `session_busy`, `folder_busy`, `in_progress`, `pending_elsewhere`, `signed_out`, `remote_unreachable`, `unavailable`, `not_git_repo`, `branch_required`, `invalid_branch`, `branch_failed`, `uncommitted_changes`, `commit_failed`, `no_commits`, `git_status_failed`, `push_failed`, `push_timeout`, `handoff_rejected`, `head_mismatch`, `not_handed_off`.',
      }),
      changedFiles: z.array(z.string()).optional(),
      suggestedCommitMessage: z.string().optional(),
      suggestedBranch: z.string().optional(),
      remoteStatus: z.number().optional(),
      step: z.enum(['push', 'handoff']).optional().openapi({
        description: 'Which step of the handoff failed, for push and handoff failures.',
      }),
      reason: z
        .enum(['diverged', 'auth', 'remote_missing', 'network', 'timeout', 'rejected'])
        .optional()
        .openapi({ description: 'With `push_failed` / `push_timeout`: why git refused the push.' }),
      gitOutput: z
        .string()
        .optional()
        .openapi({ description: "Git's own output for a failed push, with the key redacted." }),
      branch: z.string().optional(),
      retry: z.enum(['repush']).optional().openapi({
        description:
          'With `head_mismatch`: the remote branch moved after the push; Finalize again pushes the current HEAD.',
      }),
      busySessionId: z.string().optional().openapi({
        description:
          'With `session_busy`: the session whose agent turn is running in this folder (this session or another in-place session of the project).',
      }),
    })
    .openapi({
      description:
        'Error envelope. `push_failed` explains the failure and ends with git output verbatim (also in `gitOutput`).',
    }),
);

const AutomationSchema = z.enum(['manual', 'review', 'push', 'merge']);

const FailedRelinkSchema = z.object({ cardId: z.string(), error: z.string() });

export const CloudHandoffRecordSchema = registerComponent(
  'CloudHandoffRecord',
  z
    .object({
      localSessionId: z.string(),
      hubUrl: z.string(),
      remoteProjectId: z.string(),
      remoteProjectName: z.string(),
      branch: z.string(),
      baseBranch: z.string(),
      pushedSha: z.string(),
      automation: AutomationSchema,
      status: z.enum(['pushed', 'handed_off']).openapi({
        description:
          '`pushed`: the branch was pushed (or the push may have landed) but the handoff is not confirmed; agent turns are refused and finalizing again resumes with the recorded branch and sha. `handed_off`: the cloud session exists and the local session is locked.',
      }),
      handoffId: z.string().nullable(),
      cloudSessionId: z.string().nullable(),
      sessionUrl: z.string().nullable(),
      finalizeRunId: z.string().nullable(),
      remoteStatus: z
        .string()
        .nullable()
        .openapi({ description: 'Last cloud Finalize run status, or the handoff setup state.' }),
      remoteError: z.string().nullable(),
      relinkPending: z.boolean().openapi({
        description:
          'The handoff is confirmed but moving the remote cards onto the cloud session has not finished. Reading the status or finalizing again finishes it.',
      }),
      failedRelinks: z.array(FailedRelinkSchema).openapi({
        description: 'Remote cards that could not be moved onto the cloud session.',
      }),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
    .openapi({ description: 'A local session handed to a cloud session on the linked project.' }),
);

export const CloudFinalizeFailureSchema = registerComponent(
  'CloudFinalizeFailure',
  z
    .object({
      code: z.string(),
      step: z.enum(['push', 'handoff']).nullable(),
      reason: z.string().nullable(),
      message: z.string(),
      gitOutput: z.string().nullable(),
      branch: z.string().nullable(),
      automation: AutomationSchema,
      retry: z.enum(['retry', 'repush']).openapi({
        description:
          '`repush`: the remote branch moved after the push; Finalize again pushes the current HEAD.',
      }),
      createdAt: z.string(),
    })
    .openapi({
      description:
        'The last failed attempt past the preconditions (push, handoff, remote Hub). Takes no lock; cleared by the next success.',
    }),
);

export const CloudFinalizeStateSchema = registerComponent(
  'CloudFinalizeState',
  z.object({
    available: z.boolean().openapi({
      description:
        'False unless the session works in place in a local project linked to a remote Hub.',
    }),
    target: z
      .object({
        hubUrl: z.string(),
        host: z.string(),
        projectId: z.string(),
        projectName: z.string(),
        gitRemoteName: z.string(),
        githubRepo: z.string().nullable().openapi({
          description:
            '`owner/repo` when the branch is pushed to GitHub with your own git credentials; null when it is pushed to the Hub-hosted repo.',
        }),
      })
      .nullable(),
    hub: z.object({
      state: z.enum(['ok', 'signed_out', 'unreachable', 'unavailable']),
      message: z.string().nullable(),
    }),
    isRepo: z.boolean(),
    branch: z.string().nullable().openapi({ description: 'Null on a detached HEAD.' }),
    headSha: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    needsBranch: z.boolean().openapi({
      description:
        'True on a detached HEAD, the remote default branch, or a branch a session of this folder already handed off.',
    }),
    branchHandedOff: z.boolean(),
    suggestedBranch: z.string(),
    dirty: z.boolean(),
    changedFiles: z.array(z.string()),
    suggestedCommitMessage: z.string().nullable(),
    handoff: CloudHandoffRecordSchema.nullable(),
    lastFailure: CloudFinalizeFailureSchema.nullable(),
  }),
);

const RelinkResultSchema = z.object({
  relinked: z.array(z.string()),
  skipped: z.array(z.object({ cardId: z.string(), reason: z.enum(['deleted', 'claimed']) })),
  failed: z.array(FailedRelinkSchema),
});

export const CloudFinalizeBody = z
  .object({
    automation: AutomationSchema.default('merge').openapi({
      description: 'Finalize automation level for the cloud session.',
    }),
    commitMessage: z.string().max(10_000).optional().openapi({
      description: 'Commit every change with this message first. Required when the tree is dirty.',
    }),
    branchName: z.string().max(200).optional().openapi({
      description:
        'Create and switch to this branch at HEAD first (sanitized). Required on a detached HEAD or the remote default branch.',
    }),
  })
  .strict();

const Params = z.object({ sessionId: z.string() });
const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorResponse) });

const common = {
  400: err('Not the local desktop server, or the session is not in a linked local project.'),
  403: err('Called with agent credentials.'),
  404: err('Unknown session.'),
};

registerPath({
  method: 'get',
  path: '/api/local/sessions/{sessionId}/cloud-finalize',
  tags: ['Local'],
  summary: 'Cloud Finalize preconditions for a local session',
  description:
    'Reads the folder (branch, uncommitted changes) and checks the linked remote Hub. Changes nothing.',
  request: { params: Params },
  responses: {
    200: {
      description: 'Preconditions and any earlier handoff.',
      content: json(CloudFinalizeStateSchema),
    },
    ...common,
  },
});

registerPath({
  method: 'post',
  path: '/api/local/sessions/{sessionId}/cloud-finalize',
  tags: ['Local'],
  summary: 'Hand a local session to a cloud session that runs Finalize',
  description:
    "Commits (when `commitMessage` is given), creates a branch (when `branchName` is given), pushes the branch to the linked project's hosted repo URL (never a URL from the folder's git config) with the saved personal key scoped to that URL, then calls the remote handoff API with the transcript and the session's remote cards, and moves those cards onto the cloud session. Calling it again after a failure resumes; after success it returns the stored handoff.",
  request: { params: Params, body: { content: json(CloudFinalizeBody) } },
  responses: {
    200: {
      description: 'Handed off.',
      content: json(
        z.object({
          handoff: CloudHandoffRecordSchema,
          relink: RelinkResultSchema,
          created: z.boolean(),
        }),
      ),
    },
    ...common,
    409: err(
      'A precondition is not met (`uncommitted_changes`, `branch_required`, `session_busy`, ...) or the remote refused the handoff.',
    ),
    422: err('Signed out of the remote Hub.'),
    502: err('The push failed or the remote Hub could not be reached.'),
  },
});

registerPath({
  method: 'post',
  path: '/api/local/sessions/{sessionId}/cloud-finalize/relink',
  tags: ['Local'],
  summary: 'Retry moving remote cards onto the cloud session',
  request: { params: Params },
  responses: {
    200: {
      description: 'Relink result.',
      content: json(z.object({ handoff: CloudHandoffRecordSchema, relink: RelinkResultSchema })),
    },
    ...common,
  },
});

registerPath({
  method: 'get',
  path: '/api/local/sessions/{sessionId}/cloud-finalize/status',
  tags: ['Local'],
  summary: 'Live cloud Finalize status for a handed-off local session',
  description:
    "Returns the stored handoff, including one that was pushed but not confirmed, and the last failed attempt, with the cloud session's latest Finalize run read from the remote Hub (or the handoff's setup state before a run exists). A remote failure is reported in `pollError` rather than as an error status.",
  request: { params: Params },
  responses: {
    200: {
      description: 'Status.',
      content: json(
        z.object({
          handoff: CloudHandoffRecordSchema.nullable().openapi({
            description:
              'Null when the session only has a failed attempt that left nothing behind.',
          }),
          failure: CloudFinalizeFailureSchema.nullable(),
          runStatus: z.string().nullable(),
          terminal: z.boolean(),
          error: z.string().nullable().openapi({
            description: 'Why the cloud run failed, was cancelled or is waiting for a person.',
          }),
          pollError: z.string().nullable().openapi({
            description:
              'Set when the remote Hub could not be read this time. The stored handoff is still returned.',
          }),
        }),
      ),
    },
    ...common,
  },
});
