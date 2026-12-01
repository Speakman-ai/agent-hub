/**
 * Eval evidence for a pending skill lesson: the skill's evals run on the skill
 * as it is and on the skill with the lesson applied, in the same request, and
 * the two runs are compared case by case.
 *
 * This is evidence for the person reviewing the lesson. Nothing here approves,
 * rejects or retires anything; the only write to the pending record is
 * `evidence.evals`, through setSkillImprovementEvalEvidence, which keeps the
 * status as it is.
 *
 * The lesson text is untrusted (the reflector writes some of them from session
 * traces), so the runner the caller supplies must be a no-tools run. Both
 * skill texts go through the same runner so the comparison is fair.
 *
 * SQL stays portable for the Postgres adapter.
 */
import { createHash, randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import { parseEvals, type SkillEval } from './skill-evals.js';
import {
  buildCandidateSkillInjection,
  runSkillEvals,
  type OneShotRunner,
  type SkillEvalSummary,
} from './skill-eval-runner.js';
import {
  hashEvalDefinitions,
  recordSkillEvalRun,
  toStoredCases,
  type StoredEvalCase,
  type SkillEvalRunRecord,
} from './skill-eval-history.js';
import {
  buildLessonCandidate,
  setSkillImprovementEvalEvidence,
  type LessonEvalCase,
  type LessonEvalEvidence,
  type SkillImprovementRecord,
} from './skill-improvement.js';
import type { SkillInvokePaths } from './skill-invoke.js';

const EVIDENCE_ERROR_MAX = 400;
const redaction = buildRedactionConfig();

function redactAndCap(text: string, max = EVIDENCE_ERROR_MAX): string {
  const value = redactText(text ?? '', redaction).value.trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Path of a skill's evals file, or null for a flat `<id>.md` skill (no evals dir). */
export function skillEvalsPath(skillDir: string, isFlat: boolean): string | null {
  return isFlat ? null : path.join(skillDir, 'evals', 'evals.json');
}

/** The skill's saved evals; an empty list when there are none or the file is invalid. */
export function readSkillEvalsAt(skillDir: string, isFlat: boolean): SkillEval[] {
  const file = skillEvalsPath(skillDir, isFlat);
  if (!file || !existsSync(file)) return [];
  try {
    const parsed = parseEvals(JSON.parse(readFileSync(file, 'utf-8')));
    return parsed.ok ? parsed.evals : [];
  } catch {
    return [];
  }
}

// In-flight guard

const inFlight = new Set<string>();

/**
 * How the last run of each pending item ended, so a client waiting on a run
 * sees it finish even when its evidence could not be stored. In memory: after
 * a restart nothing is running and clients reload anyway.
 */
const lastOutcome = new Map<string, { endedAt: string; error: string | null }>();

function inFlightKey(projectId: string, skillId: string, improvementId: string): string {
  return `${projectId}\u0000${skillId}\u0000${improvementId}`;
}

export function isLessonEvalRunning(
  projectId: string,
  skillId: string,
  improvementId: string,
): boolean {
  return inFlight.has(inFlightKey(projectId, skillId, improvementId));
}

// Staleness

export type LessonEvalStaleReason = 'skill_changed' | 'lesson_changed' | 'evals_changed';

export interface LessonEvalStatus {
  hasEvals: boolean;
  running: boolean;
  /** Null when there is no evidence yet. */
  stale: boolean | null;
  staleReasons: LessonEvalStaleReason[];
  /** When the last run on this server ended, stored or not. */
  lastRunEndedAt: string | null;
  /** Set when the last run ended without storing its evidence. */
  lastRunError: string | null;
}

/**
 * What the review queue shows about a pending record's eval evidence. The
 * merge target is not checked here: the reviewer picks it in the UI, which
 * compares it with `evidence.evals.mergeIntoLessonId`.
 */
export function lessonEvalStatus(args: {
  projectId: string;
  skillId: string;
  skillPath: string;
  isFlat: boolean;
  record: Pick<SkillImprovementRecord, 'id' | 'entry' | 'evidence'>;
}): LessonEvalStatus {
  const evals = readSkillEvalsAt(args.skillPath, args.isFlat);
  const running = isLessonEvalRunning(args.projectId, args.skillId, args.record.id);
  const outcome = lastOutcome.get(inFlightKey(args.projectId, args.skillId, args.record.id));
  const last = { lastRunEndedAt: outcome?.endedAt ?? null, lastRunError: outcome?.error ?? null };
  const evidence = args.record.evidence?.evals;
  if (!evidence) {
    return { hasEvals: evals.length > 0, running, stale: null, staleReasons: [], ...last };
  }
  const reasons: LessonEvalStaleReason[] = [];
  const skillMdPath = args.isFlat ? args.skillPath : path.join(args.skillPath, 'SKILL.md');
  let skillHash: string | null = null;
  try {
    skillHash = hashText(readFileSync(skillMdPath, 'utf-8'));
  } catch {
    skillHash = null;
  }
  if (skillHash !== evidence.skillHash) reasons.push('skill_changed');
  if (hashText(args.record.entry) !== evidence.lessonHash) reasons.push('lesson_changed');
  if (evals.length > 0 && hashEvalDefinitions(evals) !== evidence.evalsHash) {
    reasons.push('evals_changed');
  }
  return {
    hasEvals: evals.length > 0,
    running,
    stale: reasons.length > 0,
    staleReasons: reasons,
    ...last,
  };
}

// Comparison
//
// Only the with-skill variant is compared (it is what the lesson changes). A
// with-skill call that errored is "did not run" (null), never a fail: it is
// left out of the counts and can never be a regression or an improvement.

function caseVerdict(c: StoredEvalCase | undefined): LessonEvalCase['with'] {
  if (!c || c.withSkill.error) return null;
  if (!c.graded) return 'ungraded';
  return c.withSkill.passed ? 'pass' : 'fail';
}

/**
 * Turn the two runs into evidence. Regressions (passed without the lesson,
 * failed with it) come first, then the rest in eval order. Counts cover the
 * graded cases that ran on both sides; there is no single score and no
 * verdict on the lesson.
 */
export function buildLessonEvalComparison(
  withoutRun: { cases: StoredEvalCase[] },
  withRun: { cases: StoredEvalCase[] },
): Pick<
  LessonEvalEvidence,
  | 'total'
  | 'graded'
  | 'withLessonPassed'
  | 'withoutLessonPassed'
  | 'regressions'
  | 'newlyPassing'
  | 'notRun'
  | 'cases'
> {
  const withoutById = new Map(withoutRun.cases.map((c) => [c.evalId, c]));
  const ids = [
    ...withRun.cases.map((c) => c.evalId),
    ...withoutRun.cases
      .map((c) => c.evalId)
      .filter((id) => !withRun.cases.some((c) => c.evalId === id)),
  ];
  const withById = new Map(withRun.cases.map((c) => [c.evalId, c]));
  const cases: LessonEvalCase[] = ids.map((evalId) => {
    const without = caseVerdict(withoutById.get(evalId));
    const withLesson = caseVerdict(withById.get(evalId));
    return {
      evalId,
      without,
      with: withLesson,
      regression: without === 'pass' && withLesson === 'fail',
    };
  });
  const ranBoth = cases.filter((c) => c.without !== null && c.with !== null);
  const graded = ranBoth.filter((c) => c.with !== 'ungraded' && c.without !== 'ungraded');
  const regressions = cases.filter((c) => c.regression);
  return {
    total: cases.length,
    graded: graded.length,
    withLessonPassed: graded.filter((c) => c.with === 'pass').length,
    withoutLessonPassed: graded.filter((c) => c.without === 'pass').length,
    regressions: regressions.map((c) => c.evalId),
    newlyPassing: graded
      .filter((c) => c.without === 'fail' && c.with === 'pass')
      .map((c) => c.evalId),
    notRun: cases.filter((c) => c.without === null || c.with === null).map((c) => c.evalId),
    cases: [...regressions, ...cases.filter((c) => !c.regression)],
  };
}

/**
 * The first error when every with-skill call of a summary errored, so that
 * side produced nothing to compare. Baseline results do not matter here.
 */
function withSkillAllFailed(summary: SkillEvalSummary): string | null {
  if (summary.results.length === 0) return null;
  for (const r of summary.results) if (!r.withSkill.error) return null;
  return summary.results[0]!.withSkill.error ?? null;
}

// Run

export interface LessonEvalTarget {
  projectId: string;
  skillId: string;
  improvementId: string;
  paths: SkillInvokePaths;
  /** The merge target the reviewer picked, as approval would use it. */
  mergeIntoLessonId: string | null;
}

export interface ComputeLessonEvalInput extends LessonEvalTarget {
  runner: OneShotRunner;
  getDb: () => Database.Database;
  engine: string | null;
  model: string | null;
  triggeredBy: string | null;
  historyLimit?: number;
  now?: () => Date;
  log?: (message: string, err: unknown) => void;
}

export class LessonEvalSetupError extends Error {
  constructor(
    readonly code:
      | 'skill_not_found'
      | 'default_readonly'
      | 'improvement_not_found'
      | 'already_reviewed'
      | 'merge_target_invalid'
      | 'no_evals'
      | 'io',
    message: string,
  ) {
    super(message);
  }
}

interface PreparedLessonEval {
  rawSkillMd: string;
  currentInjection: string;
  candidateInjection: string;
  record: SkillImprovementRecord;
  evals: SkillEval[];
}

/** Everything before any model call. Throws LessonEvalSetupError. */
export function prepareLessonEval(target: LessonEvalTarget, now?: Date): PreparedLessonEval {
  const candidate = buildLessonCandidate({
    skillId: target.skillId,
    improvementId: target.improvementId,
    paths: target.paths,
    mergeIntoLessonId: target.mergeIntoLessonId,
    now,
  });
  if (!candidate.ok) throw new LessonEvalSetupError(candidate.code, candidate.error);
  const isFlat = Boolean(candidate.loaded.skillTitle);
  const evals = readSkillEvalsAt(candidate.loaded.skillDir, isFlat);
  if (evals.length === 0) {
    throw new LessonEvalSetupError('no_evals', 'This skill has no evals.');
  }
  return {
    rawSkillMd: candidate.rawSkillMd,
    currentInjection: buildCandidateSkillInjection(candidate.loaded, candidate.currentSkillMd),
    candidateInjection: buildCandidateSkillInjection(candidate.loaded, candidate.candidateSkillMd),
    record: candidate.record,
    evals,
  };
}

function baseEvidence(
  input: Pick<ComputeLessonEvalInput, 'mergeIntoLessonId' | 'engine' | 'model' | 'triggeredBy'>,
  prepared: Pick<PreparedLessonEval, 'rawSkillMd' | 'record' | 'evals'>,
  at: Date,
): LessonEvalEvidence {
  return {
    status: 'complete',
    computedAt: at.toISOString(),
    skillHash: hashText(prepared.rawSkillMd),
    lessonHash: hashText(prepared.record.entry),
    evalsHash: hashEvalDefinitions(prepared.evals),
    mergeIntoLessonId: input.mergeIntoLessonId,
    engine: input.engine,
    model: input.model,
    triggeredBy: input.triggeredBy,
  };
}

/** Evidence for a run that could not happen (no engine, CLI missing, every spawn failed). */
export function failedLessonEvalEvidence(
  input: Pick<ComputeLessonEvalInput, 'mergeIntoLessonId' | 'engine' | 'model' | 'triggeredBy'>,
  prepared: Pick<PreparedLessonEval, 'rawSkillMd' | 'record' | 'evals'>,
  error: string,
  at: Date,
): LessonEvalEvidence {
  return {
    ...baseEvidence(input, prepared, at),
    status: 'failed',
    error: redactAndCap(error),
  };
}

/**
 * Run the evals on both skill texts and build the evidence. Both runs are
 * stored as candidate runs linked to the pending item. Does not write the
 * pending record; the caller does, with setSkillImprovementEvalEvidence.
 */
export async function computeLessonEvalEvidence(
  input: ComputeLessonEvalInput,
  prepared: PreparedLessonEval = prepareLessonEval(input, input.now?.()),
): Promise<LessonEvalEvidence> {
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  const [withoutSummary, withSummary] = await Promise.all([
    runSkillEvals({
      skillId: input.skillId,
      skillInjection: prepared.currentInjection,
      evals: prepared.evals,
      runner: input.runner,
    }),
    runSkillEvals({
      skillId: input.skillId,
      skillInjection: prepared.candidateInjection,
      evals: prepared.evals,
      runner: input.runner,
    }),
  ]);

  const failure = withSkillAllFailed(withoutSummary) ?? withSkillAllFailed(withSummary);
  if (failure) return failedLessonEvalEvidence(input, prepared, failure, startedAt);

  const record = (injection: string, summary: SkillEvalSummary): SkillEvalRunRecord => {
    const common = {
      projectId: input.projectId,
      skillId: input.skillId,
      skillInjection: injection,
      evals: prepared.evals,
      summary,
      triggeredBy: input.triggeredBy,
      engine: input.engine,
      model: input.model,
      kind: 'candidate' as const,
      candidateFor: input.improvementId,
      historyLimit: input.historyLimit,
    };
    try {
      return recordSkillEvalRun(input.getDb(), common);
    } catch (err) {
      (input.log ?? defaultLog)(
        `[lesson-evals] could not store eval run for ${input.projectId}/${input.skillId}`,
        err,
      );
      // Unstored: still compare from the summary so the reviewer sees the result.
      return {
        id: '',
        projectId: input.projectId,
        skillId: input.skillId,
        kind: 'candidate',
        candidateFor: input.improvementId,
        skillHash: '',
        evalsHash: '',
        triggeredBy: input.triggeredBy,
        engine: input.engine,
        model: input.model,
        total: summary.total,
        graded: summary.graded,
        withSkillPassed: summary.withSkillPassed,
        baselinePassed: summary.baselinePassed,
        cases: toStoredCases(summary, prepared.evals),
        createdAt: startedAt.toISOString(),
      };
    }
  };
  const withoutRun = record(prepared.currentInjection, withoutSummary);
  const withRun = record(prepared.candidateInjection, withSummary);

  return {
    ...baseEvidence(input, prepared, startedAt),
    withoutRunId: withoutRun.id || null,
    withRunId: withRun.id || null,
    ...buildLessonEvalComparison(withoutRun, withRun),
  };
}

// Orchestration: in-flight guard, daily cap, background run

/**
 * Thrown by a runner when the CLI process never started (no binary, no temp
 * dir), so no model can have been called.
 */
export class LessonEvalNotStartedError extends Error {}

/**
 * True only for failures known to happen before any model call: a
 * LessonEvalNotStartedError, or a spawn that failed to create the process
 * (Node sets `syscall` to `spawn <bin>` on those). Timeouts, non-zero exits
 * and everything else may have reached a model.
 */
export function isNotStartedError(err: unknown): boolean {
  if (err instanceof LessonEvalNotStartedError) return true;
  const syscall = (err as { syscall?: unknown } | null)?.syscall;
  return typeof syscall === 'string' && syscall.startsWith('spawn');
}

export interface LessonEvalEngine {
  engine: string;
  model: string | null;
  runner: OneShotRunner;
  /** Remove temp dirs; called once the run settles. */
  cleanup?: () => void;
}

export interface StartLessonEvalDeps {
  getDb: () => Database.Database;
  dailyCap: number;
  historyLimit?: number;
  /**
   * Resolve the engine and build a no-tools runner. Throws when no model can
   * start (no engine, CLI missing); the run is then recorded as could-not-run
   * and does not count against the cap. The runner should throw
   * LessonEvalNotStartedError for per-call failures before the process starts.
   */
  prepareEngine: () => Promise<LessonEvalEngine>;
  /**
   * Called once a run has ended, whether or not its evidence was stored, so
   * clients refetch and stop waiting. `error` is set when storing failed.
   */
  onSettled?: (outcome: { stored: boolean; error: string | null }) => void;
  now?: () => Date;
  log?: (message: string, err: unknown) => void;
}

export type StartLessonEvalResult =
  | { status: 'started'; done: Promise<LessonEvalEvidence | null> }
  | { status: 'already_running' }
  | { status: 'cap_reached'; cap: number }
  | { status: 'failed'; evidence: LessonEvalEvidence }
  | { status: 'setup_error'; code: LessonEvalSetupError['code']; error: string };

/**
 * Start a lesson eval run in the background. A second call for the same
 * pending item while one is in flight is a no-op. The in-flight claim and
 * the cap check happen before the first await, so two clicks in the same
 * tick cannot both start a run.
 */
export async function startLessonEval(
  target: LessonEvalTarget & { triggeredBy: string | null },
  deps: StartLessonEvalDeps,
): Promise<StartLessonEvalResult> {
  const now = deps.now ?? (() => new Date());
  const key = inFlightKey(target.projectId, target.skillId, target.improvementId);
  if (inFlight.has(key)) return { status: 'already_running' };

  let prepared: PreparedLessonEval;
  try {
    prepared = prepareLessonEval(target, now());
  } catch (err) {
    if (err instanceof LessonEvalSetupError) {
      return { status: 'setup_error', code: err.code, error: err.message };
    }
    return { status: 'setup_error', code: 'io', error: (err as Error).message };
  }

  const db = deps.getDb();
  const at = now().toISOString();
  const dayStart = `${at.slice(0, 10)}T00:00:00.000Z`;
  const used = db
    .prepare(
      `SELECT COUNT(*) AS n FROM lesson_eval_requests
        WHERE project_id = ? AND counted = 1 AND created_at >= ?`,
    )
    .get(target.projectId, dayStart) as { n: number };
  if (used.n >= deps.dailyCap) return { status: 'cap_reached', cap: deps.dailyCap };

  const requestId = randomUUID();
  db.prepare(
    `INSERT INTO lesson_eval_requests
       (id, project_id, skill_id, improvement_id, status, counted, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'running', 1, ?, ?)`,
  ).run(requestId, target.projectId, target.skillId, target.improvementId, at, at);
  inFlight.add(key);

  const finishRequest = (status: string, counted: boolean, detail: string | null) => {
    try {
      db.prepare(
        `UPDATE lesson_eval_requests SET status = ?, counted = ?, detail = ?, updated_at = ?
          WHERE id = ?`,
      ).run(status, counted ? 1 : 0, detail?.slice(0, 500) ?? null, now().toISOString(), requestId);
    } catch (err) {
      (deps.log ?? defaultLog)('[lesson-evals] could not update cap ledger', err);
    }
  };
  // Ends the run: releases the in-flight claim, stores the evidence, records
  // the outcome and tells clients, in that order, so a refetch triggered by
  // the notification never sees the run as still going.
  const settle = (evidence: LessonEvalEvidence): void => {
    inFlight.delete(key);
    const res = setSkillImprovementEvalEvidence({
      skillId: target.skillId,
      improvementId: target.improvementId,
      paths: target.paths,
      evals: evidence,
    });
    const error = res.ok ? null : redactAndCap(`Could not save the eval evidence: ${res.error}`);
    if (error) (deps.log ?? defaultLog)('[lesson-evals] evidence not stored', error);
    lastOutcome.set(key, { endedAt: now().toISOString(), error });
    deps.onSettled?.({ stored: res.ok, error });
  };

  let engine: LessonEvalEngine;
  try {
    engine = await deps.prepareEngine();
  } catch (err) {
    finishRequest('could_not_run', false, (err as Error).message);
    const evidence = failedLessonEvalEvidence(
      { ...target, engine: null, model: null },
      prepared,
      (err as Error).message,
      now(),
    );
    settle(evidence);
    return { status: 'failed', evidence };
  }

  // The cap charge is decided by what the runner saw, not by the evidence:
  // any call that returned, or failed in a way that may have reached a model,
  // charges the run. Only a run where every call failed before starting a
  // process is refunded.
  let executed = false;
  const trackedRunner: OneShotRunner = async (input) => {
    try {
      const out = await engine.runner(input);
      executed = true;
      return out;
    } catch (err) {
      if (!isNotStartedError(err)) executed = true;
      throw err;
    }
  };

  const done = computeLessonEvalEvidence(
    {
      ...target,
      runner: trackedRunner,
      getDb: deps.getDb,
      engine: engine.engine,
      model: engine.model,
      historyLimit: deps.historyLimit,
      now,
      log: deps.log,
    },
    prepared,
  )
    .then((evidence) => {
      finishRequest(evidence.status, executed, evidence.error ?? null);
      settle(evidence);
      return evidence;
    })
    .catch((err: unknown) => {
      finishRequest('failed', executed, (err as Error)?.message ?? String(err));
      const evidence = failedLessonEvalEvidence(
        { ...target, engine: engine.engine, model: engine.model },
        prepared,
        (err as Error)?.message ?? String(err),
        now(),
      );
      settle(evidence);
      return evidence;
    })
    .finally(() => {
      inFlight.delete(key);
      try {
        engine.cleanup?.();
      } catch {
        /* best-effort temp dir cleanup */
      }
    });
  return { status: 'started', done };
}

function defaultLog(message: string, err: unknown): void {
  console.error(message, err instanceof Error ? err.message : err);
}
