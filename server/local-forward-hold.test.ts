import { describe, expect, it } from 'vitest';
import { getDb, getStmts } from './db.js';
import { holdLocalForward } from './local-forward-hold.js';
import { dispatchProjectSession, type SessionDispatchDeps } from './routes/session-dispatch.js';
import type { Project } from './types.js';

function stmtsFor(owner: string | null) {
  const real = getStmts();
  return {
    getSession: { get: (id: string) => (id === 'chat-1' ? { owner_user_id: owner } : undefined) },
    claimSessionDispatchKey: real.claimSessionDispatchKey,
    getSessionDispatchKey: real.getSessionDispatchKey,
    completeSessionDispatchKey: real.completeSessionDispatchKey,
    pruneSessionDispatchKeys: real.pruneSessionDispatchKeys,
  } as unknown as Parameters<typeof holdLocalForward>[0];
}

const started = {
  sessionId: 'hub-s-1',
  agentId: 'hub~abc~dev',
  projectId: 'local-a',
  name: 'Fix it',
  mode: 'review',
};

describe('holdLocalForward', () => {
  it('records the Hub session against the card, so the card reads as started here', () => {
    const stmts = stmtsFor('owner-1');
    const key = 'session-forward:chat-1:m1:f:0';
    const held = holdLocalForward(stmts, 'chat-1', key);
    expect(held?.kind).toBe('held');
    // While the Hub starts it, a second Hub attempt resumes the same hold.
    expect(holdLocalForward(stmts, 'chat-1', key)?.kind).toBe('held');
    if (held?.kind === 'held') held.record(started);
    // Auto start reads this row to decide the card already started.
    const row = getStmts().getSessionDispatchKey.get('owner-1', key) as { session_id: string };
    expect(row.session_id).toBe('hub-s-1');
    expect(holdLocalForward(stmts, 'chat-1', key)).toEqual({ kind: 'started', started });
  });

  it('lets a later Hub attempt resume a hold whose answer was lost, even past the stale-claim prune', () => {
    const stmts = stmtsFor('owner-1');
    const key = 'session-forward:chat-1:m4:f:0';
    expect(holdLocalForward(stmts, 'chat-1', key)?.kind).toBe('held');
    getDb()
      .prepare(
        "UPDATE session_dispatch_keys SET created_at = datetime('now', '-1 hour') WHERE idem_key = ?",
      )
      .run(key);
    const again = holdLocalForward(stmts, 'chat-1', key);
    expect(again?.kind).toBe('held');
    expect(getStmts().getSessionDispatchKey.get('owner-1', key)).toBeTruthy();
  });

  it('keeps the first Hub session recorded for the card', () => {
    const stmts = stmtsFor('owner-1');
    const key = 'session-forward:chat-1:m5:f:0';
    const first = holdLocalForward(stmts, 'chat-1', key);
    const late = holdLocalForward(stmts, 'chat-1', key);
    if (first?.kind === 'held') first.record(started);
    if (late?.kind === 'held') late.record({ ...started, sessionId: 'hub-s-other' });
    const row = getStmts().getSessionDispatchKey.get('owner-1', key) as { session_id: string };
    expect(row.session_id).toBe('hub-s-1');
  });

  it("tells this computer's clients when the Hub started the card", () => {
    const published: unknown[] = [];
    const key = 'session-forward:chat-1:m6:f:0';
    const held = holdLocalForward(stmtsFor('owner-1'), 'chat-1', key, (...args) =>
      published.push(args),
    );
    if (held?.kind === 'held') held.record(started);
    expect(published).toEqual([['owner-1', key, started]]);
  });

  it('waits while a start of the card on this computer is in flight', () => {
    const key = 'session-forward:chat-1:m7:f:0';
    getStmts().claimSessionDispatchKey.run('owner-1', key, 'local-hash');
    expect(holdLocalForward(stmtsFor('owner-1'), 'chat-1', key)).toEqual({ kind: 'busy' });
  });

  it('holds nothing for a chat with no owner', () => {
    expect(holdLocalForward(stmtsFor(null), 'chat-1', 'session-forward:chat-1:m3:f:0')).toBeNull();
  });
});

describe('local dispatch of a card held for the Hub', () => {
  const project = { id: 'local-a', name: 'a', cwd: '/tmp/a', agents: [] } as unknown as Project;
  const deps = { stmts: getStmts() } as unknown as SessionDispatchDeps;
  const dispatch = (key: string) =>
    dispatchProjectSession(deps, {
      project,
      ownerUserId: 'owner-1',
      callingSession: undefined,
      body: { prompt: 'p', agentId: 'dev', idempotencyKey: key },
    });

  it('waits while the Hub may be starting the card (Auto start retries this code)', () => {
    const key = 'session-forward:chat-1:d1:f:0';
    holdLocalForward(stmtsFor('owner-1'), 'chat-1', key);
    const out = dispatch(key);
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('dispatch_in_progress');
  });

  it('answers with the Hub session once the Hub started the card', () => {
    const key = 'session-forward:chat-1:d2:f:0';
    const held = holdLocalForward(stmtsFor('owner-1'), 'chat-1', key);
    if (held?.kind === 'held') held.record(started);
    const out = dispatch(key);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ sessionId: 'hub-s-1', agentId: 'hub~abc~dev' });
  });
});
