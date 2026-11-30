import { describe, expect, it } from 'vitest';
import { getStmts } from './db.js';
import { computeSessionState, recomputeSessionState } from './session-state.js';
import { enrichSessionForClient } from './session-checkpoint-rewind.js';

function seedChain(prefix: string): void {
  const stmts = getStmts();
  for (const id of ['top', 'mid', 'leaf']) {
    stmts.createSession.run(`${prefix}-${id}`, `${prefix}-agent`, id, 'claude-code', 'm', 1, 0, 1);
  }
  stmts.updateSessionMode.run('orchestrate', `${prefix}-top`);
  stmts.updateSessionMode.run('orchestrate', `${prefix}-mid`);
  stmts.markSessionSpawnedFrom.run(`${prefix}-top`, `${prefix}-mid`);
  stmts.markSessionSpawnedFrom.run(`${prefix}-mid`, `${prefix}-leaf`);
}

function startTurn(sessionId: string): void {
  getStmts().insertActiveTask.run(
    sessionId,
    `msg-${sessionId}`,
    'agent',
    null,
    'go',
    'claude-code',
    'm',
  );
}

describe('Orchestrate parent state follows its running workers', () => {
  it('resolves working for every ancestor while a nested worker has a live turn', () => {
    seedChain('rw1');
    const stmts = getStmts();
    expect(computeSessionState(stmts, 'rw1-top')).toBe('waiting_for_user_input');

    startTurn('rw1-leaf');
    expect(computeSessionState(stmts, 'rw1-mid')).toBe('working');
    expect(computeSessionState(stmts, 'rw1-top')).toBe('working');
    const row = stmts.getSession.get('rw1-top') as any;
    expect(enrichSessionForClient(row, stmts).has_running_workers).toBe(true);

    stmts.deleteActiveTask.run('rw1-leaf');
    expect(computeSessionState(stmts, 'rw1-top')).toBe('waiting_for_user_input');
  });

  it('ignores archived workers', () => {
    seedChain('rw2');
    const stmts = getStmts();
    startTurn('rw2-leaf');
    stmts.softDeleteSession.run('rw2-mid');
    expect(computeSessionState(stmts, 'rw2-top')).toBe('waiting_for_user_input');
  });

  it('broadcasts the parent chain when a worker turn starts and ends', () => {
    seedChain('rw3');
    const stmts = getStmts();
    const events: any[] = [];
    const broadcast = (msg: Record<string, unknown>) => events.push(msg);

    startTurn('rw3-leaf');
    recomputeSessionState(stmts, 'rw3-leaf', { agentId: 'rw3-agent', broadcast });
    expect(events.map((e) => [e.sessionId, e.state, e.has_running_workers])).toEqual([
      ['rw3-leaf', 'working', false],
      ['rw3-mid', 'working', true],
      ['rw3-top', 'working', true],
    ]);
    expect((stmts.getSession.get('rw3-top') as any).state).toBe('working');

    events.length = 0;
    stmts.deleteActiveTask.run('rw3-leaf');
    recomputeSessionState(stmts, 'rw3-leaf', { agentId: 'rw3-agent', broadcast });
    expect(events.map((e) => [e.sessionId, e.state, e.has_running_workers])).toEqual([
      ['rw3-leaf', 'waiting_for_user_input', false],
      ['rw3-mid', 'waiting_for_user_input', false],
      ['rw3-top', 'waiting_for_user_input', false],
    ]);
  });

  function seedLine(prefix: string, length: number): string[] {
    const stmts = getStmts();
    const ids = Array.from({ length }, (_, i) => `${prefix}-${i}`);
    for (const id of ids) {
      stmts.createSession.run(id, `${prefix}-agent`, id, 'claude-code', 'm', 1, 0, 1);
      stmts.updateSessionMode.run('orchestrate', id);
    }
    for (let i = 1; i < ids.length; i++) stmts.markSessionSpawnedFrom.run(ids[i - 1], ids[i]);
    return ids;
  }

  it('reaches a worker more than eight generations down, on read and on push', () => {
    const ids = seedLine('rw4', 12);
    const stmts = getStmts();
    const leaf = ids[ids.length - 1]!;
    startTurn(leaf);
    expect(computeSessionState(stmts, ids[0]!)).toBe('working');

    const events: any[] = [];
    recomputeSessionState(stmts, leaf, { broadcast: (msg) => events.push(msg) });
    expect(events.map((e) => e.sessionId)).toEqual([...ids].reverse());
    expect(events.every((e) => e.state === 'working')).toBe(true);
  });

  it('terminates on a spawned_from cycle', () => {
    const ids = seedLine('rw5', 4);
    const stmts = getStmts();
    stmts.markSessionSpawnedFrom.run(ids[3], ids[0]);
    expect((stmts.getSession.get(ids[0]) as any).spawned_from_session_id).toBe(ids[3]);

    expect(computeSessionState(stmts, ids[0]!)).toBe('waiting_for_user_input');
    startTurn(ids[2]!);
    expect(computeSessionState(stmts, ids[0]!)).toBe('working');

    const events: any[] = [];
    recomputeSessionState(stmts, ids[2]!, { broadcast: (msg) => events.push(msg) });
    expect(events.map((e) => e.sessionId)).toEqual([ids[2], ids[1], ids[0], ids[3]]);
  });
});
