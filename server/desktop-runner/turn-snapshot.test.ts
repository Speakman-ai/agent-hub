import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  createLocalTurnSnapshots,
  createTurnSnapshotter,
  type SnapshotTurnFn,
  type TurnSnapshotMessage,
} from './turn-snapshot.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('createTurnSnapshotter', () => {
  it('sends a request and settles when main answers', async () => {
    const sent: TurnSnapshotMessage[] = [];
    const s = createTurnSnapshotter({ send: (m) => sent.push(m), logger: { warn: () => {} } });
    let done = false;
    const p = s.snapshot('start', 'sess', 'turn', '/w').then(() => (done = true));
    expect(sent).toEqual([
      expect.objectContaining({
        type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
        phase: 'start',
        sessionId: 'sess',
        turnId: 'turn',
        folder: '/w',
      }),
    ]);
    await Promise.resolve();
    expect(done).toBe(false);
    s.resolve((sent[0] as { id: string }).id);
    await p;
    expect(done).toBe(true);
  });

  it('cancels in main and lets the turn go on when main does not answer in time', async () => {
    vi.useFakeTimers();
    const sent: TurnSnapshotMessage[] = [];
    const s = createTurnSnapshotter({
      send: (m) => sent.push(m),
      timeoutMs: 100,
      logger: { warn: () => {} },
    });
    const p = s.snapshot('end', 'sess', 'turn', '/w');
    await vi.advanceTimersByTimeAsync(100);
    await p;
    const id = (sent[0] as { id: string }).id;
    expect(sent[1]).toEqual({ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id });
  });

  it('sends nothing without a folder and survives a failed send', async () => {
    const send = vi.fn(() => {
      throw new Error('channel closed');
    });
    const s = createTurnSnapshotter({ send, logger: { warn: () => {} } });
    await s.snapshot('start', 'sess', 'turn', null);
    expect(send).not.toHaveBeenCalled();
    await s.snapshot('start', 'sess', 'turn', '/w');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('createLocalTurnSnapshots', () => {
  function recorder() {
    const log: string[] = [];
    const gates: Array<() => void> = [];
    const snapshot: SnapshotTurnFn = (phase, _s, turnId) => {
      log.push(`${phase}:${turnId}`);
      return new Promise<void>((r) => gates.push(r));
    };
    return { log, gates, snapshot };
  }

  it('ends a turn once, however often end is called', async () => {
    const calls: string[] = [];
    const local = createLocalTurnSnapshots(async (phase, _s, t) => {
      calls.push(`${phase}:${t}`);
    });
    const turn = await local.begin('s', 't1', '/w');
    await Promise.all([turn.end(), turn.end()]);
    expect(calls).toEqual(['start:t1', 'end:t1']);
    expect(local.openSessions()).toEqual([]);
  });

  it('starts a second turn only after the first turn closed, never ending it early', async () => {
    const { log, gates, snapshot } = recorder();
    const local = createLocalTurnSnapshots(snapshot);
    const first = local.begin('s', 't1', '/w');
    await Promise.resolve();
    // A second turn arrives before main answered the first start.
    const second = local.begin('s', 't2', '/w');
    gates.shift()!(); // start t1 answered: its CLI runs
    const turn1 = await first;
    await new Promise((r) => setTimeout(r, 10));
    // The first turn is still running: no end for it, no start for the second.
    expect(log).toEqual(['start:t1']);
    const closing = turn1.end(); // its CLI stopped
    await vi.waitFor(() => expect(log).toEqual(['start:t1', 'end:t1']));
    gates.shift()!();
    await closing;
    await vi.waitFor(() => expect(log).toEqual(['start:t1', 'end:t1', 'start:t2']));
    gates.shift()!();
    const turn2 = await second;
    const ending = turn2.end();
    gates.shift()!();
    await ending;
    expect(log).toEqual(['start:t1', 'end:t1', 'start:t2', 'end:t2']);
    expect(local.openSessions()).toEqual([]);
  });

  it('stops waiting for a previous turn that never closes, and keeps both turns', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const warn = vi.fn();
    const local = createLocalTurnSnapshots(
      async (phase, _s, t) => {
        calls.push(`${phase}:${t}`);
      },
      { previousTurnWaitMs: 100, logger: { warn } },
    );
    const turn1 = await local.begin('s', 't1', '/w');
    const second = local.begin('s', 't2', '/w');
    await vi.advanceTimersByTimeAsync(100);
    const turn2 = await second;
    expect(calls).toEqual(['start:t1', 'start:t2']);
    expect(warn).toHaveBeenCalledTimes(1);
    // The first turn's own close still takes its end.
    await turn1.end();
    await turn2.end();
    expect(calls).toEqual(['start:t1', 'start:t2', 'end:t1', 'end:t2']);
  });

  it('keeps sessions apart', async () => {
    const calls: string[] = [];
    const local = createLocalTurnSnapshots(async (phase, s, t) => {
      calls.push(`${s}:${phase}:${t}`);
    });
    const a = await local.begin('a', 't1', '/a');
    const b = await local.begin('b', 't2', '/b');
    expect(calls).toEqual(['a:start:t1', 'b:start:t2']);
    await a.end();
    await b.end();
    expect(calls).toEqual(['a:start:t1', 'b:start:t2', 'a:end:t1', 'b:end:t2']);
  });
});
