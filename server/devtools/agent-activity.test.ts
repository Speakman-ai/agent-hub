import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_IDLE_GRACE_MS,
  AGENT_PENDING_HOLD_MS,
  createAgentActivity,
  releasingAfter,
} from './agent-activity.js';

function clock() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; off?: boolean }> = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return t;
    },
    clearTimer: (h: unknown) => {
      if (h) (h as { off?: boolean }).off = true;
    },
    advance(ms: number) {
      now += ms;
      for (const t of timers.filter((x) => !x.off && x.at <= now)) {
        t.off = true;
        t.fn();
      }
    },
  };
}

describe('agent activity', () => {
  it('stays busy from set_breakpoint through the ReAct actions and the continuation that reads the pause', () => {
    const c = clock();
    const onIdle = vi.fn();
    const a = createAgentActivity({ onIdle, setTimer: c.setTimer, clearTimer: c.clearTimer });
    // Turn 1: the user's message, the CLI emits set_breakpoint.
    a.hold('s');
    const cli1 = a.begin('s');
    // The CLI exits; its exit handler runs the devtools actions (set_breakpoint, wait_for_pause).
    c.advance(20_000);
    expect(onIdle).not.toHaveBeenCalled();
    // The exit handler schedules the continuation, then finishes.
    cli1();
    c.advance(AGENT_IDLE_GRACE_MS - 1000);
    // The continuation enters handleChat and spawns the next CLI, which emits scope.
    a.hold('s');
    c.advance(3000);
    const cli2 = a.begin('s');
    c.advance(60_000);
    expect(onIdle).not.toHaveBeenCalled();
    // The chain ends: no continuation.
    cli2();
    c.advance(AGENT_IDLE_GRACE_MS - 1);
    expect(onIdle).not.toHaveBeenCalled();
    c.advance(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith('s');
  });

  it('goes idle after a cancelled or failed turn, and when a pending turn never spawns', () => {
    const c = clock();
    const onIdle = vi.fn();
    const a = createAgentActivity({ onIdle, setTimer: c.setTimer, clearTimer: c.clearTimer });
    const release = a.begin('cancelled');
    release();
    release();
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(onIdle).toHaveBeenCalledWith('cancelled');
    a.hold('bailed');
    c.advance(AGENT_PENDING_HOLD_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(onIdle).toHaveBeenCalledWith('bailed');
    expect(onIdle).toHaveBeenCalledTimes(2);
    expect(a.busySessions()).toEqual([]);
  });

  it('releases after the exit handler even when it throws', async () => {
    const release = vi.fn();
    const run = releasingAfter(release, async () => {
      throw new Error('boom');
    });
    await expect(run()).rejects.toThrow('boom');
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe('isActive (desktop runner keeps the Hub turn open)', () => {
  it('stays active across the gap between a CLI exit and the continuation it spawns', () => {
    const c = clock();
    const a = createAgentActivity({
      onIdle: vi.fn(),
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
    });
    expect(a.isActive('s')).toBe(false);
    expect(a.activeSince('s')).toBeNull();
    const cli1 = a.begin('s');
    expect(a.activeSince('s')).not.toBeNull();
    // The CLI exits and the turn tail (auto-commit) runs before the continuation spawns.
    cli1();
    c.advance(AGENT_IDLE_GRACE_MS - 1);
    expect(a.isActive('s')).toBe(true);
    const cli2 = a.begin('s');
    c.advance(10 * 60_000);
    expect(a.isActive('s')).toBe(true);
    cli2();
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(a.isActive('s')).toBe(false);
    expect(a.activeSince('s')).toBeNull();
  });
});

describe('agent activity start', () => {
  it('reports when an idle session becomes busy again, once per interaction', () => {
    const c = clock();
    const onIdle = vi.fn();
    const onActive = vi.fn();
    const a = createAgentActivity({
      onIdle,
      onActive,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
    });
    a.hold('s');
    const r1 = a.begin('s');
    expect(onActive).toHaveBeenCalledTimes(1);
    r1();
    // A continuation inside the grace is the same interaction.
    a.hold('s');
    expect(onActive).toHaveBeenCalledTimes(1);
    const r2 = a.begin('s');
    r2();
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
    // The next message starts a new interaction.
    a.hold('s');
    expect(onActive).toHaveBeenCalledTimes(2);
    expect(onActive).toHaveBeenCalledWith('s');
  });
});

describe('turns scheduled for later', () => {
  it('a retry scheduled past the grace keeps the interaction busy until it starts', async () => {
    const { scheduleAgentTurn } = await import('./agent-activity.js');
    const c = clock();
    const onIdle = vi.fn();
    const a = createAgentActivity({ onIdle, setTimer: c.setTimer, clearTimer: c.clearTimer });
    // The CLI exits with a transient error; its exit handler schedules a
    // retry 10 s out (longer than the grace) and returns.
    const cli = a.begin('s');
    scheduleAgentTurn(a, 's', 10_000, () => a.hold('s'), c.setTimer);
    cli();
    c.advance(AGENT_IDLE_GRACE_MS + 1000);
    expect(onIdle).not.toHaveBeenCalled();
    c.advance(10_000);
    // The retry entered handleChat (its own hold) and spawned a CLI.
    const retry = a.begin('s');
    c.advance(AGENT_IDLE_GRACE_MS * 2);
    expect(onIdle).not.toHaveBeenCalled();
    retry();
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('a scheduled turn that bails still ends the interaction', async () => {
    const { scheduleAgentTurn } = await import('./agent-activity.js');
    const c = clock();
    const onIdle = vi.fn();
    const a = createAgentActivity({ onIdle, setTimer: c.setTimer, clearTimer: c.clearTimer });
    scheduleAgentTurn(a, 's', 10_000, () => {}, c.setTimer);
    c.advance(10_000);
    c.advance(AGENT_IDLE_GRACE_MS);
    expect(onIdle).toHaveBeenCalledWith('s');
  });
});
