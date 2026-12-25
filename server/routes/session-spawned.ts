/**
 * GET /api/sessions/:sessionId/spawned — worker sessions started from an
 * Orchestrate parent. The right rail reads this; the left session list does not.
 */
import { Router, type Request, type Response } from 'express';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import { getHubChannelBySession } from '../hub-channels-store.js';
import { listChannelRelaySessionIds } from '../hub-relay-store.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { isInternalSystemProject } from '../../shared/utils/hub.js';

const SpawnedSessionSchema = registerComponent(
  'SpawnedSession',
  z
    .object({
      id: z.string(),
      name: z.string(),
      agent_id: z.string(),
      relay_parent_session_id: z.string().optional().openapi({
        description:
          'Set on a project session that reports to this hub channel without being its worker.',
      }),
      state: z.string(),
      updated_at: z.string(),
      finalize_status: z.string().nullable(),
      finalize_phase: z.string().nullable(),
      needs_input: z.string().nullable(),
      needs_input_at: z.number().nullable(),
      has_active_poller: z.boolean(),
      poller_next_run_at: z.string().nullable(),
      has_running_workers: z.boolean(),
      last_turn_error: z.string().nullable(),
    })
    .openapi({ description: 'A Hub session started from an Orchestrate parent.' }),
);

const SpawnedArchivedSessionSchema = registerComponent(
  'SpawnedArchivedSession',
  z
    .object({
      id: z.string(),
      name: z.string(),
      agent_id: z.string(),
      deleted_at: z.string(),
    })
    .openapi({
      description: 'A soft-deleted Orchestrate worker still inside the recovery window.',
    }),
);

const GetSpawnedSessionsResponse = registerComponent(
  'GetSpawnedSessionsResponse',
  z.object({
    parent: z.object({
      id: z.string(),
      name: z.string(),
      agent_id: z.string(),
      up: z.object({ id: z.string(), name: z.string(), agent_id: z.string() }).nullable().openapi({
        description:
          'When this chat is itself a worker that was switched to Orchestrate, the Orchestrate chat that started it, so the rail can link back up. Null otherwise.',
      }),
    }),
    sessions: z.array(SpawnedSessionSchema),
    archived: z.array(SpawnedArchivedSessionSchema),
  }),
);

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/spawned',
  tags: ['Sessions'],
  summary: 'List sessions spawned from an Orchestrate chat',
  description:
    'Owner-only. Returns worker sessions whose `spawned_from_session_id` is this session, newest first, plus soft-deleted workers still inside the 24-hour recovery window. Live rows are omitted from the agent session list. For a hub channel session it also returns the live project sessions that report to that channel and whose project the caller can still see, marked with `relay_parent_session_id`; those stay in their own agent session list.',
  request: { params: z.object({ sessionId: z.string() }) },
  responses: {
    200: {
      description: 'Parent summary and its spawned sessions.',
      content: { 'application/json': { schema: GetSpawnedSessionsResponse } },
    },
    404: {
      description: 'Session not found, or the caller does not own it.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
  },
});

export default function createSessionSpawnedRoutes(
  deps: Pick<RouteDeps, 'stmts' | 'findAgent'>,
): Router {
  const router = Router();
  const { stmts, findAgent } = deps;

  // A worker switched to Orchestrate lists its own workers; this is the way
  // back to the chat that started it.
  const upLink = (req: AuthenticatedRequest, parent: SessionRow) => {
    const upId = parent.spawned_from_session_id;
    if (!upId || !userOwnsSession(req, upId)) return null;
    const up = stmts.getSession.get(upId) as SessionRow | undefined;
    if (!up || up.deleted_at) return null;
    return { id: up.id, name: up.name || 'New session', agent_id: up.agent_id };
  };

  router.get('/api/sessions/:sessionId/spawned', (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const parent = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!parent || parent.deleted_at) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const project = findAgent(parent.agent_id)?.project ?? null;
    const rows = stmts.getSpawnedSessions.all(sessionId) as SessionRow[];
    // A hub channel also shows the project sessions that report to it. Those
    // are ordinary project sessions, not workers: only the channel's views
    // list them here.
    // Owning the channel is not enough for those: the caller must still be
    // able to see the session's project, as the relay requires for its reports.
    const relayed = new Map<string, Project>();
    const channel = getHubChannelBySession(sessionId);
    if (channel) {
      const caller = resolveVisibilityCaller(req);
      for (const id of listChannelRelaySessionIds(channel.id)) {
        if (rows.some((row) => row.id === id)) continue;
        const row = stmts.getSession.get(id) as SessionRow | undefined;
        if (!row || row.deleted_at || row.owner_user_id !== parent.owner_user_id) continue;
        const rowProject = findAgent(row.agent_id)?.project ?? null;
        if (!rowProject || isInternalSystemProject(rowProject)) continue;
        if (!canViewProject(rowProject, caller)) continue;
        rows.push(row);
        relayed.set(id, rowProject);
      }
    }
    const archived = stmts.getArchivedSpawnedSessions.all(sessionId) as SessionRow[];
    res.json({
      parent: {
        id: parent.id,
        name: parent.name,
        agent_id: parent.agent_id,
        up: upLink(req as AuthenticatedRequest, parent),
      },
      sessions: rows.map((row) => {
        const enriched = enrichSessionForClient(row, stmts, relayed.get(row.id) ?? project);
        return {
          ...(relayed.has(row.id) ? { relay_parent_session_id: sessionId } : {}),
          id: enriched.id,
          name: enriched.name,
          agent_id: enriched.agent_id,
          state: enriched.state,
          updated_at: enriched.updated_at,
          finalize_status: enriched.finalize_status ?? null,
          finalize_phase: enriched.finalize_phase ?? null,
          needs_input: enriched.needs_input ?? null,
          needs_input_at: enriched.needs_input_at ?? null,
          has_active_poller: enriched.has_active_poller,
          poller_next_run_at: enriched.poller_next_run_at,
          has_running_workers: enriched.has_running_workers,
          last_turn_error: enriched.last_turn_error ?? null,
        };
      }),
      archived: archived.map((row) => ({
        id: row.id,
        name: row.name || 'New session',
        agent_id: row.agent_id,
        deleted_at: row.deleted_at || '',
      })),
    });
  });

  return router;
}
