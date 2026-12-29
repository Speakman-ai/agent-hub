import express from 'express';
import Database from 'better-sqlite3';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { userCanReadSession, handle } = vi.hoisted(() => ({
  userCanReadSession: vi.fn(),
  handle: { db: null as unknown },
}));
vi.mock('../session-ownership.js', () => ({ userCanReadSession }));
vi.mock('../db.js', () => ({ getDb: () => handle.db }));

import createRoutes from './finalize-landing-waits.js';

const app = express().use(createRoutes());
const get = (sessionId: string, messageId: string) =>
  supertest(app).get(`/api/sessions/${sessionId}/finalize/landing-waits/${messageId}`);

let readable: string[];

beforeEach(() => {
  const db = new Database(':memory:');
  handle.db = db;
  db.exec(`
    CREATE TABLE sessions (id TEXT, name TEXT, agent_id TEXT, deleted_at TEXT);
    CREATE TABLE finalize_runs (id TEXT, session_id TEXT);
    CREATE TABLE messages (id TEXT, session_id TEXT, metadata TEXT);
    INSERT INTO sessions VALUES ('me', 'Mine', 'dev', NULL), ('a', 'Add limits', 'dev', NULL),
      ('b', 'Private work', 'dev', NULL), ('c', 'Old work', 'dev', '2026-12-28');
    INSERT INTO finalize_runs VALUES ('run-a', 'a'), ('run-b', 'b'), ('run-c', 'c');
  `);
  const add = db.prepare('INSERT INTO messages VALUES (?, ?, ?)');
  const aheadRunIds = ['run-a', 'run-b', 'run-c', 'run-gone'];
  add.run('wait', 'me', JSON.stringify({ kind: 'finalize_landing_wait', runId: 'r', aheadRunIds }));
  add.run('other', 'me', JSON.stringify({ kind: 'finalize_run_started', runId: 'r' }));
  readable = ['me', 'a', 'c'];
  userCanReadSession.mockImplementation((_req, id: string) => readable.includes(id));
});

describe('GET /api/sessions/:sessionId/finalize/landing-waits/:messageId', () => {
  it('names the runs ahead the caller may read and only counts the rest', async () => {
    const res = await get('me', 'wait').expect(200);
    expect(res.body).toEqual({
      runs: [
        { name: 'Add limits', session: { id: 'a', agentId: 'dev' } },
        { name: 'Old work', session: null },
      ],
      hidden: 2,
    });
    expect(JSON.stringify(res.body)).not.toContain('Private');
  });

  it('refuses a session the caller may not read, and messages that are no wait of it', async () => {
    await get('me', 'other').expect(404);
    await get('a', 'wait').expect(404);
    readable = ['a'];
    await get('me', 'wait').expect(404);
  });
});
