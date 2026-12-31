/**
 * Which job results a run ends with that come from an earlier commit, for its
 * summary. A round records an attempt only for what it ran (finalize_run_job_attempts), so a
 * passed job without an attempt at the final commit kept an earlier result. One
 * copied from another run is recorded with the commit it passed on there.
 */
import type { KeptFinalizeResult } from '../../shared/utils/finalizeSummaryCopy.js';
import { jobInstanceKey } from './job-instance-key.js';
import type { RetryCarryOverStmts } from './retry-carry-over.js';
import type { FinalizeRunJobAttemptRow, FinalizeRunJobRow } from '../types.js';

/** The commit each instance (by `jobInstanceKey`) of a run last ran on. */
export function lastRunHeads(
  stmts: Pick<RetryCarryOverStmts, 'listFinalizeRunJobAttemptsForRun'>,
  runId: string,
): Map<string, string> {
  const rows = stmts.listFinalizeRunJobAttemptsForRun.all(runId) as FinalizeRunJobAttemptRow[];
  const heads = new Map<string, string>();
  for (const a of [...rows].sort((x, y) => x.round - y.round)) {
    if (a.head_sha) heads.set(jobInstanceKey(a.job_id, a.matrix_key), a.head_sha);
  }
  return heads;
}

export function listKeptResults(
  stmts: RetryCarryOverStmts,
  runId: string,
  headSha: string,
): KeptFinalizeResult[] {
  let jobs: FinalizeRunJobRow[];
  let heads: Map<string, string>;
  try {
    jobs = stmts.listFinalizeRunJobsForRun.all(runId) as FinalizeRunJobRow[];
    heads = lastRunHeads(stmts, runId);
  } catch {
    return [];
  }
  const kept = new Map<string, KeptFinalizeResult>();
  for (const job of jobs) {
    const from = heads.get(jobInstanceKey(job.job_id, job.matrix_key));
    if (job.state !== 'passed' || !from || from === headSha) continue;
    const key = `${job.job_id}\0${from}`;
    const entry = kept.get(key) ?? { job: job.job_id, headSha: from, instances: 0 };
    kept.set(key, { ...entry, instances: entry.instances + 1 });
  }
  return [...kept.values()];
}
