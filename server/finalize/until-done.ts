/**
 * Retry a teardown step until it succeeds, backing off to `capMs`. There is
 * deliberately no attempt limit: giving up would report something gone (or
 * saved) when it isn't. `permanent` errors are rethrown instead, for
 * steps whose caller can finish safely without them. Each failure goes to
 * `report` so the Hub can say what a runner that hasn't let go is stuck on.
 */
export async function untilDone<T>(
  what: string,
  fn: () => Promise<T>,
  firstDelayMs: number,
  capMs: number,
  opts: { permanent?: (err: unknown) => boolean; report?: (line: string) => void } = {},
): Promise<T> {
  let delay = firstDelayMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = (err as Error).message;
      if (opts.permanent?.(err)) {
        const line = `${what} failed for good: ${msg}`;
        console.error(`[runner-agent] ${line}`);
        opts.report?.(line);
        throw err;
      }
      const line = `${what} failed (attempt ${attempt}): ${msg}; retrying in ${delay}ms`;
      console.error(`[runner-agent] ${line}`);
      opts.report?.(line);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, capMs);
    }
  }
}
