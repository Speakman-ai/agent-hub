import { mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs';

const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Run `fn` holding a cross-process lock on `filePath`: an
 * `<filePath>.agenthub-lock` directory (mkdir is atomic). A lock older than
 * 30s is treated as abandoned. `fn` must be synchronous.
 */
export function withFileLockSync<T>(filePath: string, fn: () => T, label = 'file'): T {
  const lockDir = `${filePath}.agenthub-lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  for (;;) {
    try {
      mkdirSync(lockDir);
      try {
        return fn();
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      try {
        const ageMs = Date.now() - statSync(lockDir).mtimeMs;
        if (ageMs > STALE_LOCK_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') throw statErr;
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for ${label} lock: ${lockDir}`);
      }
      sleepSync(50);
    }
  }
}

/**
 * Replace `filePath` with `content` atomically: write a sibling temp file,
 * then rename it over the target. A crash or a failed write leaves the
 * previous file intact instead of a truncated one. Callers hold the file's
 * lock, so one temp name per process is enough.
 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* nothing to clean up */
    }
    throw err;
  }
}
