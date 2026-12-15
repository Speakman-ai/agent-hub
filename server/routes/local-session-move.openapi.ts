/**
 * Zod schemas + OpenAPI registration for `server/routes/local-session-move.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { levelApprovalRequiredResponse } from './level-approval.openapi.js';

const MoveError = registerComponent(
  'LocalSessionMoveError',
  z.object({
    ok: z.literal(false),
    error: z.string(),
    message: z.string(),
    changed: z.number().int().optional().openapi({ description: '`uncommitted`: files changed.' }),
    commitMessage: z
      .string()
      .optional()
      .openapi({ description: '`uncommitted`: the message commit-all would use.' }),
    suggestedBranch: z
      .string()
      .optional()
      .openapi({ description: '`needs_branch`: a branch name to offer.' }),
    automation: z
      .enum(['manual', 'review', 'push', 'merge'])
      .optional()
      .openapi({ description: '`level_locked`: the level the unconfirmed earlier move sent.' }),
  }),
);

const MoveResult = registerComponent(
  'LocalSessionMoveResult',
  z.object({
    ok: z.literal(true),
    sessionId: z.string().openapi({ description: 'The session id on the Hub.' }),
    agentId: z.string().nullable().openapi({ description: "The Hub agent's id in this app." }),
    relinkFailed: z.array(z.object({ cardId: z.string(), reason: z.string() })),
    keptWorktree: z.string().optional().openapi({
      description: 'Folder name of a worktree left on this computer after the move.',
    }),
    keptReason: z.enum(['newer_work', 'remove_failed']).optional().openapi({
      description:
        '`newer_work`: the worktree holds commits or changes the Hub does not have. `remove_failed`: removing it failed.',
    }),
  }),
);

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: MoveError } },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/move-to-hub',
  tags: ['Sessions'],
  summary: 'Finalize a Local session of a linked project by moving it to the Hub',
  description:
    "Desktop app only. Moves a Local session of a project linked to a Hub there, and the Hub finalizes it at the session's automation level. Nothing of Finalize runs on this computer. Uncommitted work is committed only with `commitAll`; a detached HEAD or a default or base branch needs `branchName`. The Hub imports the session, pushes its branch from this computer, checks it out and starts Finalize; cards the session's agent created on the Hub board are linked to it. On success the Local row and worktree are removed and `session_deleted` is broadcast with `movedTo`. Any failure leaves the session here and notes why in its stream.",
  request: {
    params: z.object({ sessionId: z.string() }),
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            machineId: z.string().openapi({ description: 'This desktop machine id.' }),
            commitAll: z.boolean().optional(),
            commitMessage: z.string().optional(),
            branchName: z.string().optional(),
            automation: z.enum(['manual', 'review', 'push', 'merge']).optional().openapi({
              description:
                "Finalize automation level the Hub runs at (Build, Build and Review, Build and Push, Auto Merge). Saved on the session before it moves; absent keeps the session's own level.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'The session is on the Hub and Finalize started there.',
      content: { 'application/json': { schema: MoveResult } },
    },
    400: error(
      'Not a Local session of a linked project, no machine id, a bad branch name, or an unknown `automation` level (`bad_automation`).',
    ),
    403: levelApprovalRequiredResponse(
      "moved the session at Push or Auto Merge: the level the move sends, which for a retry of an unconfirmed move is that move's level, not `automation` or the session's current one",
    ),
    404: error('Session not found, or not the desktop app.'),
    409: error(
      'A turn or a move is running, no worktree, uncommitted changes (`uncommitted`), a branch is needed (`needs_branch`), git failed, the Hub cards this session created could not be read (`cards_unreadable`), the Hub refused the move (`hub_refused`), an earlier move is still unconfirmed (`move_unconfirmed`), or a retry of an unconfirmed move asked for a different level than it sent (`level_locked`).',
    ),
    502: error(
      'The Hub could not be reached or the sign-in is gone (`hub_offline`, nothing moved), or its answer to the move was lost (`move_unconfirmed`): the session then takes no messages until Finalize on Hub runs again.',
    ),
  },
});
