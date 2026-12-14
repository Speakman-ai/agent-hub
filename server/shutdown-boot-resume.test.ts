import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getDb, getStmts, initDb } from './db.js';
import { reconcileOrphanedTasks } from './orphaned-tasks.js';
import { MAX_RESUME_ATTEMPTS } from './resume-attempts.js';
import {
  consumeSessionTermination,
  finalizeChatRunAfterTermination,
  isTurnCompletingEvent,
  markServerShutdownTermination,
  markSessionTermination,
  resolveChatTerminationOnClose,
  settleActiveTaskOnClose,
} from './process-termination.js';
import { createStreamParser } from './stream-parser.js';
import type { SessionRow } from './types.js';

/** Whether the chat handler would mark the turn finished after these Claude frames. */
function turnCompletedAfter(frames: Array<Record<string, unknown>>): boolean {
  const parser = createStreamParser('claude-code');
  const events = frames.flatMap((f) => parser.feed(`${JSON.stringify(f)}\n`));
  events.push(...parser.flush());
  expect(events.some((e) => e.type === 'result')).toBe(true);
  return events.some(isTurnCompletingEvent);
}

const resultFrame = (parentToolUseId?: string) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
});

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

/**
 * The order the chat close handler runs: settle the row, resolve the reason,
 * then save the partial under the turn's message id when it was a termination.
 * `turnCompleted` is whether the engine sent its final `result` event.
 */
function closeTurn(code: number | null, signal: NodeJS.Signals | null, turnCompleted = false) {
  const stmts = getStmts();
  settleActiveTaskOnClose(stmts, 's1', turnCompleted);
  const termination = resolveChatTerminationOnClose('s1', code, signal, { turnCompleted });
  if (termination) {
    finalizeChatRunAfterTermination({
      stmts,
      broadcast: vi.fn(),
      sessionId: 's1',
      assistantMsgId: 'msg',
      engine: 'claude-code',
      model: 'opus',
      agentId: 'agent',
      agentName: 'Dev',
      assembled: 'Partial answer so far',
    });
  }
  return termination;
}

function assistantMessages(): string[] {
  return (getStmts().getMessages.all('s1') as Array<{ role: string; content: string }>)
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content);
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
    // The close handler saved the partial once; the resume notice must not repeat it.
    const messages = stmts.getMessages.all('s1') as Array<{ content: string }>;
    expect(messages.filter((m) => m.content.includes('Partial answer so far'))).toHaveLength(1);
    expect(resumes[0].content).toContain('Do not repeat it');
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
    expect(closeTurn(0, null, true)).toBeNull();
    expect(boot().resumes).toEqual([]);
  });

  it.each([0, 1])(
    'is resumed when the CLI trapped SIGTERM and exited with code %i before finishing',
    (code) => {
      startTurn();
      markServerShutdownTermination('s1');
      expect(closeTurn(code, null)?.reason).toBe('server_shutdown');
      expect(boot().resumes.map((r) => r.sessionId)).toEqual(['s1']);
    },
  );

  it('is not resumed when the turn finished before the shutdown signal reached the CLI', () => {
    startTurn();
    markServerShutdownTermination('s1');
    // Still a shutdown stop, so the text is saved and no follow-up work starts.
    expect(closeTurn(null, 'SIGTERM', true)?.reason).toBe('server_shutdown');
    expect(boot().resumes).toEqual([]);
    expect(assistantMessages()).toEqual(['Partial answer so far']);
  });

  it('is resumed when only a subagent finished before the shutdown stopped the parent', () => {
    startTurn();
    const turnCompleted = turnCompletedAfter([resultFrame('toolu_task_1')]);
    expect(turnCompleted).toBe(false);
    markServerShutdownTermination('s1');
    expect(closeTurn(null, 'SIGTERM', turnCompleted)?.reason).toBe('server_shutdown');
    expect(boot().resumes.map((r) => r.sessionId)).toEqual(['s1']);
  });

  it("treats the parent's own result as the end of the turn", () => {
    expect(turnCompletedAfter([resultFrame('toolu_task_1'), resultFrame()])).toBe(true);
  });
});
