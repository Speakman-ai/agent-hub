/** Causes already logged, so a table that is broken for good says so once. */
const logged = new Set<string>();

/**
 * Do something a QA run can go on without, such as remembering which login was
 * typed. A failure is logged once per cause and gives undefined. Not for
 * anything that decides a result: storing a verdict has to fail loudly.
 */
export function qaBestEffort<T>(what: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    const cause = `${what}: ${err instanceof Error ? err.message : String(err)}`;
    if (!logged.has(cause)) {
      logged.add(cause);
      console.error(`[qa] ${what} failed; QA goes on without it:`, err);
    }
    return undefined;
  }
}
