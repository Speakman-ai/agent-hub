import { describe, expect, it } from 'vitest';
import { orchestrateRailParentId, sessionHostsSpawnedWorkers } from './orchestrateRail';

describe('orchestrateRailParentId', () => {
  it('shows an Orchestrate chat its own workers', () => {
    expect(orchestrateRailParentId({ id: 'p', session_mode: 'orchestrate' })).toBe('p');
  });

  it('shows a worker switched into Orchestrate its own workers, not its parent', () => {
    expect(
      orchestrateRailParentId({
        id: 'w',
        session_mode: 'orchestrate',
        spawned_from_session_id: 'p',
      }),
    ).toBe('w');
  });

  it("shows a plain worker its parent's list", () => {
    expect(
      orchestrateRailParentId({ id: 'w', session_mode: 'chat', spawned_from_session_id: 'p' }),
    ).toBe('p');
  });

  it('shows an Epic mode chat its own workers once planning is off', () => {
    expect(orchestrateRailParentId({ id: 'p', session_mode: 'scoping', epic_planning: 0 })).toBe(
      'p',
    );
    expect(
      orchestrateRailParentId({ id: 'p', session_mode: 'scoping', epic_planning: 1 }),
    ).toBeNull();
    // Null or missing means planning is still on: no self-hosted rail.
    expect(
      orchestrateRailParentId({ id: 'p', session_mode: 'scoping', epic_planning: null }),
    ).toBeNull();
    expect(orchestrateRailParentId({ id: 'p', session_mode: 'scoping' })).toBeNull();
    expect(
      sessionHostsSpawnedWorkers({ id: 'p', session_mode: 'scoping', epic_planning: null }),
    ).toBe(false);
  });

  it('has no rail for an ordinary chat', () => {
    expect(orchestrateRailParentId({ id: 'c', session_mode: 'consult' })).toBeNull();
    expect(orchestrateRailParentId(null)).toBeNull();
  });
});
