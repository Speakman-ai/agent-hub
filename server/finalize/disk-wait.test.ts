import '../test/setup.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { describeFinalizePhaseDetail } from '../../shared/utils/finalizePhaseDetail.js';
import type { DiskSpace } from '../disk-space.js';
import {
  FINALIZE_DISK_RESERVE_BYTES,
  finalizeDiskWaitLimitMs,
  waitForDiskSpace,
  type DiskWaitArgs,
  type DiskWaitDeps,
} from './disk-wait.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
let run: { id: string; session_id: string; status: string; phase: string; phase_detail: unknown };
let messages: string[];
let details: Array<string | null>;
let clock: number;

/** `free` is the space at each look, the last one staying. */
function wait(free: Array<number | null>, over: Partial<DiskWaitDeps & DiskWaitArgs> = {}) {
  let look = 0;
  const readSpace = vi.fn(async (): Promise<DiskSpace | null> => {
    const bytes = free[Math.min(look++, free.length - 1)]!;
    return bytes === null ? null : { totalBytes: 150 * GB, freeBytes: bytes };
  });
  const deps = {
    stmts: {
      getFinalizeRun: { get: () => run },
      updateFinalizeRunPhaseDetail: {
        run: (detail: string | null) => {
          run.phase_detail = detail;
          details.push(describeFinalizePhaseDetail(detail, run.status));
        },
      },
      addMessage: { run: (...a: unknown[]) => messages.push(String(a[3])) },
      touchSession: { run: vi.fn() },
      getMessageById: { get: vi.fn() },
    },
    broadcast: vi.fn(),
    disks: async () => [{ key: 'system', name: 'system disk', path: '/tmp' }],
    readSpace,
    bundleBytes: async () => 300 * MB,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
    limitMs: 10 * 60_000,
    ...over,
  } as unknown as DiskWaitDeps;
  const args = { runId: 'run-1', sessionId: 's1', worktreePath: '/wt', ...over };
  return waitForDiskSpace(deps, args);
}

beforeEach(() => {
  run = { id: 'run-1', session_id: 's1', status: 'reviewing', phase: 'review', phase_detail: null };
  messages = [];
  details = [];
  clock = 1_700_000_000_000;
});

describe('waitForDiskSpace', () => {
  it('goes straight on when there is space, or when it cannot be read', async () => {
    expect(await wait([50 * GB])).toEqual({ outcome: 'ready' });
    expect(await wait([null])).toEqual({ outcome: 'ready' });
    expect([messages, details]).toEqual([[], []]);
  });

  it('waits, says once that the disk is full, and continues when space returns', async () => {
    const onWait = vi.fn();
    expect(await wait([36 * MB, 36 * MB, 500 * MB, 50 * GB], { onWait })).toEqual({
      outcome: 'ready',
    });
    expect(onWait).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("The Hub's system disk was full: 36.0 MB free");
    expect(details).toEqual([
      "The Hub's system disk is full. Waiting for space (36.0 MB free, 2.3 GB needed)",
      "The Hub's system disk is full. Waiting for space (500.0 MB free, 2.3 GB needed)",
      null,
    ]);
    expect(run.phase_detail).toBeNull();
  });

  it('needs room for the bundle besides the reserve', async () => {
    const between = FINALIZE_DISK_RESERVE_BYTES + 100 * MB;
    expect((await wait([between])).outcome).toBe('timed_out');
    expect((await wait([between], { bundleBytes: async () => 0 })).outcome).toBe('ready');
  });

  it('gives up at the limit and says why', async () => {
    const start = clock;
    const result = await wait([36 * MB]);
    expect(clock - start).toBe(10 * 60_000);
    expect(result).toMatchObject({
      outcome: 'timed_out',
      detail: expect.stringMatching(/system disk is full: 36\.0 MB free.*waited 10 minutes/),
    });
    expect(run.phase_detail).toBeNull();
  });

  it('ends at once when the run is stopped', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    const waiting = wait([36 * MB], {
      signal,
      sleep: undefined,
      onWait: () => setImmediate(abort),
    });
    expect(await waiting).toEqual({ outcome: 'aborted' });
  });

  it('reads the limit from the environment', () => {
    expect(finalizeDiskWaitLimitMs({})).toBe(60 * 60_000);
    expect(finalizeDiskWaitLimitMs({ FINALIZE_DISK_WAIT_MINUTES: '5' })).toBe(5 * 60_000);
    expect(finalizeDiskWaitLimitMs({ FINALIZE_DISK_WAIT_MINUTES: 'soon' })).toBe(60 * 60_000);
  });
});
