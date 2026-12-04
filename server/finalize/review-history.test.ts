/**
 * Review history across rounds: drive `runReviewerDispatch` against the real
 * SQLite schema for a multi-round Finalize review and check that earlier
 * rounds stay queryable, `still_raised` is stamped correctly, and
 * `reviewer_threads` (the latest-round side-panel view) still holds only the
 * current pass.
 */
import '../test/setup.js';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { getDb, getStmts } from '../db.js';
import type {
  FinalizeReviewFindingRow,
  FinalizeRunRow,
  KanbanCardRow,
  Project,
  ReviewerThreadRow,
  Stmts,
} from '../types.js';
import {
  runReviewerDispatch,
  type ReviewerLocalDiffInputs,
  type ReviewerRunResult,
} from './reviewer-dispatch.js';
import {
  categorizeReviewFinding,
  laterFindingStillRaises,
  listReviewFindingsForProjectFile,
  listReviewFindingsForRun,
  listReviewRoundSummariesForRun,
  reviewFindingFingerprint,
} from './review-history.js';
import { detectReviewVerdictBlock } from './review-verdict-block.js';

const inputs: ReviewerLocalDiffInputs = {
  baseSha: 'aaa1111',
  headSha: 'bbb2222',
  changedFiles: ['server/a.ts', 'server/b.ts'],
  unifiedDiff: 'diff --git a/server/a.ts b/server/a.ts\n+x\n',
};

function seedRun(runId: string, projectId: string): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (
        id, card_id, session_id, project_id, branch, head_sha,
        idempotency_key, status, phase, trigger_source, worktree_path,
        triggered_by_user_id, author_name, author_email,
        active_seconds_consumed, started_at, mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      'card-hist',
      null,
      projectId,
      'feature/x',
      'bbb2222',
      `idem-${runId}`,
      'running',
      'review',
      'ui_button',
      '/tmp/wt',
      'user-1',
      'Dev',
      'dev@example.com',
      0,
      Date.now(),
      'full',
    );
}

async function reviewRound(
  runId: string,
  projectId: string,
  loopRound: number,
  result: ReviewerRunResult,
  stmts: Stmts = getStmts(),
  headSha = inputs.headSha,
): Promise<void> {
  const db = getDb();
  getStmts().updateFinalizeRunLoopRound.run(loopRound, runId);
  const outcome = await runReviewerDispatch(
    {
      stmts,
      broadcast: () => {},
      runReviewer: async () => result,
      transactional: <T>(fn: () => T): T => db.transaction(fn)(),
    },
    {
      runId,
      worktreePath: '/tmp/wt',
      card: { id: 'card-hist', title: 'History' } as unknown as KanbanCardRow,
      project: { id: projectId, name: 'proj' } as Project,
      inputs: { ...inputs, headSha },
      sessionId: null,
    },
  );
  expect(outcome.kind).toBe('success');
}

describe('review history', () => {
  it('records the commit each review pass read', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    const pass = { verdict: 'changes_requested' as const, threads: [] };
    await reviewRound(runId, projectId, 1, pass, getStmts(), 'ccc3333');
    await reviewRound(runId, projectId, 2, pass, getStmts(), 'ddd4444');
    const rounds = getDb()
      .prepare('SELECT round, head_sha FROM finalize_review_rounds WHERE run_id = ? ORDER BY round')
      .all(runId);
    expect(rounds).toEqual([
      { round: 1, head_sha: 'ccc3333' },
      { round: 2, head_sha: 'ddd4444' },
    ]);
  });

  it('keeps round-1 findings queryable after round 2 and stamps still_raised', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);

    // Round 1: two findings.
    await reviewRound(runId, projectId, 1, {
      verdict: 'changes_requested',
      threads: [
        {
          file_path: 'server/a.ts',
          line_start: 10,
          line_end: 12,
          body: '**[7/10]** Missing null check.',
          category: 'correctness',
        },
        {
          file_path: 'server/b.ts',
          line_start: 40,
          line_end: 40,
          body: '**[5/10]** Leaks a handle.',
        },
      ],
    });

    // Round 2: the a.ts finding comes back (lines shifted by the fix); b.ts was
    // fixed; a new finding appears in a.ts at an unrelated spot.
    await reviewRound(runId, projectId, 2, {
      verdict: 'changes_requested',
      threads: [
        {
          file_path: 'server/a.ts',
          line_start: 18,
          line_end: 20,
          body: '**[7/10]** Null check still missing.',
          category: 'correctness',
        },
        { file_path: 'server/a.ts', line_start: 90, line_end: 90, body: '**[4/10]** Rename.' },
      ],
    });

    const findings = listReviewFindingsForRun(getStmts(), runId);
    const round1 = findings.filter((f) => f.round === 1);
    const round2 = findings.filter((f) => f.round === 2);
    expect(round1).toHaveLength(2);
    expect(round2).toHaveLength(2);

    const repeated = round1.find((f) => f.file_path === 'server/a.ts') as FinalizeReviewFindingRow;
    const fixed = round1.find((f) => f.file_path === 'server/b.ts') as FinalizeReviewFindingRow;
    expect(repeated.still_raised).toBe(1);
    expect(fixed.still_raised).toBe(0);
    expect(repeated).toMatchObject({
      run_id: runId,
      project_id: projectId,
      category: 'correctness',
      severity: 7,
      cluster_key: 'server/a.ts',
      fingerprint: reviewFindingFingerprint('server/a.ts', 'correctness'),
    });
    expect(fixed.category).toBe('uncategorized');
    // No round 3 yet, so round-2 findings are undecided.
    expect(round2.every((f) => f.still_raised === null)).toBe(true);

    // The latest-round view is unchanged: reviewer_threads holds round 2 only.
    const threads = getStmts().listReviewerThreadsForRun.all(runId) as ReviewerThreadRow[];
    expect(threads.map((t) => [t.file_path, t.line_start])).toEqual([
      ['server/a.ts', 18],
      ['server/a.ts', 90],
    ]);

    // Round 3 approves with no findings: every round-2 finding resolves.
    await reviewRound(runId, projectId, 3, { verdict: 'approved', threads: [] });
    const summaries = listReviewRoundSummariesForRun(getStmts(), runId);
    expect(
      summaries.map((s) => [
        s.round,
        s.verdict,
        s.findingCount,
        s.stillRaisedCount,
        s.resolvedCount,
      ]),
    ).toEqual([
      [1, 'changes_requested', 2, 1, 1],
      [2, 'changes_requested', 2, 0, 2],
      [3, 'approved', 0, null, null],
    ]);
    expect(getStmts().listReviewerThreadsForRun.all(runId)).toEqual([]);

    const fileHistory = listReviewFindingsForProjectFile(getStmts(), projectId, 'server/a.ts');
    expect(fileHistory).toHaveLength(3);
  });

  it('does not mark a fixed finding as repeated when round 2 raises an unrelated one in the same file and category', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    await reviewRound(runId, projectId, 1, {
      verdict: 'changes_requested',
      threads: [
        {
          file_path: 'server/a.ts',
          line_start: 10,
          line_end: 12,
          body: '**[7/10]** Missing null check on the config lookup.',
          category: 'correctness',
        },
      ],
    });
    await reviewRound(runId, projectId, 2, {
      verdict: 'changes_requested',
      threads: [
        {
          file_path: 'server/a.ts',
          line_start: 200,
          line_end: 200,
          body: '**[6/10]** Off-by-one in the pagination loop bound.',
          category: 'correctness',
        },
      ],
    });
    const round1 = listReviewFindingsForRun(getStmts(), runId).filter((f) => f.round === 1);
    expect(round1.map((f) => f.still_raised)).toEqual([0]);
  });

  it('rolls back a partly written round when a history insert fails, keeping threads and verdict', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    const real = getStmts();
    let inserts = 0;
    const failingInsert = {
      run: (...args: unknown[]) => {
        inserts += 1;
        if (inserts === 2) throw new Error('disk I/O error');
        return real.insertFinalizeReviewFinding.run(...args);
      },
    } as unknown as Stmts['insertFinalizeReviewFinding'];
    const stmts = { ...real, insertFinalizeReviewFinding: failingInsert } as Stmts;

    await reviewRound(
      runId,
      projectId,
      1,
      {
        verdict: 'changes_requested',
        threads: [
          { file_path: 'server/a.ts', line_start: 1, line_end: 1, body: '**[6/10]** one' },
          { file_path: 'server/b.ts', line_start: 2, line_end: 2, body: '**[6/10]** two' },
        ],
      },
      stmts,
    );

    expect(inserts).toBe(2);
    expect(listReviewRoundSummariesForRun(real, runId)).toEqual([]);
    expect(listReviewFindingsForRun(real, runId)).toEqual([]);
    expect(real.listReviewerThreadsForRun.all(runId)).toHaveLength(2);
    expect((real.getFinalizeRun.get(runId) as FinalizeRunRow).reviewer_verdict).toBe(
      'changes_requested',
    );
  });

  it('rolls back partial still_raised stamps when a later round fails mid-update', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    const real = getStmts();
    await reviewRound(runId, projectId, 1, {
      verdict: 'changes_requested',
      threads: [
        { file_path: 'server/a.ts', line_start: 1, line_end: 1, body: '**[6/10]** one' },
        { file_path: 'server/b.ts', line_start: 2, line_end: 2, body: '**[6/10]** two' },
      ],
    });
    let updates = 0;
    const failingUpdate = {
      run: (...args: unknown[]) => {
        updates += 1;
        if (updates === 2) throw new Error('disk I/O error');
        return real.setFinalizeReviewFindingStillRaised.run(...args);
      },
    } as unknown as Stmts['insertFinalizeReviewFinding'];
    const stmts = { ...real, setFinalizeReviewFindingStillRaised: failingUpdate } as Stmts;

    await reviewRound(runId, projectId, 2, { verdict: 'approved', threads: [] }, stmts);

    expect(updates).toBe(2);
    expect(listReviewRoundSummariesForRun(real, runId).map((r) => r.round)).toEqual([1]);
    expect(listReviewFindingsForRun(real, runId).map((f) => f.still_raised)).toEqual([null, null]);
    expect((real.getFinalizeRun.get(runId) as FinalizeRunRow).reviewer_verdict).toBe('approved');
  });

  it('gives a repeated review inside one loop round the next round number', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    const pass: ReviewerRunResult = {
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/a.ts', line_start: 1, line_end: 1, body: '**[6/10]** x' }],
    };
    await reviewRound(runId, projectId, 1, pass);
    await reviewRound(runId, projectId, 1, pass);
    expect(listReviewRoundSummariesForRun(getStmts(), runId).map((s) => s.round)).toEqual([1, 2]);
  });

  it('lists project review rounds with the run author', async () => {
    const projectId = `proj-hist-${randomUUID().slice(0, 8)}`;
    const runId = `run-hist-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    await reviewRound(runId, projectId, 1, { verdict: 'approved', threads: [] });
    const rows = getStmts().listFinalizeReviewRoundsForProject.all(projectId, 10) as Array<{
      run_id: string;
      author_name: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run_id: runId, author_name: 'Dev' });
  });
});

describe('review history helpers', () => {
  it('categorizes from the reviewer tag, then environment notes, else uncategorized', () => {
    expect(categorizeReviewFinding({ body: 'x', category: 'Security' })).toBe('security');
    expect(categorizeReviewFinding({ body: 'x', category: 'bogus' })).toBe('uncategorized');
    expect(categorizeReviewFinding({ body: 'Access failure: could not read omitted files' })).toBe(
      'environment',
    );
  });

  it('matches a later finding by overlapping lines or a closely matching description', () => {
    const base = {
      file_path: 'a.ts',
      line_start: 10,
      line_end: 12,
      body: '**[7/10]** Missing null check on the config lookup.',
    };
    // Overlapping lines.
    expect(
      laterFindingStillRaises(base, { ...base, line_start: 12, line_end: 15, body: 'x' }),
    ).toBe(true);
    // Lines moved after the fix, same issue described again.
    expect(
      laterFindingStillRaises(base, {
        ...base,
        line_start: 50,
        line_end: 52,
        body: '**[7/10]** The config lookup still has a missing null check.',
      }),
    ).toBe(true);
    // Same file, unrelated issue elsewhere: not a repeat.
    expect(
      laterFindingStillRaises(base, {
        ...base,
        line_start: 200,
        line_end: 200,
        body: '**[6/10]** Off-by-one in the pagination loop bound.',
      }),
    ).toBe(false);
    // File-level later note needs a matching description too.
    expect(
      laterFindingStillRaises(base, {
        ...base,
        line_start: null,
        line_end: null,
        body: '**[5/10]** Rename this module.',
      }),
    ).toBe(false);
    expect(laterFindingStillRaises(base, { ...base, file_path: 'b.ts' })).toBe(false);
  });

  it('parses an optional category off the verdict block', () => {
    const parsed = detectReviewVerdictBlock(
      '<agenthub:review-verdict>{"verdict":"changes_requested","threads":[' +
        '{"file_path":"a.ts","line_start":1,"line_end":1,"body":"**[6/10]** x","category":"Tests"},' +
        '{"file_path":"b.ts","line_start":1,"line_end":1,"body":"**[6/10]** y","category":"nope"}' +
        ']}</agenthub:review-verdict>',
    );
    expect(parsed.task?.threads.map((t) => t.category)).toEqual(['tests', undefined]);
  });
});
