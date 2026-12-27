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
  });

  it('keeps tickets a person started on the rail while planning, without auto start', () => {
    for (const epic_planning of [1, null, undefined]) {
      const session = { id: 'p', session_mode: 'scoping', epic_planning };
      expect(orchestrateRailParentId(session)).toBe('p');
      expect(sessionHostsSpawnedWorkers(session)).toBe(false);
    }
    expect(
      orchestrateRailParentId({ id: 's', session_mode: 'scoping', spike_card_id: 'c' }),
    ).toBeNull();
    expect(
      orchestrateRailParentId({
        id: 's',
        session_mode: 'scoping',
        spawned_from_session_id: 'p',
      }),
    ).toBe('p');
    expect(
      sessionHostsSpawnedWorkers({ id: 'p', session_mode: 'scoping', epic_planning: null }),
    ).toBe(false);
  });

  it('has no rail for an ordinary chat', () => {
    expect(orchestrateRailParentId({ id: 'c', session_mode: 'consult' })).toBeNull();
    expect(orchestrateRailParentId(null)).toBeNull();
  });
});
