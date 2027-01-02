import { describe, expect, it } from 'vitest';
import {
  activeExhaustedEngines,
  clearExhaustedEngine,
  FAILOVER_EXHAUSTED_COOLDOWN_MS as COOLDOWN,
  parseExhaustedEngines,
  recordExhaustedEngine,
  serializeExhaustedEngines,
} from './session-failover-memory.js';

const mark = (at: number, until = at + COOLDOWN) => ({ at, until });

describe('session-failover-memory', () => {
  it('reads nothing from empty or broken input', () => {
    for (const json of [null, undefined, '', '   ', '{not json', '42', '"claude-code"', '[1,2]']) {
      expect(parseExhaustedEngines(json)).toEqual({});
    }
  });

  it('reads a bare time as a mark with the default cooldown and drops what is no mark', () => {
    expect(
      parseExhaustedEngines(
        '{"a":1,"b":"x","c":null,"d":true,"e":{"at":2,"until":9},"f":{"at":2}}',
      ),
    ).toEqual({ a: mark(1), e: mark(2, 9) });
  });

  it('round-trips, and stores nothing for an empty map', () => {
    const map = { 'claude-code': mark(5) };
    expect(parseExhaustedEngines(serializeExhaustedEngines(map))).toEqual(map);
    expect(serializeExhaustedEngines({})).toBeNull();
  });

  it('skips an engine for the cooldown when nobody said when access returns', () => {
    const map = recordExhaustedEngine({}, 'claude-code', 1000);
    expect(activeExhaustedEngines(map, 1000 + COOLDOWN - 1)).toEqual(['claude-code']);
    expect(activeExhaustedEngines(map, 1000 + COOLDOWN)).toEqual([]);
  });

  it('skips an engine until the date the provider named, be it a month or an hour', () => {
    const now = Date.UTC(2027, 0, 1, 22, 18);
    const month = recordExhaustedEngine({}, 'claude-code', now, Date.UTC(2027, 1, 1));
    expect(activeExhaustedEngines(month, now + 7 * 3600_000)).toEqual(['claude-code']);
    expect(activeExhaustedEngines(month, Date.UTC(2027, 0, 31, 23, 59))).toEqual(['claude-code']);
    expect(activeExhaustedEngines(month, Date.UTC(2027, 1, 1))).toEqual([]);

    const hour = recordExhaustedEngine({}, 'claude-code', now, now + 3600_000);
    expect(activeExhaustedEngines(hour, now + 3600_000)).toEqual([]);
  });

  it('falls back to the cooldown when the named date is already past', () => {
    expect(recordExhaustedEngine({}, 'claude-code', 5000, 4000)).toEqual({
      'claude-code': mark(5000),
    });
  });

  it('records without changing its input, and prunes marks that are over', () => {
    const map = { a: mark(0, 10), b: mark(0, 100) };
    expect(recordExhaustedEngine(map, 'c', 50)).toEqual({ b: mark(0, 100), c: mark(50) });
    expect(map).toEqual({ a: mark(0, 10), b: mark(0, 100) });
  });

  it('clears one engine, and returns the same map when it has no mark', () => {
    const map = { a: mark(1), b: mark(2) };
    expect(clearExhaustedEngine(map, 'a')).toEqual({ b: mark(2) });
    expect(clearExhaustedEngine(map, 'x')).toBe(map);
  });
});
