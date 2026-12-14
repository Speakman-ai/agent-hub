import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getDb, getStmts, initDb } from './db.js';
import { reconcileOrphanedTasks } from './orphaned-tasks.js';
import { MAX_RESUME_ATTEMPTS } from './resume-attempts.js';
import {
  consumeSessionTermination,
  markServerShutdownTermination,
  markSessionTermination,
  resolveChatTerminationOnClose,
  settleActiveTaskOnClose,
} from './process-termination.js';
import type { SessionRow } from './types.js';

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'ah-shutdown-resume-'));
  initDb(dataDir);
  consumeSessionTermination('s1');
});
afterEach(() => {
  getDb().close();
  rmSync(dataDir, { recursive: true, force: true });
});

function startTurn() {
  const stmts = getStmts();
  if (!stmts.getSession.get('s1')) {
    stmts.createSession.run('s1', 'agent', 'Session', 'claude-code', 'opus', 1, 0, 1);
  }
  stmts.insertActiveTask.run('s1', 'msg', 'agent', null, 'Explain the bug', 'claude-code', 'opus');
  stmts.appendActiveTaskOutput.run('Partial answer so far', 's1');
  return stmts;
}

/** The order the chat close handler runs: settle the row, then resolve the reason. */
function closeTurn(code: number | null, signal: NodeJS.Signals | null) {
  const stmts = getStmts();
  settleActiveTaskOnClose(stmts, 's1', code, signal);
  return resolveChatTerminationOnClose('s1', code, signal);
}

function boot() {
  const saveErrorMessage = vi.fn(() => 'err');
  const resumes = reconcileOrphanedTasks({
    stmts: getStmts(),
    saveErrorMessage,
    listKilledShells: () => [],
  });
  return { resumes, saveErrorMessage };
}

describe('turn interrupted by a graceful Hub shutdown', () => {
  it('is resumed by boot reconcile', () => {
    const stmts = startTurn();
    expect(markServerShutdownTermination('s1')).toBe(true);
    expect(closeTurn(null, 'SIGTERM')?.reason).toBe('server_shutdown');

    const { resumes } = boot();
    expect(resumes).toEqual([
      { sessionId: 's1', agentId: 'agent', content: expect.stringContaining('Explain the bug') },
    ]);
    // The close handler already saved the partial as a message.
    const notice = stmts.getMessages.all('s1') as Array<{ content: string }>;
    expect(notice.some((m) => m.content.includes('Partial answer so far'))).toBe(false);
    expect((stmts.getSession.get('s1') as SessionRow).resume_attempts).toBe(1);
  });

  it('stays under the resume-attempt cap', () => {
    for (let i = 0; i < MAX_RESUME_ATTEMPTS; i++) {
      startTurn();
      markServerShutdownTermination('s1');
      closeTurn(null, 'SIGTERM');
      expect(boot().resumes).toHaveLength(1);
    }
    startTurn();
    markServerShutdownTermination('s1');
    closeTurn(null, 'SIGTERM');
    const { resumes, saveErrorMessage } = boot();
    expect(resumes).toEqual([]);
    expect(saveErrorMessage).toHaveBeenCalledOnce();
  });

  it('does not resume a turn the user cancelled', () => {
    startTurn();
    markSessionTermination('s1', 'user_cancel');
    expect(closeTurn(null, 'SIGTERM')?.reason).toBe('user_cancel');
    expect(boot().resumes).toEqual([]);
  });

  it('does not resume a user Stop that the shutdown raced', () => {
    startTurn();
    markSessionTermination('s1', 'user_cancel');
    expect(markServerShutdownTermination('s1')).toBe(false);
    expect(closeTurn(null, 'SIGTERM')?.reason).toBe('user_cancel');
    expect(boot().resumes).toEqual([]);
  });

  it('does not resume a turn that finished on its own during shutdown', () => {
    startTurn();
    markServerShutdownTermination('s1');
    expect(closeTurn(0, null)).toBeNull();
    expect(boot().resumes).toEqual([]);
  });
});
