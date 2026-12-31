import { describe, it, expect } from 'vitest';
import {
  parseFinalizeTimelineKind,
  parseFinalizeRebaseMetadata,
  describeFinalizeRebaseReloop,
  parseFinalizeReviewRoundMetadata,
  parseFinalizeTerminalMetadata,
  isFinalizeStepOutputMessage,
  parseRawReviewVerdictContent,
  extractReviewVerdictContent,
} from './finalizeTimeline';

describe('finalizeTimeline utils', () => {
  it('parses review round metadata', () => {
    const meta = parseFinalizeReviewRoundMetadata(
      JSON.stringify({
        kind: 'finalize_review_round',
        runId: 'run-1',
        round: 2,
        verdict: 'changes_requested',
        threads: [{ id: 't1', file_path: 'a.ts', body: 'fix me' }],
      }),
    );
    expect(meta?.runId).toBe('run-1');
    expect(meta?.round).toBe(2);
    expect(meta?.threads).toHaveLength(1);
  });

  it('parses a rebase re-loop reason so the UI can explain the extra round', () => {
    const base = parseFinalizeRebaseMetadata(
      JSON.stringify({ kind: 'finalize_rebase_result', round: 3, ok: true }),
    );
    expect(base?.reloopReason).toBeNull();

    const baseDrift = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 3,
        ok: true,
        reloopReason: 'base_branch_moved',
      }),
    );
    expect(baseDrift?.reloopReason).toBe('base_branch_moved');
    expect(baseDrift?.reusedJobs).toEqual([]);

    const fast = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'base_branch_moved',
        reusedJobs: ['e2e', 7],
      }),
    );
    expect(fast?.reusedJobs).toEqual(['e2e']);

    const cleanMerge = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'clean_merge_check',
        approvalKept: true,
      }),
    );
    expect(cleanMerge?.reloopReason).toBe('clean_merge_check');
    expect(describeFinalizeRebaseReloop(cleanMerge)).toBe(
      'The base branch gained changes that merge cleanly, so this branch is checked together with them before the push. The approval and the other results stand.',
    );

    const headMoved = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'head_sha_moved',
      }),
    );
    expect(headMoved?.reloopReason).toBe('head_sha_moved');

    // An unknown/garbage reason must not leak through as a truthy value.
    const garbage = parseFinalizeRebaseMetadata(
      JSON.stringify({ kind: 'finalize_rebase_result', round: 1, ok: true, reloopReason: 'nope' }),
    );
    expect(garbage?.reloopReason).toBeNull();
  });

  it('says what a round after a commit of test data kept', () => {
    const meta = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'test_data_only',
        reusedJobs: ['build', 'test'],
      }),
    );
    expect(describeFinalizeRebaseReloop(meta)).toBe(
      'Only test data for QA was added since the last checks, so the review covers just that. build, test keep their passing result; the other checks run again.',
    );
  });

  it('tells the user why a fast base-drift round re-ran the kept jobs', () => {
    const note = 'Fast mode re-ran every job: the base branch and this branch both changed a.py.';
    const fallback = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'base_branch_moved',
        reusedJobs: null,
        fullRerunNote: note,
      }),
    );
    expect(fallback?.fullRerunNote).toBe(note);
    expect(describeFinalizeRebaseReloop(fallback)).toContain(note);

    const kept = parseFinalizeRebaseMetadata(
      JSON.stringify({
        kind: 'finalize_rebase_result',
        round: 2,
        ok: true,
        reloopReason: 'base_branch_moved',
        reusedJobs: ['e2e', 'component'],
      }),
    );
    expect(describeFinalizeRebaseReloop(kept)).toContain(
      'e2e, component keep their passing result',
    );
    expect(describeFinalizeRebaseReloop(kept)).toContain('review and the other checks run again');

    // A kept approval must never read as if the review ran again.
    const approved = { ...kept!, approvalKept: true };
    expect(describeFinalizeRebaseReloop(approved)).toContain('the approval stands');
    expect(describeFinalizeRebaseReloop(approved)).not.toContain('review and');
    expect(describeFinalizeRebaseReloop({ ...approved, reusedJobs: [] })).toContain(
      'The approval stands',
    );

    const plain = parseFinalizeRebaseMetadata(
      JSON.stringify({ kind: 'finalize_rebase_result', round: 1, ok: true }),
    );
    expect(describeFinalizeRebaseReloop(plain)).toBeNull();
  });

  it('parses terminal metadata with bypassedGates flag', () => {
    const bypassed = parseFinalizeTerminalMetadata(
      JSON.stringify({ kind: 'finalize_run_terminal', status: 'pushed', bypassedGates: true }),
    );
    expect(bypassed?.status).toBe('pushed');
    expect(bypassed?.bypassedGates).toBe(true);

    const gated = parseFinalizeTerminalMetadata(
      JSON.stringify({ kind: 'finalize_run_terminal', status: 'pushed' }),
    );
    expect(gated?.bypassedGates).toBe(false);
  });

  it('detects finalize_step_output for suppression', () => {
    expect(isFinalizeStepOutputMessage(JSON.stringify({ kind: 'finalize_step_output' }))).toBe(
      true,
    );
    expect(parseFinalizeTimelineKind(JSON.stringify({ kind: 'pr_created' }))).toBeNull();
  });

  it('recognises the review-stall and non-convergence notice kinds', () => {
    // Without these the server notices fall through to the generic italic
    // system-message fallback instead of the Finalize timeline renderer.
    expect(parseFinalizeTimelineKind(JSON.stringify({ kind: 'finalize_review_stalled' }))).toBe(
      'finalize_review_stalled',
    );
    expect(
      parseFinalizeTimelineKind(JSON.stringify({ kind: 'finalize_review_not_converging' })),
    ).toBe('finalize_review_not_converging');
  });

  it('parses a raw reviewer verdict JSON message for legacy timeline rows', () => {
    const meta = parseRawReviewVerdictContent(
      JSON.stringify({
        verdict: 'changes_requested',
        threads: [{ file_path: 'client/App.jsx', line_start: 1, body: 'Fix this.' }],
      }),
    );

    expect(meta!).toMatchObject({
      kind: 'finalize_review_round',
      verdict: 'changes_requested',
      threads: [{ file_path: 'client/App.jsx', line_start: 1, body: 'Fix this.' }],
    });
  });

  it('ignores prose that merely mentions verdict JSON', () => {
    expect(parseRawReviewVerdictContent('Earlier: {"verdict":"approved"}')).toBeNull();
  });

  it('extracts a tagged review verdict block while preserving prose', () => {
    const extracted = extractReviewVerdictContent(
      [
        'The implementation looks good after the last fix.',
        '',
        '<agenthub:review-verdict>',
        '{"verdict":"approved","threads":[]}',
        '</agenthub:review-verdict>',
      ].join('\n'),
    );

    expect(extracted.prose).toBe('The implementation looks good after the last fix.');
    expect(extracted.verdict).toMatchObject({
      kind: 'finalize_review_round',
      verdict: 'approved',
      threads: [],
    });
  });

  it('extracts trailing review verdict JSON while preserving prose', () => {
    const extracted = extractReviewVerdictContent(
      [
        'One issue remains in the renderer.',
        '',
        JSON.stringify({
          verdict: 'changes_requested',
          threads: [{ file_path: 'client/App.jsx', line_start: 1, body: 'Fix this.' }],
        }),
      ].join('\n'),
    );

    expect(extracted.prose).toBe('One issue remains in the renderer.');
    expect(extracted.verdict).toMatchObject({
      kind: 'finalize_review_round',
      verdict: 'changes_requested',
      threads: [{ file_path: 'client/App.jsx', line_start: 1, body: 'Fix this.' }],
    });
  });
});

describe('finalizeRanOnLabel', () => {
  it('names the machine or the Hub, and nothing for Hub sessions', async () => {
    const { finalizeRanOnLabel } = await import('./finalizeTimeline');
    const meta = (extra: Record<string, unknown>) =>
      JSON.stringify({ kind: 'finalize_rebase_result', runId: 'r', round: 1, ok: true, ...extra });
    expect(finalizeRanOnLabel(meta({ ranOn: { machine: 'Ana Mac' } }))).toBe('On Ana Mac');
    expect(finalizeRanOnLabel(meta({ ranOn: { hub: true } }))).toBe('On the Hub');
    expect(finalizeRanOnLabel(meta({}))).toBeNull();
    expect(finalizeRanOnLabel(meta({ ranOn: { machine: '  ' } }))).toBeNull();
  });
});
