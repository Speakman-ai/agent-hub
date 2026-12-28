import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetLandingTurnsForTests,
  LANDING_TURN_MAX_MS,
  releaseLandingTurn,
  takeLandingTurn,
} from './landing-turn.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';

const scope = 'org/p/main';

/** Joins the line and records in `went` when the run gets its turn. */
function join(went: string[], runId: string, paths: string[], over = scope): void {
  void takeLandingTurn({ scope: over, runId, paths }).then((t) => {
    if (t.kind === 'granted') went.push(runId);
  });
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
  __resetLandingTurnsForTests();
});

describe('landing turns', () => {
  it('lets overlapping runs go one at a time, in arrival order', async () => {
    const went: string[] = [];
    join(went, 'a', ['server/x.ts']);
    join(went, 'b', ['server/y.ts']);
    join(went, 'c', ['server/z.ts']);
    await settle();
    expect(went).toEqual(['a']);
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['a', 'b']);
    releaseLandingTurn('b');
    await settle();
    expect(went).toEqual(['a', 'b', 'c']);
  });

  it('never makes runs wait that share no ground, project or base branch', async () => {
    const went: string[] = [];
    join(went, 'a', ['server/x.ts']);
    join(went, 'docs', ['docs/x.md']);
    join(went, 'other', ['server/x.ts'], 'org/p/release');
    await settle();
    expect(went).toEqual(['a', 'docs', 'other']);
  });

  it('gives a run that holds its turn the same turn again', async () => {
    await takeLandingTurn({ scope, runId: 'a', paths: ['server/x.ts'] });
    expect(await takeLandingTurn({ scope, runId: 'a', paths: ['server/x.ts'] })).toEqual({
      kind: 'granted',
      waited: false,
    });
    const went: string[] = [];
    join(went, 'b', ['server/x.ts']);
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['b']);
  });

  it('drops a run cancelled while it waits, and says how many runs were ahead', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    const onWait = vi.fn();
    await takeLandingTurn({ scope, runId: 'a', paths: ['server/x.ts'] });
    const b = takeLandingTurn({ scope, runId: 'b', paths: ['server/x.ts'], signal, onWait });
    const went: string[] = [];
    join(went, 'c', ['server/x.ts']);
    expect(onWait).toHaveBeenCalledExactlyOnceWith(1);
    abort();
    expect(await b).toEqual({ kind: 'aborted' });
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['c']);
  });

  it('passes the turn on when a run holds it too long', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const went: string[] = [];
    join(went, 'a', ['server/x.ts']);
    join(went, 'b', ['server/x.ts']);
    await vi.advanceTimersByTimeAsync(LANDING_TURN_MAX_MS - 1);
    expect(went).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(1);
    expect(went).toEqual(['a', 'b']);
  });
});
