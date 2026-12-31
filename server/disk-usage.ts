/**
 * Sizes of folders on one disk, for the notification that it is filling up.
 *
 * Runs in a worker thread, and only when there is something to report. A tree can
 * hold millions of files, so there is a fixed time for all folders; the size of one
 * that cannot be walked in it is estimated from samples, and marked so.
 */
import { Worker } from 'worker_threads';
import { DISK_USAGE_WORKER_SOURCE } from './disk-usage-worker-source.js';

export interface KnownFolder {
  /** What is in it. */
  label: string;
  path: string;
}

export interface FolderSize extends KnownFolder {
  bytes: number;
  /** False when time ran out and `bytes` is an estimate. */
  complete: boolean;
}

export const DISK_USAGE_BUDGET_MS = 60_000;
/** For a single call that hangs, which the worker's own clock cannot end. */
const GRACE_MS = 5_000;

/** The folders on the disk of `diskPath`, largest first. Never throws. */
export function measureFolders(
  folders: readonly KnownFolder[],
  diskPath: string,
  budgetMs: number = DISK_USAGE_BUDGET_MS,
  source: string = DISK_USAGE_WORKER_SOURCE,
): Promise<FolderSize[]> {
  return new Promise((resolve) => {
    const sizes: FolderSize[] = [];
    const worker = new Worker(source, {
      eval: true,
      workerData: { folders, diskPath, budgetMs },
      // The Hub's own flags load the TypeScript loader, which it does not need.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.unref();
    const finish = () => {
      clearTimeout(timer);
      void worker.terminate();
      resolve([...sizes].sort((a, b) => b.bytes - a.bytes));
    };
    const timer = setTimeout(finish, budgetMs + GRACE_MS);
    worker.on('message', (size: FolderSize) => sizes.push(size));
    worker.on('error', (err: Error) => {
      console.warn(`[disk-space] could not add up folder sizes: ${err.message}`);
      finish();
    });
    worker.on('exit', finish);
  });
}
