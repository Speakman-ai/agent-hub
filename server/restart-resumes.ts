/**
 * The turns a Hub restart interrupted, from the boot that found them until
 * their work has moved on.
 *
 * A turn that was working for a Finalize run keeps that run here too. While the
 * row exists the boot re-trigger leaves the run alone, so the turn goes first
 * and Finalize starts when it ends. The row is in the database because a second
 * restart must find both again.
 *
 *   waiting  the turn has not started again yet
 *   started  it did; the normal auto-start at its end picks the run up
 *   owed     another turn took its place: no resume, but the clean end of that
 *            turn starts Finalize past the interrupted run
 *   stopped  a person stopped the turn: nothing follows, also not after another
 *            restart, until the next turn makes it `owed`
 *   gave_up  it will not be resumed; Finalize goes on without it
 */
import type { InterruptedFinalizeRun } from './finalize/boot-retrigger.js';
import { isHubInterruptionNotice } from './restart-resume-notice.js';
import type {
  ActiveTaskRow,
  FinalizeReviewFindingRow,
  FinalizeReviewRoundRow,
  FinalizeRunRow,
  MessageRow,
  RestartResumeRow,
  RestartResumeState,
  Stmts,
} from './types.js';

/** How long Finalize waits for an interrupted turn that cannot start. */
export const RESUME_START_LIMIT_MS = 5 * 60_000;

export function getRestartResume(stmts: Stmts, sessionId: string): RestartResumeRow | null {
  return (stmts.getRestartResume?.get(sessionId) as RestartResumeRow | undefined) ?? null;
}

export function listRestartResumes(stmts: Stmts): RestartResumeRow[] {
  return stmts.listRestartResumes.all() as RestartResumeRow[];
}

export function setRestartResumeState(
  stmts: Stmts,
  sessionId: string,
  state: RestartResumeState,
): void {
  stmts.setRestartResumeState.run(state, sessionId);
}

export function deleteRestartResume(stmts: Stmts, sessionId: string): void {
  stmts.deleteRestartResume.run(sessionId);
}

export function saveRestartResume(
  stmts: Stmts,
  row: Omit<RestartResumeRow, 'run_id' | 'run_card_id' | 'run_project_id' | 'run_head_sha'> & {
    run: InterruptedFinalizeRun | null;
  },
): void {
  stmts.saveRestartResume.run(
    row.session_id,
    row.agent_id,
    row.content,
    row.work,
    row.notice_message_id,
    row.state,
    row.interrupted_at,
    row.run?.runId ?? null,
    row.run?.cardId ?? null,
    row.run?.projectId ?? null,
    row.run?.headSha ?? null,
  );
}

function latestRun(stmts: Stmts, sessionId: string): FinalizeRunRow | undefined {
  return stmts.getLatestFinalizeRunForSession?.get(sessionId) as FinalizeRunRow | undefined;
}

/** The run the turn was working for, unless a newer run has replaced it. */
export function heldRunOf(
  stmts: Stmts,
  row: RestartResumeRow | null,
): InterruptedFinalizeRun | null {
  if (!row?.run_id || !row.run_card_id || !row.run_project_id || !row.run_head_sha) return null;
  if (latestRun(stmts, row.session_id)?.id !== row.run_id) return null;
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    cardId: row.run_card_id,
    projectId: row.run_project_id,
    headSha: row.run_head_sha,
  };
}

/** The interrupted runs nobody holds: those the boot re-trigger starts itself. */
export function runsNotHeldByATurn(
  stmts: Stmts,
  interrupted: InterruptedFinalizeRun[],
): InterruptedFinalizeRun[] {
  return interrupted.filter((run) => getRestartResume(stmts, run.sessionId)?.run_id !== run.runId);
}

/**
 * Why a resume is no longer true, or null while it is. Only what happened after
 * the interruption counts: a turn may well have been working in a session that
 * had been pushed before.
 */
export type ResumeObsolete = 'pushed' | 'newer_run' | 'later_turn';

export function resumeObsoleteReason(stmts: Stmts, row: RestartResumeRow): ResumeObsolete | null {
  const pushed = stmts.getPushedFinalizeRunForSession.get(row.session_id) as
    | FinalizeRunRow
    | undefined;
  if (pushed && (pushed.ended_at ?? 0) >= row.interrupted_at) return 'pushed';
  if (stmts.getPushAfterMessage.get(row.session_id, row.notice_message_id)) return 'pushed';
  if (row.run_id && !heldRunOf(stmts, row)) return 'newer_run';
  const replies = stmts.listAgentRepliesAfterMessage.all(
    row.session_id,
    row.agent_id,
    row.notice_message_id,
  ) as Array<Pick<MessageRow, 'content'>>;
  return replies.some((m) => !isHubInterruptionNotice(m.content)) ? 'later_turn' : null;
}

function findingLine(f: FinalizeReviewFindingRow): string {
  const lines =
    f.line_start == null
      ? ''
      : f.line_end == null || f.line_end === f.line_start
        ? `:${f.line_start}`
        : `:${f.line_start}-${f.line_end}`;
  return `- ${f.file_path}${lines}: ${f.body}`;
}

/**
 * What the interrupted turn was asked to do, for its second start. For a fix
 * turn that is the fix message from the transcript, since the task row may hold
 * a cut-off copy or only the last hop of the turn, plus every finding of the
 * review round that neither contains.
 */
export function interruptedWork(
  stmts: Stmts,
  task: Pick<ActiveTaskRow, 'session_id' | 'prompt'>,
  run: InterruptedFinalizeRun | null,
): string {
  if (!run) return task.prompt;
  const message = stmts.getLatestFinalizeDispatchMessage.get(task.session_id, run.runId) as
    | MessageRow
    | undefined;
  const sent = message?.content.trim() ?? '';
  const stored = task.prompt.trim();
  // The same message twice, one of them cut off: the longer one is whole.
  const work = !sent || stored.startsWith(sent) ? stored : sent;

  // Anything but a review fix (a red check, a merge conflict) comes after the
  // findings of the last round were dealt with.
  if (message && !/"reviewerThreadCount":[1-9]/.test(message.metadata ?? '')) return work;
  const round = stmts.getLatestFinalizeReviewRoundForRun.get(run.runId) as
    | FinalizeReviewRoundRow
    | undefined;
  if (round?.verdict !== 'changes_requested') return work;
  const missing = (
    stmts.listFinalizeReviewFindingsForRound.all(
      run.runId,
      round.round,
    ) as FinalizeReviewFindingRow[]
  ).filter((f) => !f.deferred_card_id && !work.includes(f.body.trim()));
  if (missing.length === 0) return work;
  return `${work}\n\nFindings of the same review that are missing above:\n${missing.map(findingLine).join('\n')}`;
}
