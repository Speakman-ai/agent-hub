/**
 * Hands the issues that just got errors from the log writer to whoever listens,
 * after the records are committed. The counterpart of `log-tail.ts` for issues.
 */

/** `new`: the issue's first error. `returned`: an error after it was resolved. */
export type LogIssueSignalKind = 'new' | 'returned';

export interface LogIssueActivity {
  projectId: string;
  issueId: string;
  /** Null for one more error of a known issue. */
  signal: LogIssueSignalKind | null;
}

export type LogIssueListener = (issues: readonly LogIssueActivity[]) => void;

const listeners = new Set<LogIssueListener>();

export function subscribeLogIssueActivity(listener: LogIssueListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Never throws: a listener must not fail the writer. */
export function publishLogIssueActivity(issues: readonly LogIssueActivity[]): void {
  for (const listener of listeners) {
    try {
      listener(issues);
    } catch (err) {
      console.warn('[log-issues] listener failed:', err instanceof Error ? err.message : err);
    }
  }
}
