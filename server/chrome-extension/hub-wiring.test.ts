import Database from 'better-sqlite3';
import { endedChromeSessions, listChromeSessions } from './hub-wiring.js';

function db() {
  const d = new Database(':memory:');
  d.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, agent_id TEXT, name TEXT, owner_user_id TEXT,
    deleted_at TEXT, discarded_at TEXT, updated_at TEXT)`);
  const ins = d.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)');
  ins.run('a1', 'dev', 'Fix login', 'ana', null, null, '2026-01-02');
  ins.run('a2', 'dev', 'Older', 'ana', null, null, '2026-01-01');
  ins.run('a3', 'dev', 'Archived', 'ana', '2026-01-03', null, '2026-01-03');
  ins.run('b1', 'dev', 'Bob work', 'bob', null, null, '2026-01-04');
  return d;
}

const agentOf = () => ({ name: 'Dev', projectId: 'p1' });

describe('chrome session lookups', () => {
  it("lists only the user's open sessions, newest first", () => {
    expect(listChromeSessions(db(), 'ana', agentOf)).toEqual([
      { id: 'a1', name: 'Fix login', agentName: 'Dev', projectId: 'p1' },
      { id: 'a2', name: 'Older', agentName: 'Dev', projectId: 'p1' },
    ]);
  });

  it("names archived, missing and other users' sessions as ended", () => {
    expect(endedChromeSessions(db(), 'ana', ['a1', 'a3', 'b1', 'zz'])).toEqual(['a3', 'b1', 'zz']);
  });
});
