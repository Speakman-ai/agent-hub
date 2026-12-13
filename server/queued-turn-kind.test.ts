import { describe, expect, it } from 'vitest';
import { QUEUED_TURN_KINDS, queuedTurnKindFlags, queuedTurnKindOf } from './queued-turn-kind.js';

describe('queued turn kind', () => {
  it('round-trips every kind through its stored value', () => {
    for (const kind of QUEUED_TURN_KINDS) {
      expect(queuedTurnKindOf(queuedTurnKindFlags(kind))).toBe(kind);
    }
  });

  it('stores nothing for a typed turn and restores nothing for unknown values', () => {
    expect(queuedTurnKindOf({})).toBeNull();
    expect(queuedTurnKindFlags(null)).toEqual({});
    expect(queuedTurnKindFlags('something-else')).toEqual({});
  });
});
