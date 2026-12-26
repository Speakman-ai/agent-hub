import { describe, expect, it } from 'vitest';
import { lateFindingNote, waivedFindingText } from './late-finding-note.js';
import {
  findStuckReview,
  planReviewSweep,
  renderSweepForReviewer,
  waiveAcceptedFindings,
  type ConvergenceFinding,
  type ConvergenceRound,
} from './review-convergence.js';
import { scopeRoundFindings, unsettledFindings } from './review-round-scope.js';

const finding = (
  round: number,
  file_path: string,
  body = `**[6/10]** Case ${round} is missed.`,
): ConvergenceFinding => ({
  round,
  file_path,
  line_start: round * 50,
  line_end: round * 50,
  body,
  category: 'correctness',
  cluster_key: file_path,
});

/** One entry per round: the files it blocks on, or null for an approval. */
function history(...perRound: Array<string[] | null>) {
  const rounds: ConvergenceRound[] = perRound.map((files, i) => ({
    round: i + 1,
    verdict: files ? 'changes_requested' : 'approved',
    sweep_files: null,
  }));
  const findings = perRound.flatMap((files, i) => (files ?? []).map((f) => finding(i + 1, f)));
  return { rounds, findings };
}

const sweepOf = (h: ReturnType<typeof history>, threshold = 2) =>
  planReviewSweep(h.rounds, h.findings, threshold).map((s) => s.file);

describe('planReviewSweep', () => {
  it('waits for one more flagged round after escalation', () => {
    expect(sweepOf(history(['a.ts'], ['a.ts']))).toEqual([]);
    expect(sweepOf(history(['a.ts'], ['a.ts', 'b.ts'], ['a.ts', 'b.ts']))).toEqual(['a.ts']);
    expect(sweepOf(history(['a.ts'], ['a.ts'], ['a.ts']), 3)).toEqual([]);
  });

  it('starts over after an approval or a round that leaves the file alone', () => {
    expect(sweepOf(history(['a.ts'], ['a.ts'], null, ['a.ts']))).toEqual([]);
    expect(sweepOf(history(['a.ts'], ['a.ts'], ['b.ts'], ['a.ts']))).toEqual([]);
  });

  it('counts only findings that blocked, and only real files', () => {
    const late = history(['a.ts'], ['a.ts'], ['a.ts']);
    late.findings[2]!.body += lateFindingNote(2);
    expect(sweepOf(late)).toEqual([]);
    const nit = history(['a.ts'], ['a.ts'], ['a.ts']);
    nit.findings[2]!.body = '**[2/10]** Naming.';
    expect(sweepOf(nit)).toEqual([]);
    const prose = 'General review feedback';
    expect(sweepOf(history([prose], [prose], [prose]))).toEqual([]);
  });
});

describe('findStuckReview', () => {
  const swept = (...files: Array<string[] | null>) => {
    const h = history(...files);
    h.rounds[3]!.sweep_files = JSON.stringify(['a.ts']);
    return h;
  };

  it('lets the sweep round itself get a fix turn, then stops', () => {
    const at4 = swept(['a.ts'], ['a.ts'], ['a.ts'], ['a.ts']);
    expect(findStuckReview(at4.rounds, at4.findings)).toBeNull();
    expect(sweepOf(at4)).toEqual([]);
    const at5 = swept(['a.ts'], ['a.ts'], ['a.ts'], ['a.ts'], ['a.ts', 'b.ts']);
    expect(findStuckReview(at5.rounds, at5.findings)).toEqual({ files: ['a.ts'], rounds: 5 });
  });

  it('does not stop when the swept file is settled and another one is flagged', () => {
    const h = swept(['a.ts'], ['a.ts'], ['a.ts'], ['a.ts'], ['b.ts']);
    expect(findStuckReview(h.rounds, h.findings)).toBeNull();
  });
});

describe('a sweep round', () => {
  it('names the file, its rounds and what they raised', () => {
    const h = history(['a.ts'], ['a.ts'], ['a.ts']);
    const text = renderSweepForReviewer(planReviewSweep(h.rounds, h.findings, 2));
    expect(text).toContain('Rounds 1, 2, 3 each blocked on this file');
    expect(text).toContain('Case 2 is missed.');
    expect(text).toContain('every');
    expect(renderSweepForReviewer([])).toBe('');
  });

  it('keeps what it lists on unchanged lines in scope; later rounds treat the same as late', () => {
    const args = {
      verdict: 'changes_requested' as const,
      threads: [{ ...finding(9, 'a.ts'), body: '**[6/10]** An old gap nobody mentioned.' }],
      changed: new Map(),
      priorFindings: [],
      priorRound: 3,
    };
    expect(scopeRoundFindings({ ...args, sweepFiles: ['a.ts'] })).toMatchObject({
      verdict: 'changes_requested',
      lateCount: 0,
    });
    expect(scopeRoundFindings(args)).toMatchObject({ verdict: 'approved', lateCount: 1 });
  });
});

describe('a finding the sweep left out', () => {
  const A = { ...finding(3, 'a.ts'), body: '**[6/10]** Alpha globs are ignored.' };
  const B = { ...finding(4, 'a.ts'), body: '**[6/10]** Symlinked folders crash.' };
  const elsewhere = { ...finding(3, 'b.ts'), body: '**[6/10]** Retries never stop.' };
  const rounds = [1, 2, 3, 4].map((round) => ({
    round,
    verdict: 'changes_requested',
    sweep_files: round === 4 ? JSON.stringify(['a.ts']) : null,
  }));
  /** Round 5 raises `f` again on lines nobody touched since round 4. */
  const round5 = (f: ConvergenceFinding) =>
    scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [f],
      changed: new Map(),
      priorFindings: unsettledFindings([A, elsewhere, B], rounds),
      priorRound: 4,
    }).verdict;

  it('is late when it comes back, although an earlier round blocked on it', () => {
    expect(round5(A)).toBe('approved');
  });

  it('does not excuse what the sweep listed, or another file', () => {
    expect(round5(B)).toBe('changes_requested');
    expect(round5(elsewhere)).toBe('changes_requested');
  });
});

describe('waiveAcceptedFindings', () => {
  const accepted = { files: ['a.ts'], findings: [finding(5, 'a.ts')] };
  const run = (...threads: ConvergenceFinding[]) =>
    waiveAcceptedFindings({ verdict: 'changes_requested', threads, accepted });

  it('approves when only accepted work is left, and notes it', () => {
    const out = run(finding(5, 'a.ts'), finding(8, 'a.ts', '**[6/10]** A brand new edge.'));
    expect(out.verdict).toBe('approved');
    expect(out.threads.map((t) => waivedFindingText(t.body))).toEqual([
      '**[6/10]** Case 5 is missed.',
      '**[6/10]** A brand new edge.',
    ]);
  });

  it('still blocks on another file and on a serious new defect in the accepted one', () => {
    expect(run(finding(5, 'b.ts')).verdict).toBe('changes_requested');
    const serious = finding(5, 'a.ts', '**[9/10]** Deletes the production database on retry.');
    expect(run(serious).verdict).toBe('changes_requested');
  });
});
