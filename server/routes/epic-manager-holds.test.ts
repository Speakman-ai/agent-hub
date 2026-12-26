/** The holds API against real SQLite and a real EpicManager. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from '../db.js';
import { EpicManager, setEpicManager } from '../epic-manager.js';
import { getOrCreateBoard } from './board.js';
import createRoutes from './epic-manager-holds.js';

const access = vi.hoisted(() => ({ owns: true }));
vi.mock('../session-ownership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-ownership.js')>()),
  userOwnsSession: () => access.owns,
}));

const app = express();
app.use(express.json());
app.use(createRoutes({ stmts: getStmts() }));
const request = supertest(app);

let projectId: string;
let epicId: string;
let managerId: string;
let cardId: string;
let phaseId: string;
let url: string;

function seedEpic(boardId: string): string {
  const id = uuidv4();
  getStmts().createKanbanEpic.run(id, boardId, 'Epic', '', '#3366ff', 0, null);
  return id;
}

function seedCard(boardId: string, columnId: string, epic: string): string {
  const id = uuidv4();
  getDb()
    .prepare(
      "INSERT INTO kanban_cards (id, column_id, board_id, title, position, epic_id) VALUES (?, ?, ?, 'Card', 0, ?)",
    )
    .run(id, columnId, boardId, epic);
  return id;
}

let boardId: string;
let columnId: string;

beforeEach(() => {
  access.owns = true;
  const stmts = getStmts();
  projectId = `proj-${uuidv4()}`;
  const { board, columns } = getOrCreateBoard(stmts, projectId);
  boardId = board.id;
  columnId = columns[0].id;
  epicId = seedEpic(boardId);
  cardId = seedCard(boardId, columnId, epicId);
  phaseId = uuidv4();
  getDb()
    .prepare(
      "INSERT INTO kanban_phases (id, epic_id, board_id, name, position) VALUES (?, ?, ?, 'P', 0)",
    )
    .run(phaseId, epicId, boardId);
  managerId = uuidv4();
  stmts.createSession.run(managerId, 'lead-1', 'Manager', 'claude-code', 'm', 0, 0, 1);
  stmts.updateSessionMode.run('orchestrate', managerId);
  stmts.setEpicManagerSession.run(managerId, epicId);
  url = `/api/projects/${projectId}/board/epics/${epicId}/holds`;
  setEpicManager(
    new EpicManager({
      stmts,
      db: getDb(),
      setSessionOwner: vi.fn(),
      cancelAutoStarts: vi.fn(),
      dispatchChat: vi.fn(),
      isSessionBusy: () => false,
      persistSystemMessage: vi.fn(),
      broadcast: vi.fn(),
    }),
  );
});

const post = (body: object, caller: string | null = managerId) => {
  const req = request.post(url);
  return (caller ? req.set('X-Agent-Hub-Session-Id', caller) : req).send(body);
};

describe('epic manager holds', () => {
  it('records, lists and releases a hold', async () => {
    const created = await post({ phaseId, question: 'Build phase 5?' }).expect(201);
    expect(created.body).toMatchObject({
      epicId,
      phaseId,
      cardId: null,
      question: 'Build phase 5?',
    });
    expect((await request.get(url).expect(200)).body).toEqual([created.body]);
    // A person (no session header) may release it.
    await request.delete(`${url}/${created.body.id}`).expect(200);
    expect((await request.get(url).expect(200)).body).toEqual([]);
    await request.delete(`${url}/${created.body.id}`).expect(404);
  });

  it('needs exactly one target and a question', async () => {
    await post({ question: 'q' }).expect(400);
    await post({ cardId, phaseId, question: 'q' }).expect(400);
    await post({ cardId, question: '  ' }).expect(400);
  });

  it("only the epic's own manager session may hold, or release as a session", async () => {
    await post({ cardId, question: 'q' }, null).expect(403);
    await post({ cardId, question: 'q' }, 'some-worker').expect(403);
    const { body } = await post({ cardId, question: 'q' }).expect(201);
    await request
      .delete(`${url}/${body.id}`)
      .set('X-Agent-Hub-Session-Id', 'some-worker')
      .expect(403);
    access.owns = false;
    await post({ cardId, question: 'q' }).expect(403);
  });

  it('refuses a card or phase of another epic, and an epic of another project', async () => {
    const foreign = seedCard(boardId, columnId, seedEpic(boardId));
    await post({ cardId: foreign, question: 'q' }).expect(404);
    await post({ phaseId: 'nope', question: 'q' }).expect(404);
    await request.get(`/api/projects/other/board/epics/${epicId}/holds`).expect(404);
  });

  it('refuses a hold when the manager session is archived', async () => {
    getDb().prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?").run(managerId);
    await post({ cardId, question: 'q' }).expect(409);
  });
});
