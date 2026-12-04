/**
 * Lets Finalize cancel a running on-demand review of the same session without
 * importing the review service (which imports Finalize modules). Starting
 * Finalize cancels the on-demand review: Finalize reviews the same changes,
 * and two reviewer turns on one worktree would only compete.
 */
type Canceller = (sessionId: string) => boolean;

let canceller: Canceller | null = null;

export function setOnDemandReviewCanceller(fn: Canceller | null): void {
  canceller = fn;
}

const starting = new Map<string, number>();

/**
 * Finalize is starting on the session: cancel a running on-demand review and
 * refuse new ones until the returned release is called. Held from kickoff
 * until the run row exists (Hub) or the machine part ends (desktop), so no
 * review can slip in between the cancel and Finalize's own review.
 */
export function beginFinalizeForSession(sessionId: string): () => void {
  starting.set(sessionId, (starting.get(sessionId) ?? 0) + 1);
  cancelOnDemandReviewForFinalize(sessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (starting.get(sessionId) ?? 1) - 1;
    if (n > 0) starting.set(sessionId, n);
    else starting.delete(sessionId);
  };
}

/** True while a Finalize kickoff for the session holds the exclusion. */
export function finalizeStartingForSession(sessionId: string): boolean {
  return starting.has(sessionId);
}

/** Cancel the session's on-demand review, if one runs; true when one was cancelled. */
export function cancelOnDemandReviewForFinalize(sessionId: string): boolean {
  try {
    return canceller?.(sessionId) ?? false;
  } catch {
    return false;
  }
}
