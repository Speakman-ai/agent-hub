import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetLandingTurnsForTests,
  LANDING_TURN_MAX_MS,
  releaseLandingTurn,
  takeLandingTurn,
  updateLandingChange,
  type LandingsCollide,
} from './landing-turn.js';
import type { LandingChange } from './landing-collision.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';

const scope = 'org/p/main';

/** Two changes collide when they name the same file. */
const collides = vi.fn<LandingsCollide>(async (a, b) => a.paths.some((p) => b.paths.includes(p)));
const change = (paths: string[], headSha = paths.join()): LandingChange => ({
  worktreePath: '/wt',
  baseSha: 'base',
  headSha,
  paths,
});
const take = (
  runId: string,
  paths: string[],
  over: Partial<Parameters<typeof takeLandingTurn>[0]> = {},
) => takeLandingTurn({ scope, runId, change: change(paths), collides, ...over });

/** Joins the line and records in `went` when the run gets its turn. */
function join(went: string[], runId: string, paths: string[], over = scope): void {
  void take(runId, paths, { scope: over }).then((t) => {
    if (t.kind === 'granted') went.push(runId);
  });
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
  collides.mockClear();
  __resetLandingTurnsForTests();
});

describe('landing turns', () => {
  it('lets colliding runs go one at a time, in arrival order', async () => {
    const went: string[] = [];
    join(went, 'a', ['server/x.ts']);
    join(went, 'b', ['server/x.ts']);
    join(went, 'c', ['server/x.ts']);
    await settle();
    expect(went).toEqual(['a']);
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['a', 'b']);
    releaseLandingTurn('b');
    await settle();
    expect(went).toEqual(['a', 'b', 'c']);
  });

  it('never makes runs wait that do not collide, or land elsewhere', async () => {
    const went: string[] = [];
    join(went, 'a', ['server/x.ts']);
    join(went, 'docs', ['docs/x.md']);
    join(went, 'other', ['server/x.ts'], 'org/p/release');
    await settle();
    expect(went.sort()).toEqual(['a', 'docs', 'other']);
  });

  it('gives a run that holds its turn the same turn again', async () => {
    await take('a', ['server/x.ts']);
    expect(await take('a', ['server/x.ts'])).toEqual({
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
    await take('a', ['server/x.ts']);
    const b = take('b', ['server/x.ts'], { signal, onWait });
    const went: string[] = [];
    join(went, 'c', ['server/x.ts']);
    await settle();
    expect(onWait).toHaveBeenCalledExactlyOnceWith(1, ['a']);
    abort();
    expect(await b).toEqual({ kind: 'aborted' });
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['c']);
  });

  it('counts down as runs ahead leave', async () => {
    const onWait = vi.fn();
    const went: string[] = [];
    join(went, 'a', ['x']);
    join(went, 'other', ['z']);
    join(went, 'b', ['y', 'x']);
    void take('c', ['x', 'y', 'z'], { onWait });
    await settle();
    expect(onWait.mock.calls).toEqual([[3, ['a', 'other', 'b']]]);
    releaseLandingTurn('other');
    await settle();
    releaseLandingTurn('a');
    await settle();
    expect(onWait.mock.calls).toEqual([
      [3, ['a', 'other', 'b']],
      [2, ['a', 'b']],
      [1, ['b']],
    ]);
  });

  it('asks again only for commits it has no answer for', async () => {
    const went: string[] = [];
    join(went, 'a', ['x']);
    join(went, 'b', ['x']);
    join(went, 'c', ['y']);
    await settle();
    expect(went).toEqual(['a', 'c']);
    const asked = collides.mock.calls.length;
    releaseLandingTurn('c');
    await settle();
    expect(collides.mock.calls.length).toBe(asked);

    // `a` rebased and no longer touches x: nothing left to wait for.
    updateLandingChange('a', change(['w'], 'rebased'));
    await settle();
    expect(collides.mock.calls.length).toBe(asked + 1);
    expect(went).toEqual(['a', 'c', 'b']);
  });

  it('ignores an answer about commits that changed while it was worked out', async () => {
    let answer!: (collides: boolean) => void;
    collides.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const went: string[] = [];
    join(went, 'a', ['x']);
    await settle();
    join(went, 'b', ['y']);
    await settle();
    updateLandingChange('a', change(['y'], 'rebased'));
    answer(false);
    await settle();
    expect(went).toEqual(['a']);
  });

  it('waits when the comparison itself fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const went: string[] = [];
    join(went, 'a', ['x']);
    collides.mockRejectedValueOnce(new Error('boom'));
    join(went, 'b', ['y']);
    await settle();
    expect(went).toEqual(['a']);
    releaseLandingTurn('a');
    await settle();
    expect(went).toEqual(['a', 'b']);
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
