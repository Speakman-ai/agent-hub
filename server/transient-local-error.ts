/**
 * Failures of the machine rather than of the work: no processes, memory or
 * file handles left, or another git process holding a lock. The same command
 * can succeed a moment later.
 */

const EXHAUSTION_CODES = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE']);
const EXHAUSTION_OUTPUT =
  /(?:cannot|can't|unable to) fork|fork: retry|resource temporarily unavailable|cannot allocate memory|out of memory|too many open files|\bspawn\b.*\b(?:EAGAIN|ENOMEM|EMFILE|ENFILE)\b/i;
/** `index.lock`, a ref lock or the config lock, held by another git process. */
const GIT_LOCK_BUSY =
  /unable to create '[^'\n]*\.lock': File exists|could not lock config file [^\n]*: File exists/i;

export function isExhaustionCode(code: unknown): boolean {
  return EXHAUSTION_CODES.has(String(code));
}

export function isExhaustionOutput(text: string): boolean {
  return EXHAUSTION_OUTPUT.test(text);
}

export function isTransientGitOutput(text: string): boolean {
  return isExhaustionOutput(text) || GIT_LOCK_BUSY.test(text);
}

/**
 * Whether a failed command can simply be run again. Follows `cause`, so
 * wrappers keep the answer. Judges what the command printed, never its
 * arguments: `Command failed: gh pr create --title "Fix out of memory"` is
 * not a transient failure.
 */
export function isTransientLocalError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const e = current as {
      code?: unknown;
      stderr?: unknown;
      result?: { stderr?: unknown };
      message?: unknown;
      cause?: unknown;
    };
    if (isExhaustionCode(e.code)) return true;
    if (e.cause) {
      current = e.cause;
      continue;
    }
    const stderr = String(e.stderr || e.result?.stderr || '');
    if (stderr) return isTransientGitOutput(stderr);
    const message = String(e.message ?? '');
    return !message.startsWith('Command failed') && isTransientGitOutput(message);
  }
  return false;
}
