/**
 * An epic manager records that a card or a phase waits on a person's decision,
 * so the server stops offering it until someone answers in the manager's chat.
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { readSessionIdHeader } from '../kanban-caller-session.js';
import { getEpicManager } from '../epic-manager.js';
import type { EpicManagerHoldRow } from '../epic-manager-holds.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import type {
  KanbanBoardRow,
  KanbanCardRow,
  KanbanEpicRow,
  KanbanPhaseRow,
  RouteDeps,
} from '../types.js';

const CreateEpicHoldRequest = registerComponent(
  'CreateEpicHoldRequest',
  z
    .object({
      cardId: z.string().min(1).optional(),
      phaseId: z.string().min(1).optional(),
      question: z.string().trim().min(1).max(2_000).openapi({
        description: 'What the person has to decide.',
      }),
    })
    .strict()
    .refine((b) => Boolean(b.cardId) !== Boolean(b.phaseId), {
      message: 'Send exactly one of cardId and phaseId',
    })
    .openapi({ description: 'Hold one card, or every card of one phase.' }),
);

const EpicHold = registerComponent(
  'EpicHold',
  z
    .object({
      id: z.string(),
      epicId: z.string(),
      cardId: z.string().nullable(),
      phaseId: z.string().nullable(),
      question: z.string().nullable().openapi({
        description: "Null when the hold comes from the manager's unanswered ask picker.",
      }),
      createdAt: z.number().openapi({ description: 'Epoch milliseconds.' }),
    })
    .openapi({
      description:
        "Something the epic's manager waits on a person to decide. With neither cardId nor phaseId it is the manager's open ask picker itself.",
    }),
);

const HoldError = registerComponent('EpicHoldError', z.object({ error: z.string() }));

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({ description, content: json(HoldError) });
const epicParams = z.object({ projectId: z.string(), epicId: z.string() });
const HOLDS_PATH = '/api/projects/{projectId}/board/epics/{epicId}/holds';

registerPath({
  method: 'get',
  path: HOLDS_PATH,
  tags: ['Board'],
  summary: "List what an epic's manager waits on a person to decide",
  request: { params: epicParams },
  responses: {
    200: { description: 'Open holds, oldest first.', content: json(z.array(EpicHold)) },
    404: errorResponse('Epic not found.'),
  },
});

registerPath({
  method: 'post',
  path: HOLDS_PATH,
  tags: ['Board'],
  summary: 'Hold a card or phase until a person decides',
  description:
    "The server stops offering the held cards to the epic manager as ready to start, and does not count the skipped offers against them. The hold ends when a person sends a message (or answers a picker) in the manager session, when a worker starts on the held card, when the epic is paused, or with DELETE. It does not refuse a start. The caller must name the epic's manager session in `X-Agent-Hub-Session-Id` and own it.",
  request: { params: epicParams, body: { content: json(CreateEpicHoldRequest) } },
  responses: {
    201: { description: 'Hold recorded.', content: json(EpicHold) },
    400: errorResponse('Invalid body.'),
    403: errorResponse("The caller is not the epic's manager session."),
    404: errorResponse('Epic, card or phase not found.'),
    409: errorResponse('The epic has no live manager.'),
  },
});

registerPath({
  method: 'delete',
  path: `${HOLDS_PATH}/{holdId}`,
  tags: ['Board'],
  summary: 'Release a hold',
  description:
    "Held cards are offered again on the next readiness check. Allowed for a person, and for the epic's manager session; other agent sessions are refused.",
  request: { params: epicParams.extend({ holdId: z.string() }) },
  responses: {
    200: { description: 'Released.', content: json(z.object({ ok: z.literal(true) })) },
    403: errorResponse("The calling session is not the epic's manager."),
    404: errorResponse('Epic or hold not found.'),
  },
});

function toHold(row: EpicManagerHoldRow): z.infer<typeof EpicHold> {
  return {
    id: row.id,
    epicId: row.epic_id,
    cardId: row.card_id,
    phaseId: row.phase_id,
    question: row.question,
    createdAt: row.created_at,
  };
}

export default function createEpicManagerHoldRoutes(deps: Pick<RouteDeps, 'stmts'>): Router {
  const { stmts } = deps;
  const router = Router();

  const loadEpic = (req: Request): KanbanEpicRow | null => {
    const board = stmts.getKanbanBoard.get(req.params.projectId) as KanbanBoardRow | undefined;
    const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
    return board && epic && epic.board_id === board.id ? epic : null;
  };

  const callerIsManager = (req: Request, epic: KanbanEpicRow, caller: string | null): boolean =>
    !!caller &&
    caller === epic.manager_session_id &&
    userOwnsSession(req as AuthenticatedRequest, caller);

  router.get(
    '/api/projects/:projectId/board/epics/:epicId/holds',
    (req: Request, res: Response) => {
      const epic = loadEpic(req);
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      return res.json((getEpicManager()?.openHolds(epic.id) ?? []).map(toHold));
    },
  );

  router.post(
    '/api/projects/:projectId/board/epics/:epicId/holds',
    (req: Request, res: Response) => {
      const parsed = CreateEpicHoldRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid body' });
      }
      const epic = loadEpic(req);
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      if (!callerIsManager(req, epic, readSessionIdHeader(req))) {
        return res.status(403).json({ error: "Only the epic's manager session can hold its work" });
      }
      const { cardId, phaseId, question } = parsed.data;
      const target = cardId
        ? (stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined)
        : (stmts.getKanbanPhase.get(phaseId) as KanbanPhaseRow | undefined);
      if (target?.epic_id !== epic.id) {
        return res
          .status(404)
          .json({ error: `${cardId ? 'Card' : 'Phase'} not found on this epic` });
      }
      const row = getEpicManager()?.hold(epic.id, { cardId, phaseId }, question);
      if (!row) return res.status(409).json({ error: 'The epic has no live manager' });
      return res.status(201).json(toHold(row));
    },
  );

  router.delete(
    '/api/projects/:projectId/board/epics/:epicId/holds/:holdId',
    (req: Request, res: Response) => {
      const epic = loadEpic(req);
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      const caller = readSessionIdHeader(req);
      if (caller && !callerIsManager(req, epic, caller)) {
        return res.status(403).json({ error: "The calling session is not the epic's manager" });
      }
      if (!getEpicManager()?.releaseHold(epic.id, String(req.params.holdId))) {
        return res.status(404).json({ error: 'Hold not found' });
      }
      return res.json({ ok: true });
    },
  );

  return router;
}
