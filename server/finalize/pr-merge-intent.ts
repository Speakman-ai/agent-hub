/**
 * Merge intent for a Finalize-pushed PR.
 *
 * A session at "Auto Merge" pushes its PR and asks for a merge. When that
 * merge can't land yet (the PR conflicts with a base that moved, or its
 * checks are still running), the intent has to survive until a later push
 * or a checks-passed event can finish it. The session row can't carry it:
 * the post-push lock (`post-push-session-lock.ts`) resets every pushed
 * session to `manual`. So each pushed run stamps the level it pushed under
 * (`finalize_runs.pushed_automation_level`), and a PR has merge intent when
 * any push to it was stamped `merge`.
 *
 * The resolve session auto-resolve starts for a stale PR runs at "Build and
 * Push"; when it pushes a green head, the intent recorded by the original
 * push makes the same automated merge fire, through the same gates.
 */
import { randomUUID } from 'crypto';
import type { BroadcastFn, FinalizeRunRow, MessageRow, SessionRow, Stmts } from '../types.js';
import { parseLocalShipUrl } from '../../shared/utils/localShipRef.js';
import { parseFinalizeAutomation, type FinalizeAutomationLevel } from './automation.js';

type IntentStmts = Pick<Stmts, 'listPushedFinalizeRunsByPrUrl' | 'getSession'>;

/**
 * Record the level a run pushed under, whether automation made the push (or a
 * person's Push stood in for it), and its push order. Call before the
 * post-push lock resets the level. Best-effort: {@link readPrMergeIntent}
 * refuses an automated merge for a PR with an unstamped push among several,
 * so a missing stamp only drops a merge and must not fail a push that landed.
 */
export function stampPushedAutomationLevel(
  stmts: Partial<Pick<Stmts, 'setFinalizeRunPushedAutomationLevel'>>,
  runId: string,
  session: Pick<SessionRow, 'finalize_automation'> | null | undefined,
  automated = false,
): void {
  const level = parseFinalizeAutomation(session?.finalize_automation);
  try {
    stmts.setFinalizeRunPushedAutomationLevel?.run(level, automated ? 1 : 0, runId);
  } catch (err) {
    console.warn(
      `[finalize-push] could not record the automation level for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function runLevel(stmts: IntentStmts, run: FinalizeRunRow): FinalizeAutomationLevel {
  if (run.pushed_automation_level) return parseFinalizeAutomation(run.pushed_automation_level);
  // Pushed before the stamp existed: the session's level is the best we have.
  if (!run.session_id) return 'manual';
  const session = stmts.getSession.get(run.session_id) as SessionRow | undefined;
  return parseFinalizeAutomation(session?.finalize_automation);
}

export interface PrMergeIntent {
  /** Some push to this PR was made at "Auto Merge". */
  merge: boolean;
  /** Session of the first push (the one that opened the PR). */
  originSessionId: string | null;
  /**
   * Session of the latest push (the one that produced the current head).
   * Null when that can't be established; an automated merge must not land then.
   */
  headSessionId: string | null;
}

export function readPrMergeIntent(stmts: IntentStmts, prUrl: string): PrMergeIntent {
  const runs = stmts.listPushedFinalizeRunsByPrUrl.all(prUrl) as FinalizeRunRow[];
  // Which push produced the head is only known from pushed_seq. A push whose
  // stamp failed (or predates it) leaves that unknown once a PR has several
  // pushes, and guessing could aim the land guard at the wrong session's
  // turn, so there is no automated merge then.
  const headKnown = runs.length <= 1 || runs.every((r) => r.pushed_seq != null);
  return {
    merge: headKnown && runs.some((r) => runLevel(stmts, r) === 'merge'),
    originSessionId: runs[0]?.session_id ?? null,
    headSessionId: headKnown ? (runs[runs.length - 1]?.session_id ?? null) : null,
  };
}

/**
 * Land guard for an automated merge, bound to the exact commit about to land:
 * the sessions whose Finalize runs published it (recorded before the push
 * reached the remote) must be known and their last turns clean. A head with
 * no recorded publisher, such as one pushed outside Finalize, is refused.
 */
export function headPushRefusal(
  stmts: Pick<Stmts, 'listFinalizeRunsByPushedHeadSha' | 'getSession'>,
  projectId: string,
  headSha: string | undefined,
): string | null {
  if (!headSha) return "can't tell which commit is landing";
  const runs = stmts.listFinalizeRunsByPushedHeadSha.all(projectId, headSha) as Array<{
    session_id: string;
  }>;
  const owners = new Set(runs.map((r) => r.session_id));
  if (owners.size === 0) {
    return `no Finalize push of ${headSha.slice(0, 12)} is on record`;
  }
  for (const id of owners) {
    const s = stmts.getSession.get(id) as SessionRow | undefined;
    if (!s) return `session ${id.slice(0, 8)} that pushed this commit is gone`;
    if (s.last_turn_error) {
      return "the session's last turn ended in an error";
    }
  }
  return null;
}

/**
 * Broadcast when an automated merge of a Finalize-pushed PR was refused and the
 * PR waits for a person. The notification fan-out turns it into an inbox entry
 * for the session owner.
 */
export const AUTO_MERGE_BLOCKED_EVENT = 'finalize_auto_merge_blocked';

/** Why an automated push left its PR open, phrased for the session timeline. */
export type PrWaitReason =
  | { kind: 'manual_merge' }
  | { kind: 'person_push' }
  | { kind: 'turn_error' }
  | { kind: 'checks_pending' }
  | { kind: 'blocked'; detail: string };

const TURN_ON_AUTO_MERGE = 'turn on auto-merge on the PR page to have it merge by itself.';

/**
 * How a person gives a PR that nothing merges automatically its merge back,
 * including what has to be true first. Null while automation still merges it.
 */
function autoMergeRecovery(reason: PrWaitReason): string | null {
  switch (reason.kind) {
    case 'manual_merge':
    case 'person_push':
      return `Or ${TURN_ON_AUTO_MERGE}`;
    case 'turn_error':
      return `Check that the work is complete first, then merge it or ${TURN_ON_AUTO_MERGE}`;
    case 'blocked':
      return (
        'If a conflict, a failed check, a missing review or a held QA result is in the way, fix ' +
        `that first. Then merge it or ${TURN_ON_AUTO_MERGE}`
      );
    case 'checks_pending':
      return null;
  }
}

function waitText(reason: PrWaitReason): string {
  switch (reason.kind) {
    case 'manual_merge':
      return 'Pushed. Merge is manual for this session, so the PR waits for someone to merge it.';
    case 'person_push':
      return 'Pushed by hand, so nothing merges it automatically. The PR waits for someone to merge it.';
    case 'turn_error':
      return (
        "Pushed. The session's last turn ended in an error, so automation won't merge it. " +
        'The PR waits for someone to merge it.'
      );
    case 'checks_pending':
      return "Pushed. Auto-merge is waiting for the PR's checks to pass, then it merges.";
    case 'blocked':
      return `Pushed. Auto-merge didn't go through (${reason.detail}), so the PR waits for someone to merge it.`;
  }
}

export function prAwaitingMergeText(reason: PrWaitReason, prUrl: string): string {
  // A branch shipped to a local repo has no PR page to turn auto-merge on.
  const recovery = parseLocalShipUrl(prUrl) ? null : autoMergeRecovery(reason);
  return recovery ? `${waitText(reason)} ${recovery}` : waitText(reason);
}

/**
 * Post the waiting message on every given session (deduplicated). A plain
 * system message: web and mobile render it as a centered timeline note.
 */
export function writePrAwaitingMergeTimeline(
  deps: {
    stmts: Pick<Stmts, 'addMessage' | 'touchSession' | 'getMessageById'>;
    broadcast: BroadcastFn;
  },
  args: { sessionIds: Array<string | null | undefined>; prUrl: string; reason: PrWaitReason },
): void {
  const content = prAwaitingMergeText(args.reason, args.prUrl);
  const metadata = JSON.stringify({
    kind: 'pr_awaiting_merge',
    reason: args.reason.kind,
    prUrl: args.prUrl,
    ...(args.reason.kind === 'blocked' ? { detail: args.reason.detail } : {}),
  });
  const seen = new Set<string>();
  for (const sessionId of args.sessionIds) {
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const id = randomUUID();
    try {
      deps.stmts.addMessage.run(
        id,
        sessionId,
        'system',
        content,
        null,
        null,
        null,
        metadata,
        null,
        null,
        null,
      );
      deps.stmts.touchSession.run(sessionId);
      const row = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
      if (row) deps.broadcast({ type: 'message', sessionId, message: row });
    } catch (err) {
      console.warn(
        `[finalize-automation] could not post the PR waiting note on session=${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/**
 * A person made a push that automation would not have made (that one goes
 * through `pushReadyRunAsPerson`). Only one kind is followed by an automated
 * merge: a Finalize push that skipped its gates ("push anyway") to a PR with
 * Auto Merge intent. PR CI runs on that head and the checks-passed retry
 * merges it. A validated head runs no PR CI, and a push with no Finalize run
 * leaves no record of who published the head, so nothing automated merges
 * those. Say which, on this session and on the one that opened the PR.
 */
export function notePersonPushWaiting(
  deps: {
    stmts: Pick<
      Stmts,
      | 'addMessage'
      | 'touchSession'
      | 'getMessageById'
      | 'listPushedFinalizeRunsByPrUrl'
      | 'getSession'
    >;
    broadcast: BroadcastFn;
  },
  sessionId: string,
  prUrl: string | null | undefined,
  push: { finalizeRun: boolean; gatesSkipped: boolean },
): void {
  if (!prUrl) return;
  let intent: PrMergeIntent | null = null;
  try {
    intent = readPrMergeIntent(deps.stmts, prUrl);
  } catch {
    /* fall back to the waiting note on the pushing session */
  }
  const autoMergeFollows = push.finalizeRun && push.gatesSkipped && intent?.merge === true;
  writePrAwaitingMergeTimeline(deps, {
    sessionIds: [sessionId, intent?.originSessionId],
    prUrl,
    reason: autoMergeFollows ? { kind: 'checks_pending' } : { kind: 'person_push' },
  });
}
