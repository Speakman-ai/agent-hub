/**
 * Worker-thread entry for {@link buildScanTree}: the tree is built from
 * untrusted files (read, lexed, parsed by WebAssembly), so it runs here under
 * the heap limits and deadline `prepareScanTree` sets, never on the Hub's
 * main thread.
 */

import { parentPort, workerData } from 'worker_threads';
import { ScanTreeError, buildScanTree, type ScanTreeEngine } from './scan-tree.js';

interface Input {
  engine: ScanTreeEngine;
  src: string;
  dest: string;
}

const { engine, src, dest } = workerData as Input;

buildScanTree(engine, src, dest).then(
  (report) => parentPort?.postMessage({ ok: true, report }),
  (err: unknown) =>
    parentPort?.postMessage({
      ok: false,
      tree: err instanceof ScanTreeError,
      message: err instanceof Error ? err.message : String(err),
    }),
);
