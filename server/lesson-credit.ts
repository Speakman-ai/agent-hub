/**
 * Credit skill lessons and memory entries with the Finalize outcome of the
 * sessions they were injected into.
 *
 * The counters are correlation, not proof: a lesson on a skill used for hard
 * tasks collects harmful counts for reasons unrelated to it. So the review
 * flag needs a minimum sample and a clear margin, and nothing is ever retired
 * automatically; a person decides.
 *
 * The rule itself is {@link creditVerdictForOutcome}, a pure function of the
 * run outcome, so it can change without touching storage.
 */
import path from 'path';
import type { FinalizeReviewFindingRow, FinalizeRunRow, Stmts } from './types.js';
import { listSkillLessons, bumpSkillLessonCountersAt } from './skill-improvement.js';
import { bumpMemoryEntryCounters, getInjectedMemoryEntryIds } from './memory-entries.js';
import { OUTCOME_PASS_STATUSES } from './finalize/outcomes-report.js';

export type CreditVerdict = 'helpful' | 'harmful';

export interface CreditOutcomeInput {
  finalStatus: string | null;
  failureReason: string | null;
  /** Fix dispatches in the run; null when unknown. */
  fixRoundCount: number | null;
  /** A review finding was raised again in a later round of the run. */
  repeatedReviewFinding: boolean;
}

export interface CreditDecision {
  verdict: CreditVerdict | null;
  reason:
    | 'passed_first_try'
    | 'fix_no_progress'
    | 'repeated_review_finding'
    | 'not_settled'
    | 'infra_or_cancelled'
    | 'no_signal';
}

/** Statuses that end a run. Anything else has not settled yet. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  ...OUTCOME_PASS_STATUSES,
  'failed',
  'timed_out',
  'infra_error',
  'cancelled',
  'stalled_no_response',
  'disputed',
]);

/** Outcomes that say nothing about the agent's work. */
const NEUTRAL_STATUSES: ReadonlySet<string> = new Set(['infra_error', 'cancelled']);

/**
 * The crediting rule. Helpful: passed with zero fix rounds. Harmful: ended in
 * `fix_no_progress`, or a review finding was still raised in a later round.
 * Everything else (passed after fixes, cancelled, infra errors, timeouts,
 * failures without either signal) credits nothing.
 */
export function creditVerdictForOutcome(o: CreditOutcomeInput): CreditDecision {
  const status = o.finalStatus ?? '';
  if (!TERMINAL_STATUSES.has(status)) return { verdict: null, reason: 'not_settled' };
  if (NEUTRAL_STATUSES.has(status)) return { verdict: null, reason: 'infra_or_cancelled' };
  if (o.failureReason === 'fix_no_progress') {
    return { verdict: 'harmful', reason: 'fix_no_progress' };
  }
  if (o.repeatedReviewFinding) return { verdict: 'harmful', reason: 'repeated_review_finding' };
  if (OUTCOME_PASS_STATUSES.has(status) && o.fixRoundCount === 0) {
    return { verdict: 'helpful', reason: 'passed_first_try' };
  }
  return { verdict: null, reason: 'no_signal' };
}

// Review flag

export const DEFAULT_LESSON_REVIEW_MIN_SAMPLES = 5;
/** Share of credited runs that must be harmful before an entry is flagged. */
export const DEFAULT_LESSON_REVIEW_HARMFUL_SHARE = 2 / 3;

export interface LessonReviewPolicy {
  minSamples: number;
  harmfulShare: number;
}

export interface LessonReviewFlag {
  flagged: boolean;
  /** Credited runs (helpful + harmful). */
  samples: number;
  minSamples: number;
}

function positiveInt(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : fallback;
}

function shareInRange(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) && n > 0.5 && n <= 1 ? n : fallback;
}

/**
 * Policy from `AGENT_HUB_LESSON_REVIEW_MIN_SAMPLES` and
 * `AGENT_HUB_LESSON_REVIEW_HARMFUL_SHARE` (a share in (0.5, 1]). Invalid values
 * use the defaults.
 */
export function resolveLessonReviewPolicy(
  env: NodeJS.ProcessEnv = process.env,
): LessonReviewPolicy {
  return {
    minSamples: positiveInt(
      env.AGENT_HUB_LESSON_REVIEW_MIN_SAMPLES,
      DEFAULT_LESSON_REVIEW_MIN_SAMPLES,
    ),
    harmfulShare: shareInRange(
      env.AGENT_HUB_LESSON_REVIEW_HARMFUL_SHARE,
      DEFAULT_LESSON_REVIEW_HARMFUL_SHARE,
    ),
  };
}

/**
 * Advisory flag: enough credited runs, and harmful ones are a clear majority.
 * Never flags on one or two runs.
 */
export function lessonReviewFlag(
  counts: { helpful: number; harmful: number },
  policy: LessonReviewPolicy = resolveLessonReviewPolicy(),
): LessonReviewFlag {
  const helpful = Math.max(0, counts.helpful || 0);
  const harmful = Math.max(0, counts.harmful || 0);
  const samples = helpful + harmful;
  const flagged =
    samples >= policy.minSamples && harmful > helpful && harmful / samples >= policy.harmfulShare;
  return { flagged, samples, minSamples: policy.minSamples };
}

// Injection record

export interface InjectedLesson {
  skillId: string;
  lessonId: string;
  skillDir: string;
  isFlat: boolean;
}

export interface SessionInjectedEntries {
  lessons: InjectedLesson[];
  memoryIds: string[];
}

interface InjectedLessonRow {
  session_id: string;
  skill_id: string;
  lesson_id: string;
  skill_dir: string;
  is_flat: number;
  injected_at: string;
}

/**
 * Remember the lessons active in a skill when a session loaded it. Bundled
 * default skills have no writable lessons and are skipped. Never throws.
 */
export function recordInjectedSkillLessons(
  stmts: Pick<Stmts, 'insertSessionInjectedLesson'>,
  args: {
    sessionId: string;
    skillId: string;
    skillDir: string;
    isFlat: boolean;
    source: 'project' | 'global' | 'default';
    now?: Date;
  },
): string[] {
  if (args.source === 'default' || !args.sessionId) return [];
  try {
    const ids = listSkillLessons(args.skillDir, args.isFlat, args.skillId)
      .filter((l) => l.status === 'active')
      .map((l) => l.id);
    const at = (args.now ?? new Date()).toISOString();
    for (const id of ids) {
      stmts.insertSessionInjectedLesson.run(
        args.sessionId,
        args.skillId,
        id,
        path.resolve(args.skillDir),
        args.isFlat ? 1 : 0,
        at,
      );
    }
    return ids;
  } catch (err) {
    console.warn(
      `[lesson-credit] could not record lessons for skill ${args.skillId}:`,
      (err as Error).message,
    );
    return [];
  }
}

/**
 * Lesson and memory entry ids injected into a session. Lessons come from the
 * skills the session loaded; memory ids from the workspace's injection record.
 */
export function getSessionInjectedEntries(
  stmts: Pick<Stmts, 'listSessionInjectedLessons'>,
  sessionId: string,
  memoryWorkspace: string | null | undefined,
): SessionInjectedEntries {
  const rows = stmts.listSessionInjectedLessons.all(sessionId) as InjectedLessonRow[];
  return {
    lessons: rows.map((r) => ({
      skillId: r.skill_id,
      lessonId: r.lesson_id,
      skillDir: r.skill_dir,
      isFlat: r.is_flat === 1,
    })),
    memoryIds: memoryWorkspace ? getInjectedMemoryEntryIds(memoryWorkspace, sessionId) : [],
  };
}

// Crediting

export type CreditStmts = Pick<
  Stmts,
  | 'getFinalizeRun'
  | 'listFinalizeReviewFindingsForRun'
  | 'listSessionInjectedLessons'
  | 'insertLessonCredit'
  | 'listPendingLessonCredits'
  | 'markLessonCreditApplied'
  | 'isLessonCreditPending'
>;

export interface CreditResult {
  decision: CreditDecision;
  sessionId: string | null;
  /** Entries whose counter was bumped by this call. */
  lessons: string[];
  memory: string[];
}

interface LessonCreditRow {
  session_id: string;
  entry_kind: 'lesson' | 'memory';
  scope: string;
  entry_id: string;
  verdict: CreditVerdict;
}

/**
 * Credit the entries injected into a run's session with the run's outcome.
 *
 * Two steps, so a credit survives a failed counter write:
 *  1. Claim: insert one `lesson_credits` row per (session, entry). The key
 *     means a session's entries are claimed by its first run with a verdict;
 *     later runs of the same session claim nothing new for them.
 *  2. Apply: write every still-pending claim of the session (including ones
 *     left by an earlier failed pass) to the entry's counter, then mark it
 *     applied. The entry remembers which sessions it counted, so re-applying
 *     a claim whose write landed but whose mark did not changes nothing.
 * Apply runs on every pass, also when this run's outcome gives no verdict.
 */
export function creditSessionOutcome(
  stmts: CreditStmts,
  args: {
    runId: string;
    fixRoundCount: number | null;
    memoryWorkspace?: string | null;
    now?: Date;
    log?: (msg: string) => void;
  },
): CreditResult {
  const log = args.log ?? console.warn;
  const run = stmts.getFinalizeRun.get(args.runId) as FinalizeRunRow | undefined;
  const sessionId = run?.session_id ?? null;
  const findings = run
    ? (stmts.listFinalizeReviewFindingsForRun.all(args.runId) as FinalizeReviewFindingRow[])
    : [];
  const decision = creditVerdictForOutcome({
    finalStatus: run?.status ?? null,
    failureReason: run?.failure_reason ?? null,
    fixRoundCount: args.fixRoundCount,
    repeatedReviewFinding: findings.some((f) => f.still_raised === 1),
  });
  const result: CreditResult = { decision, sessionId, lessons: [], memory: [] };
  if (!sessionId) return result;

  const at = (args.now ?? new Date()).toISOString();
  const injected = getSessionInjectedEntries(stmts, sessionId, args.memoryWorkspace);
  const verdict = decision.verdict;
  if (verdict) {
    for (const l of injected.lessons) {
      stmts.insertLessonCredit.run(
        sessionId,
        'lesson',
        l.skillId,
        l.lessonId,
        verdict,
        args.runId,
        at,
      );
    }
    if (args.memoryWorkspace) {
      for (const id of injected.memoryIds) {
        stmts.insertLessonCredit.run(
          sessionId,
          'memory',
          args.memoryWorkspace,
          id,
          verdict,
          args.runId,
          at,
        );
      }
    }
  }

  const pending = stmts.listPendingLessonCredits.all(sessionId) as LessonCreditRow[];
  if (!pending.length) return result;
  const markApplied = (rows: LessonCreditRow[]) => {
    for (const r of rows) {
      stmts.markLessonCreditApplied.run(at, sessionId, r.entry_kind, r.scope, r.entry_id);
    }
  };
  const isPending = (s: string, kind: 'lesson' | 'memory', scope: string, id: string) =>
    stmts.isLessonCreditPending.get(s, kind, scope, id) !== undefined;
  const skillDirs = new Map<string, InjectedLesson>();
  for (const l of injected.lessons) skillDirs.set(`${l.skillId}\n${l.lessonId}`, l);

  // One counter write per (store, verdict); a failed write leaves its claims pending.
  const groups = new Map<string, LessonCreditRow[]>();
  for (const row of pending) {
    const dir =
      row.entry_kind === 'lesson'
        ? skillDirs.get(`${row.scope}\n${row.entry_id}`)?.skillDir
        : row.scope;
    if (!dir) {
      markApplied([row]);
      continue;
    }
    const key = [row.entry_kind, row.scope, dir, row.verdict].join('\n');
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const rows of groups.values()) {
    const first = rows[0]!;
    const ids = rows.map((r) => r.entry_id);
    try {
      if (first.entry_kind === 'lesson') {
        const lesson = skillDirs.get(`${first.scope}\n${first.entry_id}`)!;
        result.lessons.push(
          ...bumpSkillLessonCountersAt({
            skillDir: lesson.skillDir,
            isFlat: lesson.isFlat,
            skillId: first.scope,
            lessonIds: ids,
            counter: first.verdict,
            sessionId,
            stillPending: (s, id) => isPending(s, 'lesson', first.scope, id),
          }),
        );
      } else {
        result.memory.push(
          ...bumpMemoryEntryCounters(first.scope, ids, first.verdict, sessionId, (s, id) =>
            isPending(s, 'memory', first.scope, id),
          ),
        );
      }
      markApplied(rows);
    } catch (err) {
      log(
        `[lesson-credit] ${first.entry_kind} credit for ${first.scope} left pending (run=${
          args.runId
        }): ${(err as Error).message}`,
      );
    }
  }
  return result;
}

/**
 * The crediting hook for `recordRunCompleted`, or undefined when `stmts`
 * lacks the crediting statements (narrow test doubles).
 */
export function makeOutcomeCreditor(
  stmts: Partial<CreditStmts>,
  log: (msg: string) => void = console.warn,
):
  | ((args: { runId: string; fixRoundCount: number; memoryWorkspace: string | null }) => void)
  | undefined {
  const s = stmts;
  if (
    !s.getFinalizeRun ||
    !s.listFinalizeReviewFindingsForRun ||
    !s.listSessionInjectedLessons ||
    !s.insertLessonCredit ||
    !s.listPendingLessonCredits ||
    !s.markLessonCreditApplied ||
    !s.isLessonCreditPending
  ) {
    return undefined;
  }
  const full = s as CreditStmts;
  return (args) => {
    creditSessionOutcome(full, { ...args, log });
  };
}
