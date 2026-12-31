/**
 * Holds a Finalize run while the Hub's disk is too full to bundle the worktree.
 *
 * The checks and the QA environment run on other machines, which get the code as a
 * git bundle written to the Hub's temp folder. On a full disk that write fails, and
 * the run with it, although nothing is wrong with the change. So the run looks first,
 * says that the disk is full, and goes on when there is space again. The wait has a
 * limit, so a run does not hang for good when nobody frees any.
 */
import os from 'os';
import {
  hubDisks,
  readDiskSpace,
  sizeText,
  type HubDisk,
  type ReadDiskSpace,
} from '../disk-space.js';
import { execGit } from '../git-exec.js';
import config from '../config.js';
import type { CancelSignal } from './fix-dispatch.js';
import { setFinalizeRunPhaseDetail, type FinalizeMachineWaitDeps } from './machine-wait.js';
import { writeFinalizeTimelineMessage, type TimelineMessageDeps } from './timeline-message.js';

/** Kept free besides the bundle: other runs bundle too, and the Hub writes logs. */
export const FINALIZE_DISK_RESERVE_BYTES = 2 * 1024 ** 3;
const POLL_MS = 30_000;
const DEFAULT_LIMIT_MINUTES = 60;

/** How long a run waits for space: `FINALIZE_DISK_WAIT_MINUTES`, 60 by default. */
export function finalizeDiskWaitLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.FINALIZE_DISK_WAIT_MINUTES?.trim() || NaN);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_LIMIT_MINUTES) * 60_000;
}

/** At most what a bundle of the repository takes: the size of its stored objects. */
async function repositoryBytes(worktreePath: string): Promise<number> {
  try {
    const { stdout } = await execGit(['-C', worktreePath, 'count-objects', '-v'], {
      timeout: 30_000,
    });
    const kib = (name: string) => Number(new RegExp(`^${name}: (\\d+)$`, 'm').exec(stdout)?.[1]);
    return ((kib('size') || 0) + (kib('size-pack') || 0)) * 1024;
  } catch {
    return 0;
  }
}

export type DiskWaitResult =
  | { outcome: 'ready' }
  | { outcome: 'aborted' }
  | { outcome: 'timed_out'; detail: string };

export interface DiskWaitDeps {
  stmts: FinalizeMachineWaitDeps['stmts'] & TimelineMessageDeps['stmts'];
  broadcast: FinalizeMachineWaitDeps['broadcast'];
  disks?: () => Promise<HubDisk[]>;
  readSpace?: ReadDiskSpace;
  bundleBytes?: (worktreePath: string) => Promise<number>;
  now?: () => number;
  sleep?: (ms: number, signal?: CancelSignal) => Promise<void>;
  limitMs?: number;
}

export interface DiskWaitArgs {
  runId: string;
  sessionId: string | null;
  worktreePath: string;
  signal?: CancelSignal;
  /** Called once, when the run starts to wait. */
  onWait?: () => void;
}

/** Ends early when the run is stopped. */
const pause = (ms: number, signal?: CancelSignal): Promise<void> =>
  new Promise((resolve) => {
    let unsubscribe = (): void => {};
    const timer = setTimeout(() => {
      unsubscribe();
      resolve();
    }, ms);
    if (signal) {
      unsubscribe = signal.onAbort(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });

export async function waitForDiskSpace(
  deps: DiskWaitDeps,
  args: DiskWaitArgs,
): Promise<DiskWaitResult> {
  const now = deps.now ?? Date.now;
  const readSpace = deps.readSpace ?? readDiskSpace;
  const limitMs = deps.limitMs ?? finalizeDiskWaitLimitMs();
  const disks = await (deps.disks ?? (() => hubDisks(config.dataDir, os.tmpdir())))();
  const bundle = await (deps.bundleBytes ?? repositoryBytes)(args.worktreePath);

  /** The first disk with too little space, or null. One that cannot be read holds nobody up. */
  const findFull = async () => {
    for (const [i, disk] of disks.entries()) {
      const space = await readSpace(disk.path);
      // The bundle goes to the temp folder, which is on the first disk.
      const needed = FINALIZE_DISK_RESERVE_BYTES + (i === 0 ? bundle : 0);
      if (space && space.freeBytes < needed) {
        return { name: disk.name, free: sizeText(space.freeBytes), needed: sizeText(needed) };
      }
    }
    return null;
  };

  const since = now();
  let shown: string | null = null;
  const report = (detail: Parameters<typeof setFinalizeRunPhaseDetail>[2]) =>
    setFinalizeRunPhaseDetail(deps, args.runId, detail);
  try {
    for (;;) {
      if (args.signal?.aborted) return { outcome: 'aborted' };
      const full = await findFull();
      if (!full) return { outcome: 'ready' };
      const minutes = Math.round(limitMs / 60_000);
      if (now() - since >= limitMs) {
        return {
          outcome: 'timed_out',
          detail:
            `The Hub's ${full.name} is full: ${full.free} free, ${full.needed} needed. ` +
            `Finalize waited ${minutes} minutes for space, so the checks did not start.`,
        };
      }
      if (shown === null) {
        args.onWait?.();
        writeFinalizeTimelineMessage(deps, {
          sessionId: args.sessionId,
          kind: 'finalize_disk_wait',
          content:
            `The Hub's ${full.name} was full: ${full.free} free, and Finalize needs ${full.needed} ` +
            `to start the checks. It is not a problem with your code. The run waits up to ` +
            `${minutes} minutes and goes on by itself when there is space.`,
          payload: { runId: args.runId },
        });
      }
      const text = `${full.name} ${full.free}`;
      if (text !== shown) {
        shown = text;
        report({
          kind: 'waiting_for_disk_space',
          disk: full.name,
          free: full.free,
          needed: full.needed,
          since: new Date(since).toISOString(),
        });
      }
      await (deps.sleep ?? pause)(Math.min(POLL_MS, limitMs - (now() - since)), args.signal);
    }
  } finally {
    if (shown !== null) report(null);
  }
}
