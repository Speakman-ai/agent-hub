/**
 * Change the shape of the review loop when one file keeps failing review.
 *
 * Root-cause escalation (`review-cluster-tracker.ts`) only words the fix turn
 * differently, so a file whose every round turns up one more unhandled case can
 * loop until the budget runs out. Once escalation has fired for a file and the
 * next round blocks on that file again:
 *
 *   1. the round after it is a sweep: the reviewer is asked to list every
 *      remaining failure of that kind in the file in one pass, and
 *   2. if a round after the sweep still blocks on the file, the run stops and a
 *      person decides (`convergence-choice.ts`).
 *
 * Everything is derived from `finalize_review_rounds` and
 * `finalize_review_findings`; nothing is kept in memory. Pure module: no I/O.
 */
import type { FinalizeReviewFindingRow, FinalizeReviewRoundRow } from '../types.js';
import {
  findingBodySimilarity,
  laterFindingStillRaises,
  STILL_RAISED_BODY_SIMILARITY,
} from './review-history.js';
import { acceptedFindingNote } from './late-finding-note.js';
import { findingSeverity, sanitizeUntrustedLine, sanitizeUntrustedText } from './review-dispute.js';
import {
  blocksItsRound,
  LATE_FINDING_BLOCKING_SEVERITY,
  parseFileList,
  UNANCHORED_FINDING_PATHS,
} from './review-round-scope.js';

export const REVIEW_NOT_CONVERGING_REASON = 'review_not_converging' as const;

/** Earlier findings quoted per swept file, newest kept. */
const SWEEP_FINDINGS_PER_FILE = 12;
const SWEEP_FINDING_LIMIT = 400;

export type ConvergenceRound = Pick<FinalizeReviewRoundRow, 'round' | 'verdict' | 'sweep_files'>;
export type ConvergenceFinding = Pick<
  FinalizeReviewFindingRow,
  'round' | 'file_path' | 'line_start' | 'line_end' | 'body' | 'category' | 'cluster_key'
>;

export interface ReviewSweepFile {
  file: string;
  /** Rounds in a row that blocked on the file. */
  rounds: number[];
  /** What those rounds raised in the file, oldest first. */
  findings: ConvergenceFinding[];
}

export interface StuckReview {
  files: string[];
  /** Most rounds in a row any of the files blocked. */
  rounds: number;
}

/** The findings of one round that kept it at `changes_requested`. */
export function blockingFindings<T extends ConvergenceFinding>(
  findings: readonly T[],
  round: number,
): T[] {
  return findings.filter((f) => f.round === round && Boolean(f.cluster_key) && blocksItsRound(f));
}

/**
 * Per file the latest round blocks on, the unbroken run of rounds ending there
 * that block on it too. An approval, or a round that leaves the file alone,
 * breaks the run.
 */
function blockedStreaks(
  rounds: readonly ConvergenceRound[],
  findings: readonly ConvergenceFinding[],
): Map<string, ConvergenceRound[]> {
  const streaks = new Map<string, ConvergenceRound[]>();
  const open = new Set<string>();
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const round = rounds[i]!;
    if (round.verdict !== 'changes_requested') break;
    const files = new Set(blockingFindings(findings, round.round).map((f) => f.cluster_key!));
    if (i === rounds.length - 1) {
      for (const f of files) {
        if (UNANCHORED_FINDING_PATHS.has(f)) continue;
        open.add(f);
        streaks.set(f, []);
      }
    }
    for (const f of [...open]) {
      if (files.has(f)) streaks.get(f)!.unshift(round);
      else open.delete(f);
    }
    if (open.size === 0) break;
  }
  return streaks;
}

const sweptIn = (streak: readonly ConvergenceRound[], file: string): number =>
  streak.findIndex((r) => parseFileList(r.sweep_files).includes(file));

/**
 * Files the next review round must sweep: escalation fired for them
 * (`escalationRounds` rounds in a row) and one more round blocked on them.
 */
export function planReviewSweep(
  rounds: readonly ConvergenceRound[],
  findings: readonly ConvergenceFinding[],
  escalationRounds: number,
): ReviewSweepFile[] {
  const out: ReviewSweepFile[] = [];
  for (const [file, streak] of blockedStreaks(rounds, findings)) {
    if (streak.length <= escalationRounds || sweptIn(streak, file) >= 0) continue;
    out.push({
      file,
      rounds: streak.map((r) => r.round),
      findings: streak.flatMap((r) =>
        blockingFindings(findings, r.round).filter((f) => f.cluster_key === file),
      ),
    });
  }
  return out;
}

/**
 * Files still blocking in a round after their sweep. The sweep round itself
 * does not count: what it lists gets one fix turn.
 */
export function findStuckReview(
  rounds: readonly ConvergenceRound[],
  findings: readonly ConvergenceFinding[],
): StuckReview | null {
  const files: string[] = [];
  let longest = 0;
  for (const [file, streak] of blockedStreaks(rounds, findings)) {
    const swept = sweptIn(streak, file);
    if (swept < 0 || swept === streak.length - 1) continue;
    files.push(file);
    longest = Math.max(longest, streak.length);
  }
  return files.length > 0 ? { files, rounds: longest } : null;
}

export function formatSpot(f: {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
}): string {
  if (f.line_start === null) return f.file_path;
  const end = f.line_end ?? f.line_start;
  return end === f.line_start
    ? `${f.file_path}:${f.line_start}`
    : `${f.file_path}:${f.line_start}-${end}`;
}

/** Reviewer-prompt section for a sweep round, built from what earlier rounds raised. */
export function renderSweepForReviewer(sweep: readonly ReviewSweepFile[]): string {
  if (sweep.length === 0) return '';
  const blocks = sweep.map((s) => {
    const shown = s.findings.slice(-SWEEP_FINDINGS_PER_FILE);
    const left = s.findings.length - shown.length;
    return [
      `### \`${sanitizeUntrustedLine(s.file, 300)}\``,
      '',
      `Rounds ${s.rounds.join(', ')} each blocked on this file. They raised:`,
      '',
      ...(left > 0 ? [`- (${left} earlier finding${left === 1 ? '' : 's'} not shown)`] : []),
      ...shown.map(
        (f) =>
          `- round ${f.round}, ${f.category}, \`${sanitizeUntrustedLine(formatSpot(f), 300)}\`: ${sanitizeUntrustedText(
            f.body.replace(/\s+/g, ' '),
            SWEEP_FINDING_LIMIT,
          )}`,
      ),
    ].join('\n');
  });
  return `## Sweep round

The fixes so far each closed one case, and the next round found another in the
same file. This round has to end that. For each file below:

1. Name the class of failure its findings have in common.
2. Read the whole file in the worktree, not only the diff, and follow what it
   calls where the class depends on it.
3. List **every** remaining input, path or state that still fails that way, in
   this one pass. Give each its own finding, anchored and scored as usual. Do
   not stop at the first, and do not hold any back for a later round.

Everything you list here counts, also on lines that did not change. A failure
you leave out will not block a later round unless its lines change or it is
serious (${LATE_FINDING_BLOCKING_SEVERITY} or higher). If nothing remains, raise nothing on the file. Review
the rest of the change as usual.

${blocks.join('\n\n')}
`;
}

/** What a person agreed to ship as follow-up work. */
export interface AcceptedReview {
  /** Files the loop was stuck on. */
  files: string[];
  findings: ConvergenceFinding[];
}

/**
 * True when a person already agreed to ship with this finding. A serious or
 * unscored one counts only when it says the same thing as an accepted finding:
 * sharing its file or lines is not enough to wave through a new defect.
 */
function isAccepted(
  f: Pick<ConvergenceFinding, 'file_path' | 'line_start' | 'line_end' | 'body'>,
  accepted: AcceptedReview,
): boolean {
  const file = f.file_path.trim();
  const restated = accepted.findings.some(
    (a) =>
      a.file_path.trim() === file &&
      findingBodySimilarity(a.body, f.body) >= STILL_RAISED_BODY_SIMILARITY,
  );
  if (restated) return true;
  const score = findingSeverity(f.body);
  if (score === null || score >= LATE_FINDING_BLOCKING_SEVERITY) return false;
  return (
    accepted.files.includes(file) || accepted.findings.some((a) => laterFindingStillRaises(a, f))
  );
}

/**
 * Turn findings a person accepted into notes, which the run files as follow-up
 * cards. The verdict drops to `approved` only when nothing else blocks.
 */
export function waiveAcceptedFindings<
  T extends Pick<ConvergenceFinding, 'file_path' | 'line_start' | 'line_end' | 'body'>,
>(args: {
  verdict: 'approved' | 'changes_requested';
  threads: readonly T[];
  accepted: AcceptedReview | null;
}): { verdict: 'approved' | 'changes_requested'; threads: T[] } {
  const { verdict, accepted } = args;
  if (!accepted || verdict !== 'changes_requested') return { verdict, threads: [...args.threads] };
  let waived = 0;
  let blocking = 0;
  const threads = args.threads.map((t) => {
    if (!blocksItsRound(t)) return t;
    if (!isAccepted(t, accepted)) {
      blocking += 1;
      return t;
    }
    waived += 1;
    return { ...t, body: `${t.body}${acceptedFindingNote()}` };
  });
  return { verdict: waived > 0 && blocking === 0 ? 'approved' : verdict, threads };
}

/** Reviewer-prompt section naming what a person already accepted. */
export function renderAcceptedForReviewer(accepted: AcceptedReview): string {
  const items = accepted.findings.map(
    (f) =>
      `- \`${sanitizeUntrustedLine(formatSpot(f), 300)}\`: ${sanitizeUntrustedText(
        f.body.replace(/\s+/g, ' '),
        SWEEP_FINDING_LIMIT,
      )}`,
  );
  return `## Accepted as follow-up work

A person decided to ship this change with the findings below tracked on
follow-up cards. Do not raise them again. Review the rest as usual.

${items.join('\n')}
`;
}
