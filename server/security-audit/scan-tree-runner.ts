/**
 * Builds an engine's scan tree in a worker thread with a capped heap, a
 * deadline and the scan's abort signal, so hostile repo content can neither
 * exhaust the Hub's memory nor hold a scan past its timeout. The result is
 * delivered only after the worker has terminated; the caller then removes the
 * partial tree.
 */

import { Worker } from 'worker_threads';
import type { ScanTreeEngine, ScanTreeReport } from './scan-tree.js';

export type PrepareResult =
  | { ok: true; report: ScanTreeReport }
  | { ok: false; reason: 'timeout' | 'aborted' | 'failed'; message: string };

export interface PrepareOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Heap cap for the worker. Default 512 MiB. */
  maxHeapMb?: number;
}

/** The worker is a .ts file; it needs the same loader the server runs under. */
function tsxImport(): string {
  try {
    return import.meta.resolve('tsx');
  } catch {
    return 'tsx';
  }
}

export function prepareScanTree(
  engine: ScanTreeEngine,
  src: string,
  dest: string,
  opts: PrepareOptions,
): Promise<PrepareResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, reason: 'aborted', message: 'scan aborted' });
  }
  return new Promise<PrepareResult>((resolve) => {
    const worker = new Worker(new URL('./scan-tree-worker.ts', import.meta.url), {
      execArgv: ['--import', tsxImport()],
      workerData: { engine, src, dest },
      resourceLimits: {
        maxOldGenerationSizeMb: opts.maxHeapMb ?? 512,
        maxYoungGenerationSizeMb: 64,
        stackSizeMb: 8,
      },
      stdout: false,
      stderr: false,
    });
    let settled = false;
    const finish = (result: PrepareResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      // Resolve only once the thread is gone, so the caller's cleanup never
      // races its file writes.
      worker.terminate().then(
        () => resolve(result),
        () => resolve(result),
      );
    };
    const onAbort = (): void => finish({ ok: false, reason: 'aborted', message: 'scan aborted' });
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          reason: 'timeout',
          message: `preparing the ${engine} scan tree took over ${opts.timeoutMs} ms`,
        }),
      opts.timeoutMs,
    );
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    worker.on(
      'message',
      (msg: { ok: true; report: ScanTreeReport } | { ok: false; message: string }) => {
        if (msg.ok) finish({ ok: true, report: msg.report });
        else finish({ ok: false, reason: 'failed', message: msg.message });
      },
    );
    // Includes ERR_WORKER_OUT_OF_MEMORY when the heap cap is hit.
    worker.on('error', (err: Error) =>
      finish({ ok: false, reason: 'failed', message: `scan tree worker failed: ${err.message}` }),
    );
    worker.on('exit', (code) =>
      finish({ ok: false, reason: 'failed', message: `scan tree worker exited (${code})` }),
    );
  });
}
