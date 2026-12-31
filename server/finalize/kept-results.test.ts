import { describe, expect, it } from 'vitest';
import { listKeptResults } from './kept-results.js';
import type { RetryCarryOverStmts } from './retry-carry-over.js';
import {
  buildFinalizeRunSummaryPayload,
  renderFinalizeRunSummaryMarkdown,
} from './run-summary-data.js';

const attempt = (job_id: string, matrix_key: string, round: number, head_sha: string) => ({
  ...{ job_id, matrix_key, round, head_sha, state: 'passed' },
});
const job = (job_id: string, matrix_key = '', state = 'passed') => ({ job_id, matrix_key, state });
const stmts = (jobs: unknown[], attempts: unknown[]) =>
  ({
    listFinalizeRunJobsForRun: { all: () => jobs },
    listFinalizeRunJobAttemptsForRun: { all: () => attempts },
  }) as unknown as RetryCarryOverStmts;

describe('listKeptResults', () => {
  it('names each job with the commit it last passed on, unless that is the final one', () => {
    const kept = listKeptResults(
      stmts(
        [job('lint'), job('test', '1'), job('test', '2'), job('docs', '', 'not_selected')],
        [
          attempt('lint', '', 1, 'one'),
          attempt('test', '1', 1, 'one'),
          attempt('test', '2', 1, 'one'),
          attempt('docs', '', 1, 'one'),
          attempt('lint', '', 2, 'two'),
        ],
      ),
      'run',
      'two',
    );
    expect(kept).toEqual([{ job: 'test', headSha: 'one', instances: 2 }]);
    const markdown = renderFinalizeRunSummaryMarkdown(
      buildFinalizeRunSummaryPayload({
        ...{ runId: 'run', round: 2, commits: [], reviewRounds: [], keptResults: kept },
      }),
    );
    expect(markdown).toContain('- test (2 parts): passed on one');
  });
});
