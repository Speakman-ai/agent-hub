/**
 * GET /api/sessions/:sessionId/board-progress: the Code mode editor's epic
 * view, built from a real board through the live app.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type supertest from 'supertest';
import { getDb } from '../db.js';
import { createAgent, createCard, createProject, createSession, getRequest } from './helpers.js';
import { SessionBoardProgressComponent } from '../routes/sessions.openapi.js';
import { BOARD_PROGRESS_MAX_CARDS, boardProgressColumnState } from '../session-board-progress.js';

let request: supertest.Agent;
let projectId: string;
let agentId: string;
let columns: Record<string, string>;

async function post(path: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await request.post(`/api/projects/${projectId}${path}`).send(body);
  expect(res.status).toBeLessThan(300);
  return res.body as { id: string };
}

function link(cardId: string, sessionId: string): void {
  getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(sessionId, cardId);
}

beforeAll(async () => {
  request = await getRequest();
  projectId = (await createProject()).id as string;
  agentId = (await createAgent({ projectId })).id as string;
  const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
  columns = Object.fromEntries(
    (board.body.columns as Array<{ id: string; name: string }>).map((c) => [c.name, c.id]),
  );
});

describe('boardProgressColumnState', () => {
  it('classifies the default columns', () => {
    expect(boardProgressColumnState('To Do')).toBe('not_started');
    expect(boardProgressColumnState('In Progress')).toBe('in_progress');
    expect(boardProgressColumnState('Review')).toBe('review');
    expect(boardProgressColumnState('Done')).toBe('done');
    expect(boardProgressColumnState('Cancelled')).toBe('cancelled');
  });
});

describe('GET /api/sessions/:sessionId/board-progress', () => {
  it("returns the session card's epic with phases in order, the current phase and blocked cards", async () => {
    const epic = await post('/board/epics', { name: 'Editor epic' });
    const p1 = await post('/board/phases', { epicId: epic.id, name: 'Phase 1' });
    const p2 = await post('/board/phases', { epicId: epic.id, name: 'Phase 2' });
    const late = await createCard(projectId, {
      title: 'Later work',
      epicId: epic.id,
      phaseId: p2.id,
      columnId: columns['To Do'],
    });
    await createCard(projectId, {
      title: 'Shipped',
      epicId: epic.id,
      phaseId: p1.id,
      columnId: columns.Done,
    });
    const mine = await createCard(projectId, {
      title: 'My card',
      epicId: epic.id,
      phaseId: p2.id,
      columnId: columns['In Progress'],
    });
    await request
      .post(`/api/projects/${projectId}/board/cards/${late.id}/blockers`)
      .send({ blockedByCardId: mine.id })
      .expect(201);
    const session = await createSession({ agentId });
    link(mine.id as string, session.id as string);

    const res = await request.get(`/api/sessions/${session.id}/board-progress`).expect(200);
    expect(SessionBoardProgressComponent.safeParse(res.body).success).toBe(true);
    expect(res.body.epic).toMatchObject({ id: epic.id, name: 'Editor epic' });
    expect(res.body.sessionCardId).toBe(mine.id);
    expect(res.body.phases).toEqual([
      { id: p1.id, name: 'Phase 1', current: false, done: 1, total: 1 },
      { id: p2.id, name: 'Phase 2', current: true, done: 0, total: 2 },
    ]);
    expect(res.body.epic).toMatchObject({ done: 1, total: 3 });
    expect(res.body.cards.map((c: { title: string }) => c.title)).toEqual([
      'Shipped',
      'Later work',
      'My card',
    ]);
    const byTitle = Object.fromEntries(
      (res.body.cards as Array<{ title: string }>).map((c) => [c.title, c]),
    );
    expect(byTitle['Later work']).toMatchObject({ blocked: true, columnState: 'not_started' });
    expect(byTitle['My card']).toMatchObject({ blocked: false, columnState: 'in_progress' });
    expect(byTitle.Shipped).toMatchObject({ column: 'Done', columnState: 'done' });
  });

  it('counts and marks progress from every card when the list is trimmed, keeping the session card', async () => {
    const epic = await post('/board/epics', { name: 'Big epic' });
    const p1 = await post('/board/phases', { epicId: epic.id, name: 'Done phase' });
    const p2 = await post('/board/phases', { epicId: epic.id, name: 'Working phase' });
    const board = getDb()
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(projectId) as { id: string };
    const insert = getDb().prepare(
      `INSERT INTO kanban_cards (id, column_id, board_id, title, priority, position, epic_id, phase_id)
       VALUES (?, ?, ?, ?, 'medium', ?, ?, ?)`,
    );
    getDb().transaction(() => {
      for (let i = 0; i < BOARD_PROGRESS_MAX_CARDS; i++) {
        insert.run(`big-done-${i}`, columns.Done, board.id, `Done ${i}`, i, epic.id, p1.id);
      }
    })();
    const mine = await createCard(projectId, {
      title: 'Still working',
      epicId: epic.id,
      phaseId: p2.id,
      columnId: columns['In Progress'],
    });
    const session = await createSession({ agentId });
    link(mine.id as string, session.id as string);

    const res = await request.get(`/api/sessions/${session.id}/board-progress`).expect(200);
    expect(SessionBoardProgressComponent.safeParse(res.body).success).toBe(true);
    expect(res.body.truncated).toBe(true);
    expect(res.body.cards).toHaveLength(BOARD_PROGRESS_MAX_CARDS);
    expect(res.body.cards.map((c: { id: string }) => c.id)).toContain(mine.id);
    expect(res.body.epic).toMatchObject({
      done: BOARD_PROGRESS_MAX_CARDS,
      total: BOARD_PROGRESS_MAX_CARDS + 1,
    });
    expect(res.body.phases).toEqual([
      { id: p1.id, name: 'Done phase', current: false, done: 300, total: 300 },
      { id: p2.id, name: 'Working phase', current: true, done: 0, total: 1 },
    ]);
  });

  it("lists the owner's open cards when the session has no epic", async () => {
    const session = await createSession({ agentId });
    const owner = 'user-progress-owner';
    getDb()
      .prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?')
      .run(owner, session.id as string);
    const open = await createCard(projectId, { title: 'Open one', columnId: columns['To Do'] });
    const done = await createCard(projectId, { title: 'Closed one', columnId: columns.Done });
    await createCard(projectId, { title: 'Someone else', columnId: columns['To Do'] });
    for (const c of [open, done]) {
      getDb()
        .prepare('UPDATE kanban_cards SET assigned_user_id = ? WHERE id = ?')
        .run(owner, c.id as string);
    }

    const res = await request.get(`/api/sessions/${session.id}/board-progress`).expect(200);
    expect(SessionBoardProgressComponent.safeParse(res.body).success).toBe(true);
    expect(res.body.epic).toBeNull();
    expect(res.body.phases).toEqual([]);
    expect(res.body.cards.map((c: { title: string }) => c.title)).toEqual(['Open one']);
  });

  it('404s for an unknown session', async () => {
    await request.get('/api/sessions/no-such-session/board-progress').expect(404);
  });
});
