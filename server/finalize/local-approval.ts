/**
 * When a reviewer approval given on a desktop-run session's machine stands
 * in for a Hub review.
 *
 * A desktop-run session is rebased and reviewed on its machine by a
 * review-only run (`mode = 'review'`, `runner_machine_id` set). After that
 * run approves, the session is handed to the Hub, whose run starts with the
 * approval's id in `local_approval_run_id`. The Hub skips its own review only
 * while its post-rebase head is exactly the commit the machine approved.
 * Anything else (a commit added after approval, a rebase that moved the head,
 * a fix round) means the Hub reviews the new head.
 *
 * The check reads the approval row back from the database every time; an id
 * passed in by a caller is never trusted on its own.
 */
import type { FinalizeRunRow } from '../types.js';

interface RunLookup {
  getFinalizeRun: { get(id: string): unknown };
}

/** The machine run that approved `headSha` for this session, or null. */
export function findReusableLocalApproval(
  stmts: RunLookup,
  args: {
    approvalRunId: string | null | undefined;
    sessionId: string | null;
    projectId: string;
    headSha: string;
  },
): FinalizeRunRow | null {
  if (!args.approvalRunId || !args.sessionId || !args.headSha) return null;
  const row = stmts.getFinalizeRun.get(args.approvalRunId) as FinalizeRunRow | undefined;
  if (!row || !isLocalApproval(row)) return null;
  if (row.session_id !== args.sessionId || row.project_id !== args.projectId) return null;
  return row.validated_head_sha === args.headSha ? row : null;
}

/** A machine review run that ended approved and parked, unpushed. */
export function isLocalApproval(row: FinalizeRunRow): boolean {
  return (
    !!row.runner_machine_id &&
    row.mode === 'review' &&
    row.status === 'ready_to_push' &&
    row.reviewer_verdict === 'approved' &&
    !!row.validated_head_sha
  );
}

/**
 * The session's latest review run, when it is a machine approval of `headSha`.
 * A later Finalize press on an unchanged head continues from it.
 */
export function latestLocalApprovalFor(
  stmts: { getLatestReviewRunForSession: { get(sessionId: string): unknown } },
  sessionId: string,
  headSha: string,
): FinalizeRunRow | null {
  const row = stmts.getLatestReviewRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  if (!row || !isLocalApproval(row)) return null;
  return row.validated_head_sha === headSha ? row : null;
}
