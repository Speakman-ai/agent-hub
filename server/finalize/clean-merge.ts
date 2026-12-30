/**
 * The base branch gained changes after a run was validated, and they merge
 * cleanly. Which jobs, if any, must pass on the combined code before the push?
 *
 * Two changes can merge without a conflict and still break each other: one adds
 * an entry to a list, the other a test that every entry satisfies a rule. The
 * project names the few short jobs that catch this (`clean_merge_jobs`,
 * base-drift-rules.ts). The run then rebases and runs only those; the review,
 * the QA result and every other job result carry over (drift-carry-over.ts). When
 * the base changed the CI config so that a result cannot be kept, that job is
 * left out of the round rather than run again.
 *
 * Runs must not chase each other, so:
 *
 *   - nobody waits in the landing line for this (landing-turn.ts), and
 *   - after {@link MAX_CLEAN_MERGE_ROUNDS} such rounds in a row a run is pushed
 *     even if the base moved again meanwhile. The count is stored on the run
 *     (`clean_merge_rounds`) and goes on in a run that continues it.
 *
 * Every push asks again, against the base commit the run's row says it was
 * validated on, so a landing between the last check and the push is caught too.
 * What remains is a change that lands after the last of those rounds began.
 */
import type { BaseDriftOutcome } from './base-drift.js';
import { loadBaseDriftRules } from './base-drift-rules.js';
import { expandJobInstances, type CiConfig } from './ci-config-jobs.js';
import type { CiConfigParseResult } from './ci-config.js';
import { parseFlakeGate, type FlakeGateResult } from './flake-recovery.js';
import { jobInstanceKey } from './job-instance-key.js';
import type { ReviewerDispatchOutcome } from './reviewer-dispatch.js';
import type { ValidatedCommit } from './drift-carry-over.js';
import type { FinalizeRunRow } from '../types.js';

/** Rounds in a row spent on a base that keeps moving. */
export const MAX_CLEAN_MERGE_ROUNDS = 2;

/**
 * How long a run that used up its rounds may still be pushed onto a base it has
 * not seen. After a longer wait the streak is over and counting starts again.
 */
export const CLEAN_MERGE_LIMIT_HOLDS_MS = 10 * 60_000;

/** Push refusal: the base gained changes the declared jobs have not seen. */
export const CLEAN_MERGE_UNCHECKED_ERROR = 'clean_merge_unchecked';

/** What a short round starts from. */
export interface CleanMergeStart {
  /** Run that holds the job results to keep. */
  runId: string;
  validated: ValidatedCommit;
  config: CiConfig;
  /** Jobs to run on the combined code. */
  jobs: string[];
  review: ReviewerDispatchOutcome | null;
  /** Which round in a row this is, from 1. Kept across the runs of one streak. */
  round: number;
  /** Stored flake verdict of a parked run it goes on from, which still holds automation back. */
  flakeGate: FlakeGateResult | null;
}

/**
 * The declared jobs to run for this base movement; null when nothing is
 * declared. Whether earlier results can be kept plays no part: a base that
 * changed the CI config still has to be checked.
 */
export async function planCleanMergeJobs(args: {
  worktreePath: string;
  drift: BaseDriftOutcome;
  config: CiConfig;
  onWarn?: (message: string) => void;
}): Promise<string[] | null> {
  const { drift, config, onWarn } = args;
  if (drift.kind !== 'clear' || !drift.moved) return null;
  const declared = (await loadBaseDriftRules(args.worktreePath, onWarn))?.cleanMergeJobs ?? [];
  if (declared.length === 0) return null;
  const jobs = declared.filter((id) => Object.hasOwn(config.jobs, id));
  if (jobs.length < declared.length) {
    onWarn?.(`clean_merge_jobs names jobs the CI config does not have: ${declared.join(', ')}`);
  }
  return jobs.length > 0 ? jobs : null;
}

/** The instances of the jobs `picks` names and of all they need, and the others. */
export function splitInstances(
  config: CiConfig,
  picks: (jobId: string) => boolean,
): { picked: Set<string>; others: Set<string> } {
  const instances = expandJobInstances(config, {});
  const jobs = new Set(instances.filter((i) => picks(i.jobId)).map((i) => i.jobId));
  // Every job waits for the warm-up jobs. A Set visits entries added while it is walked.
  if (jobs.size > 0) for (const i of instances) if (i.warmup) jobs.add(i.jobId);
  for (const id of jobs) for (const need of config.jobs[id].needs) jobs.add(need);
  const keys = (picked: boolean): Set<string> =>
    new Set(
      instances
        .filter((i) => jobs.has(i.jobId) === picked)
        .map((i) => jobInstanceKey(i.jobId, i.matrixKey)),
    );
  return { picked: keys(true), others: keys(false) };
}

/**
 * Has the run spent its rounds on a moving base just now? Only then is it
 * pushed without a check of what landed last.
 */
function usedUpItsRounds(run: FinalizeRunRow, now: number): boolean {
  return (
    (run.clean_merge_rounds ?? 0) >= MAX_CLEAN_MERGE_ROUNDS &&
    now - (run.ended_at ?? 0) < CLEAN_MERGE_LIMIT_HOLDS_MS
  );
}

/**
 * Where a run goes on from one whose push was refused; null when that run did
 * not validate this commit in full, and a normal run is due.
 */
export function resultsToContinueFrom(
  run: FinalizeRunRow | undefined,
  headSha: string,
  now = Date.now(),
): Omit<CleanMergeStart, 'config' | 'jobs'> | null {
  if (
    !run ||
    // `infra_error` with a validated commit: only the push itself failed.
    (run.status !== 'ready_to_push' && run.status !== 'infra_error') ||
    (run.mode ?? 'full') !== 'full' ||
    run.reviewer_verdict !== 'approved' ||
    run.validated_head_sha !== headSha ||
    !run.validated_base_sha
  ) {
    return null;
  }
  const flakeGate = parseFlakeGate(run.flake_recovered_jobs);
  const inStreak = now - (run.ended_at ?? 0) < CLEAN_MERGE_LIMIT_HOLDS_MS;
  return {
    runId: run.id,
    validated: { baseSha: run.validated_base_sha, headSha },
    review: { kind: 'success', verdict: 'approved', threadCount: 0, activeSecondsBilled: 0 },
    round: (inStreak ? (run.clean_merge_rounds ?? 0) : 0) + 1,
    flakeGate: flakeGate.status === 'clean' ? null : flakeGate,
  };
}

/**
 * Jobs a push has to wait for: the base gained changes since the commit the run
 * was validated on. Whether the results can carry over plays no part here.
 */
export async function cleanMergeJobsDueAtPush(args: {
  run: FinalizeRunRow;
  worktreePath: string;
  drift: BaseDriftOutcome;
  /** The run's CI config, wherever it is stored; null without one. */
  loadConfig: () => Promise<CiConfigParseResult | null>;
  now?: number;
  onWarn?: (message: string) => void;
}): Promise<string[] | null> {
  const { run, worktreePath, drift, onWarn } = args;
  if (drift.kind !== 'clear' || !drift.moved) return null;
  if (usedUpItsRounds(run, args.now ?? Date.now())) {
    onWarn?.('the base moved again after the last clean-merge round; pushing without another');
    return null;
  }
  const config = await args.loadConfig();
  if (!config?.ok) return null;
  return planCleanMergeJobs({ worktreePath, drift, config: config.config, onWarn });
}

/** For a person whose push was refused. */
export function cleanMergeUncheckedMessage(jobs: readonly string[], started: boolean): string {
  const what =
    'Since checks ran, the base branch gained changes that merge cleanly but were not ' +
    `checked together with this branch.`;
  return started
    ? `${what} Finalize is now running only ${jobs.join(', ')} on the combined code. ` +
        'Push again when it passes.'
    : `${what} Click Finalize Code Changes to check them together.`;
}
