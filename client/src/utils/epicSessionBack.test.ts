import { describe, expect, it } from 'vitest';
import { epicSessionBackTarget } from './epicSessionBack';

const epic = {
  id: 'epic-1',
  name: 'Epic mode planning test',
  manager_session_id: 'manager-1',
  manager_agent_id: 'lead-1',
};

describe('epicSessionBackTarget', () => {
  it('returns the epic manager for a worker whose parent link was dropped', () => {
    expect(
      epicSessionBackTarget({
        sessionId: 'worker-1',
        linkedEpicId: 'epic-1',
        epics: [epic],
      }),
    ).toEqual({
      id: 'manager-1',
      name: 'Epic: Epic mode planning test',
      agentId: 'lead-1',
    });
  });

  it('does not offer a way back from the epic session itself', () => {
    expect(
      epicSessionBackTarget({
        sessionId: 'manager-1',
        linkedEpicId: 'epic-1',
        epics: [epic],
      }),
    ).toBeNull();
  });

  it('uses the spawned parent when that chat is already loaded', () => {
    expect(
      epicSessionBackTarget({
        sessionId: 'worker-1',
        spawnedFromSessionId: 'manager-1',
        linkedEpicId: 'epic-1',
        epics: [epic],
        knownSessions: [
          { id: 'manager-1', name: 'Epic: Epic mode planning test', agent_id: 'lead-1' },
        ],
      })?.name,
    ).toBe('Epic: Epic mode planning test');
  });

  it('returns null until the epic manager is known', () => {
    expect(
      epicSessionBackTarget({
        sessionId: 'worker-1',
        linkedEpicId: 'epic-1',
        epics: [],
      }),
    ).toBeNull();
  });
});
