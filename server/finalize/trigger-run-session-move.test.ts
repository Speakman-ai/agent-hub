/**
 * Finalize kickoff that waited on the session worktree lock while a session
 * move held it must not run on the moved session.
 */
import '../test/setup.js';
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';
import { getStmts } from '../db.js';
import type { KanbanCardRow, Project, RouteDeps, SessionRow } from '../types.js';
import {
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { startFinalizeRunBackground } from './trigger-run.js';

const stmts = getStmts();

describe('Finalize kickoff behind a session move', () => {
  it('refuses when the session moved to a machine while it waited for the worktree', async () => {
    const id = uuidv4();
    stmts.createSession.run(id, 'agent-dev', 'Hub work', 'claude-code', 'sonnet', 1, 0, 1);
    stmts.updateSessionWorktreePath.run('/tmp/hub-clone', 'agent-hub/dev/s', id);
    expect(tryAcquireSessionWorktreeLock(id, 'session-move')).toBe(true);

    const pending = startFinalizeRunBackground(
      { stmts, broadcast: () => {} } as unknown as RouteDeps,
      {
        project: { id: 'p', name: 'P', agents: [] } as unknown as Project,
        card: { id: 'card-1' } as KanbanCardRow,
        session: stmts.getSession.get(id) as SessionRow,
      },
    );
    // The move flips the row and removes the Hub clone, then releases.
    stmts.setSessionDesktopRunner.run('machine-1', 'Laptop', id);
    stmts.updateSessionWorktreePath.run(null, null, id);
    releaseSessionWorktreeLock(id, 'session-move');

    await expect(pending).resolves.toMatchObject({ ok: false, error: 'session_moved' });
    expect(getSessionWorktreeLockOwner(id)).toBeNull();
  });
});
