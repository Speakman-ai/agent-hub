import { describe, it, expect } from 'vitest';
import {
  eventHubScope,
  mergeScopedSnapshot,
  noteHubScope,
  snapshotCoversSession,
  type SessionHubScopes,
} from './hubScopedSnapshot';

describe('hub-scoped list snapshots', () => {
  it('replaces only the sessions of the snapshot source', () => {
    const scopes: SessionHubScopes = new Map();
    noteHubScope(scopes, { type: 'thinking', sessionId: 'a1', gatewayHub: 'hubA' });
    noteHubScope(scopes, { type: 'thinking', sessionId: 'b1', gatewayHub: 'hubB' });
    const prev = { local1: 'L', a1: 'A', b1: 'B' };

    // Hub A finished its turn: its empty snapshot leaves B and local alone.
    const afterA = mergeScopedSnapshot(prev, {}, 'hubA', scopes);
    expect(afterA).toEqual({ local1: 'L', b1: 'B' });

    // The local server's snapshot never wipes a Hub's sessions.
    const afterLocal = mergeScopedSnapshot(prev, {}, null, scopes);
    expect(afterLocal).toEqual({ a1: 'A', b1: 'B' });
  });

  it('learns sessions from a tagged snapshot and keeps entries of other sources out', () => {
    const scopes: SessionHubScopes = new Map();
    const snap = {
      type: 'active-tasks-snapshot',
      gatewayHub: 'hubA',
      tasks: [{ sessionId: 'a2' }],
    };
    noteHubScope(scopes, snap);
    expect(eventHubScope(snap)).toBe('hubA');
    expect(mergeScopedSnapshot({}, { a2: 1, local9: 2 }, 'hubA', scopes)).toEqual({ a2: 1 });
    expect(snapshotCoversSession('a2', 'hubA', scopes)).toBe(true);
    expect(snapshotCoversSession('a2', null, scopes)).toBe(false);
    expect(snapshotCoversSession('local9', null, scopes)).toBe(true);
  });

  it('ignores untagged events', () => {
    const scopes: SessionHubScopes = new Map();
    noteHubScope(scopes, { type: 'stream', sessionId: 'x' });
    expect(scopes.size).toBe(0);
    expect(eventHubScope({})).toBeNull();
  });

  it('learns the session of a carried message or shell row', () => {
    const scopes: SessionHubScopes = new Map();
    noteHubScope(scopes, {
      type: 'message',
      gatewayHub: 'hubA',
      message: { id: 'm1', session_id: 'a3' },
    });
    noteHubScope(scopes, {
      type: 'background_shell_update',
      gatewayHub: 'hubB',
      shell: { id: 'sh', session_id: 'b3' },
    });
    expect(scopes.get('a3')).toBe('hubA');
    expect(scopes.get('b3')).toBe('hubB');
  });
});
