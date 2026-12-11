/**
 * Zod schemas + OpenAPI registration for `server/routes/local-session-import.ts`.
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

const ErrorResponse = registerComponent(
  'LocalSessionImportError',
  z.object({ error: z.string(), message: z.string().optional() }),
);

const LocalSessionImportResult = registerComponent(
  'LocalSessionImportResult',
  z
    .object({
      sessionId: z.string().openapi({ description: 'The session id on this Hub.' }),
      agentId: z.string().nullable(),
      alreadyMoved: z
        .boolean()
        .openapi({ description: 'True when an earlier request already moved the session.' }),
      branch: z.string().nullable().openapi({ description: 'The branch the Hub checked out.' }),
      headSha: z.string().nullable().openapi({
        description: 'The commit the machine pushed; the desktop keeps a worktree past it.',
      }),
      relinked: z.array(z.string()).openapi({ description: 'Cards now linked to the session.' }),
      relinkFailed: z
        .array(z.object({ cardId: z.string(), reason: z.string() }))
        .openapi({ description: 'Cards left as they were; also listed in the session stream.' }),
    })
    .openapi({ description: 'The session moved to this Hub and Finalize started on it.' }),
);

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponse } },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/sessions/import-local',
  tags: ['Projects'],
  summary: "Move a desktop app's Local session to this Hub and finalize it here",
  description:
    "Called by the desktop app when its owner presses Finalize on a Local session of a project linked to this Hub. The body is a transfer bundle holding only that session (row, roster, messages, tool-call events) under the bundle id `local-session-<localSessionId>`, so the Hub session id is fixed per Local session and a retry never makes a copy. Any project member may move their own session; the session belongs to the caller. It is imported as a session that ran on the caller's machine, then handed off as a desktop-run session: the machine pushes its branch, the Hub checks it out, flips the row to Hub-run and starts Finalize at the session's automation level. A failure before the flip removes what the import wrote. After the flip, the listed cards (created by the session's agent on this board) are linked to the session; cards that could not be linked are returned and noted in the session stream.",
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      localSessionId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
      runnerMachineId: z
        .string()
        .regex(/^[A-Za-z0-9._:-]{1,128}$/)
        .openapi({ description: "The caller's desktop machine the session ran on." }),
      runnerMachineName: z.string().max(255).optional(),
      cardIds: z.string().optional().openapi({
        description: 'Comma-separated card ids to link to the session after the move.',
      }),
      mode: z.enum(['full', 'checks', 'review']).optional(),
    }),
    body: {
      required: true,
      content: {
        'application/x-ndjson': {
          schema: z.string().openapi({ description: 'A single-session transfer bundle.' }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Moved (or already moved by an earlier request).',
      content: { 'application/json': { schema: LocalSessionImportResult } },
    },
    400: error('Bad query, a bundle with anything but the one session, or no git host.'),
    401: error('Not signed in as a person.'),
    404: error('Project not found.'),
    409: error(
      'Unknown or offline machine, a desktop app too old to hand off, a move already running, or the hand-off failed (`handoff_failed`, with the reason). Nothing stays on the Hub.',
    ),
    415: error('Body is not application/x-ndjson.'),
    500: error('The import or hand-off failed on this Hub. Nothing stays on the Hub.'),
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/sessions/import-local/{localSessionId}',
  tags: ['Projects'],
  summary: "Where a desktop Local session's move to this Hub stands",
  description:
    "Read in one step from the move's claim, the import record and the session row. `none`: nothing of the move is on this Hub (the desktop may let the session take turns again). `in_progress`: a request is importing or handing it off now. `unsettled`: an import or a desktop-run row was left by a move that stopped; the next move request finishes or restarts it. `moved`: the Hub took the session over. `other_owner`: the id belongs to someone else's or a deleted session.",
  request: { params: z.object({ projectId: z.string(), localSessionId: z.string() }) },
  responses: {
    200: {
      description: 'The state.',
      content: {
        'application/json': {
          schema: z.object({
            sessionId: z.string(),
            state: z.enum(['none', 'in_progress', 'unsettled', 'moved', 'other_owner']),
          }),
        },
      },
    },
    400: error('Bad localSessionId.'),
    401: error('Not signed in as a person.'),
    404: error('Project not found.'),
  },
});
