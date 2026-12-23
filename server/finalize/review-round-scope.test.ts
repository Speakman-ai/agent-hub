/**
 * Late findings across Finalize review rounds. Round 1 reviews everything;
 * from round 2 on, a new finding on a line the fix commits did not touch is a
 * note, not a blocker, unless it is serious. Drives `runReviewerDispatch`
 * against the real schema with a mocked reviewer and a stubbed git.
 */
import '../test/setup.js';
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDb, getStmts } from '../db.js';
import type { KanbanCardRow, Project, ReviewerThreadRow } from '../types.js';
import {
  defaultRunGit,
  runReviewerDispatch,
  type ReviewerDispatchDeps,
  type ReviewerLocalDiffInputs,
  type ReviewerRunResult,
} from './reviewer-dispatch.js';
import { parseChangedLines, scopeRoundFindings, unquoteGitPath } from './review-round-scope.js';
import { LATE_FINDING_NOTE_MARKER, lateFindingNote } from './late-finding-note.js';

const ROUND1_HEAD = 'aaaa1111';
const ROUND2_HEAD = 'bbbb2222';

// The round-2 fix commit rewrote server/a.ts lines 10-12 and nothing else.
const INTER_ROUND_DIFF = [
  'diff --git a/server/a.ts b/server/a.ts',
  'index 111..222 100644',
  '--- a/server/a.ts',
  '+++ b/server/a.ts',
  '@@ -10,2 +10,3 @@ export function f() {',
  '-  old()',
  '-  old2()',
  '+  if (!x) return;',
  '+  fixed()',
  '+  fixed2()',
  '',
].join('\n');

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
      'card-scope',
      null,
      projectId,
      'feature/x',
      ROUND2_HEAD,
      `idem-${runId}`,
      'running',
      'review',
      'ui_button',
      '/tmp/wt-scope',
      'user-1',
      'Dev',
      'dev@example.com',
      0,
      Date.now(),
      'full',
    );
}

type GitCall = string[];

async function reviewRound(args: {
  runId: string;
  projectId: string;
  loopRound: number;
  headSha: string;
  result: ReviewerRunResult;
  gitCalls?: GitCall[];
  gitFails?: boolean;
}) {
  const db = getDb();
  getStmts().updateFinalizeRunLoopRound.run(args.loopRound, args.runId);
  const runGit: NonNullable<ReviewerDispatchDeps['runGit']> = async (gitArgs) => {
    args.gitCalls?.push(gitArgs);
    if (args.gitFails) throw new Error('bad object');
    if (gitArgs[0] === 'diff' && gitArgs.includes(`${ROUND1_HEAD}..${ROUND2_HEAD}`)) {
      return { stdout: INTER_ROUND_DIFF, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  const inputs: ReviewerLocalDiffInputs = {
    baseSha: 'base000',
    headSha: args.headSha,
    changedFiles: ['server/a.ts', 'server/b.ts'],
    unifiedDiff: 'diff --git a/server/a.ts b/server/a.ts\n+x\n',
  };
  const outcome = await runReviewerDispatch(
    {
      stmts: getStmts(),
      broadcast: () => {},
      runReviewer: async () => args.result,
      transactional: <T>(fn: () => T): T => db.transaction(fn)(),
      runGit,
    },
    {
      runId: args.runId,
      worktreePath: '/tmp/wt-scope',
      card: { id: 'card-scope', title: 'Scope' } as unknown as KanbanCardRow,
      project: { id: args.projectId, name: 'proj' } as Project,
      inputs,
      sessionId: null,
    },
  );
  return outcome;
}

const ROUND1: ReviewerRunResult = {
  verdict: 'changes_requested',
  threads: [
    { file_path: 'server/a.ts', line_start: 10, line_end: 11, body: '**[6/10]** No guard.' },
  ],
};

async function freshRunAfterRound1(gitCalls?: GitCall[]) {
  const projectId = `proj-scope-${randomUUID().slice(0, 8)}`;
  const runId = `run-scope-${randomUUID().slice(0, 8)}`;
  seedRun(runId, projectId);
  const r1 = await reviewRound({
    runId,
    projectId,
    loopRound: 1,
    headSha: ROUND1_HEAD,
    result: ROUND1,
    gitCalls,
  });
  expect(r1).toMatchObject({ kind: 'success', verdict: 'changes_requested' });
  return { runId, projectId };
}

describe('review round scope (dispatch)', () => {
  it('does not request changes on a new finding on a line unchanged since round 1 alone', async () => {
    const gitCalls: GitCall[] = [];
    const { runId, projectId } = await freshRunAfterRound1(gitCalls);
    // Round 1 has no earlier round, so no inter-round diff is taken.
    expect(gitCalls.some((c) => c.includes('-U0'))).toBe(false);

    const outcome = await reviewRound({
      runId,
      projectId,
      loopRound: 2,
      headSha: ROUND2_HEAD,
      gitCalls,
      result: {
        verdict: 'changes_requested',
        threads: [
          {
            file_path: 'server/b.ts',
            line_start: 50,
            line_end: 52,
            body: '**[6/10]** Automatic closure bypasses session cleanup.',
          },
        ],
      },
    });

    expect(outcome).toMatchObject({ kind: 'success', verdict: 'approved', threadCount: 1 });
    expect(gitCalls.some((c) => c.includes(`${ROUND1_HEAD}..${ROUND2_HEAD}`))).toBe(true);
    const run = getStmts().getFinalizeRun.get(runId) as { reviewer_verdict: string };
    expect(run.reviewer_verdict).toBe('approved');
    // The finding stays visible as a note.
    const threads = getStmts().listReviewerThreadsForRun.all(runId) as ReviewerThreadRow[];
    expect(threads).toHaveLength(1);
    expect(threads[0]!.body).toContain('Automatic closure bypasses session cleanup.');
    expect(threads[0]!.body).toContain(LATE_FINDING_NOTE_MARKER);
  });

  it('still blocks on a finding inside lines the fix commits changed', async () => {
    const { runId, projectId } = await freshRunAfterRound1();
    const outcome = await reviewRound({
      runId,
      projectId,
      loopRound: 2,
      headSha: ROUND2_HEAD,
      result: {
        verdict: 'changes_requested',
        threads: [
          {
            file_path: 'server/a.ts',
            line_start: 12,
            line_end: 12,
            body: '**[5/10]** fixed2 leaks.',
          },
        ],
      },
    });
    expect(outcome).toMatchObject({ kind: 'success', verdict: 'changes_requested' });
  });

  it('still blocks when an earlier finding is raised again (not resolved)', async () => {
    const { runId, projectId } = await freshRunAfterRound1();
    const outcome = await reviewRound({
      runId,
      projectId,
      loopRound: 2,
      headSha: ROUND2_HEAD,
      result: {
        verdict: 'changes_requested',
        threads: [
          // Same issue, lines moved outside the edited hunk.
          { file_path: 'server/a.ts', line_start: 30, line_end: 31, body: '**[6/10]** No guard.' },
        ],
      },
    });
    expect(outcome).toMatchObject({ kind: 'success', verdict: 'changes_requested' });
  });

  it('still blocks on a serious finding on an unchanged line', async () => {
    const { runId, projectId } = await freshRunAfterRound1();
    const outcome = await reviewRound({
      runId,
      projectId,
      loopRound: 2,
      headSha: ROUND2_HEAD,
      result: {
        verdict: 'changes_requested',
        threads: [
          {
            file_path: 'server/b.ts',
            line_start: 5,
            line_end: 5,
            body: '**[8/10]** Leaks the API key.',
          },
        ],
      },
    });
    expect(outcome).toMatchObject({ kind: 'success', verdict: 'changes_requested' });
  });

  it('leaves the verdict alone when the inter-round diff cannot be read', async () => {
    const { runId, projectId } = await freshRunAfterRound1();
    const outcome = await reviewRound({
      runId,
      projectId,
      loopRound: 2,
      headSha: ROUND2_HEAD,
      gitFails: true,
      result: {
        verdict: 'changes_requested',
        threads: [
          { file_path: 'server/b.ts', line_start: 50, line_end: 50, body: '**[6/10]** Late.' },
        ],
      },
    });
    expect(outcome).toMatchObject({ kind: 'success', verdict: 'changes_requested' });
  });
});

describe('review round scope after a rebase (real git)', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const numbered = (name: string, edits: Record<number, string> = {}): string =>
    Array.from({ length: 140 }, (_, i) => `${edits[i + 1] ?? `${name} ${i + 1}`}\n`).join('');

  /** `main` with shared.ts, and a session branch that adds feature.ts and edits shared.ts:20. */
  function sessionRepo() {
    const cwd = mkdtempSync(join(tmpdir(), 'round-scope-'));
    repos.push(cwd);
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const commit = (file: string, content: string): string => {
      writeFileSync(join(cwd, file), content);
      git('add', '-A');
      git('commit', '-qm', `edit ${file}`);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'dev@example.com');
    git('config', 'user.name', 'Dev');
    git('config', 'commit.gpgsign', 'false');
    commit('shared.ts', numbered('shared'));
    git('switch', '-qc', 'session');
    commit('feature.ts', numbered('feature'));
    commit('shared.ts', numbered('shared', { 20: 'session edit' }));
    return { cwd, git, commit };
  }
  type Repo = ReturnType<typeof sessionRepo>;

  function advanceBase({ git, commit }: Repo, edits: Record<number, string>): void {
    git('switch', '-q', 'main');
    commit('shared.ts', numbered('shared', edits));
    git('switch', '-q', 'session');
  }

  function reviewer(repo: Repo) {
    const projectId = `proj-scope-${randomUUID().slice(0, 8)}`;
    const runId = `run-scope-${randomUUID().slice(0, 8)}`;
    seedRun(runId, projectId);
    let loopRound = 0;
    return async (
      verdict: ReviewerRunResult['verdict'],
      ...threads: ReviewerRunResult['threads']
    ) => {
      loopRound += 1;
      getStmts().updateFinalizeRunLoopRound.run(loopRound, runId);
      const outcome = await runReviewerDispatch(
        {
          stmts: getStmts(),
          broadcast: () => {},
          runReviewer: async () => ({ verdict, threads }),
          transactional: <T>(fn: () => T): T => getDb().transaction(fn)(),
          runGit: defaultRunGit,
        },
        {
          runId,
          worktreePath: repo.cwd,
          card: { id: 'card-scope', title: 'Scope' } as unknown as KanbanCardRow,
          project: { id: projectId, name: 'proj' } as Project,
          inputs: {
            baseSha: repo.git('rev-parse', 'main'),
            headSha: repo.git('rev-parse', 'HEAD'),
            changedFiles: ['feature.ts', 'shared.ts'],
            unifiedDiff: 'diff --git a/feature.ts b/feature.ts\n+x\n',
          },
          sessionId: null,
        },
      );
      const rows = getStmts().listReviewerThreadsForRun.all(runId) as ReviewerThreadRow[];
      return {
        verdict: outcome.kind === 'success' ? outcome.verdict : outcome.kind,
        bodies: rows.map((r) => r.body),
      };
    };
  }

  const finding = (file_path: string, start: number, end: number, body: string) => ({
    file_path,
    line_start: start,
    line_end: end,
    body,
  });

  it('stays approved when only the base moved and the new finding overlaps a waived one', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    const blocker = finding('feature.ts', 80, 85, '**[7/10]** Strip boilerplate first.');
    expect((await review('changes_requested', blocker)).verdict).toBe('changes_requested');

    repo.commit('feature.ts', numbered('feature', { 82: 'fixed' }));
    const waived = finding('feature.ts', 112, 115, '**[6/10]** A repeat does not prove a fix.');
    expect((await review('changes_requested', waived)).verdict).toBe('approved');

    const before = repo.git('rev-parse', 'HEAD');
    advanceBase(repo, { 100: 'base edit' });
    repo.git('rebase', '-q', 'main');
    expect(repo.git('rev-parse', 'HEAD')).not.toBe(before);
    expect(repo.git('diff', '--name-only', before, 'HEAD')).toBe('shared.ts');

    const nearby = finding('feature.ts', 114, 117, '**[6/10]** Nearby edits can retire a finding.');
    const round3 = await review('changes_requested', nearby);
    expect(round3.verdict).toBe('approved');
    expect(round3.bodies[0]).toContain(`${LATE_FINDING_NOTE_MARKER}: this code is unchanged`);
  });

  it('does not count base commits in a shared file as session changes', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    await review('approved');
    advanceBase(repo, { 100: 'base edit' });
    repo.git('rebase', '-q', 'main');
    const onBaseLine = finding('shared.ts', 100, 100, '**[6/10]** Unclear value.');
    expect((await review('changes_requested', onBaseLine)).verdict).toBe('approved');
  });

  it('still blocks on a session commit made alongside the rebase', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    await review('approved');
    advanceBase(repo, { 100: 'base edit' });
    repo.git('rebase', '-q', 'main');
    repo.commit('feature.ts', numbered('feature', { 50: 'new work' }));
    const onNewWork = finding('feature.ts', 50, 50, '**[6/10]** New work leaks.');
    expect((await review('changes_requested', onNewWork)).verdict).toBe('changes_requested');
  });

  it('still blocks on lines the session rewrote to resolve a rebase conflict', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    await review('approved');
    advanceBase(repo, { 20: 'base edit' });
    expect(() => repo.git('rebase', '-q', 'main')).toThrow();
    writeFileSync(join(repo.cwd, 'shared.ts'), numbered('shared', { 20: 'resolved' }));
    repo.git('add', '-A');
    repo.git('-c', 'core.editor=true', 'rebase', '--continue');
    const onResolution = finding('shared.ts', 20, 20, '**[6/10]** Drops the base edit.');
    expect((await review('changes_requested', onResolution)).verdict).toBe('changes_requested');
  });

  it('keeps a blocker settled by an approval settled after a later blocked round', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    const a = finding('feature.ts', 80, 85, '**[6/10]** Missing guard.');
    expect((await review('changes_requested', a)).verdict).toBe('changes_requested');
    repo.commit('feature.ts', numbered('feature', { 82: 'fixed' }));
    expect((await review('approved')).verdict).toBe('approved');

    repo.commit('feature.ts', numbered('feature', { 82: 'fixed', 30: 'new work' }));
    const b = finding('feature.ts', 30, 30, '**[6/10]** New work leaks.');
    expect((await review('changes_requested', b)).verdict).toBe('changes_requested');

    repo.commit('feature.ts', numbered('feature', { 82: 'fixed', 30: 'new work, fixed' }));
    const nearA = finding('feature.ts', 84, 86, '**[6/10]** Unclear naming.');
    expect((await review('changes_requested', nearA)).verdict).toBe('approved');
  });

  it('still blocks on a repeat of a blocker raised after the last approval', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    await review('approved');
    repo.commit('feature.ts', numbered('feature', { 30: 'new work' }));
    const b = finding('feature.ts', 30, 30, '**[6/10]** New work leaks.');
    expect((await review('changes_requested', b)).verdict).toBe('changes_requested');
    repo.commit('feature.ts', numbered('feature', { 30: 'new work', 90: 'unrelated' }));
    expect((await review('changes_requested', b)).verdict).toBe('changes_requested');
  });

  it('ignores base commits the session has not been rebased onto', async () => {
    const repo = sessionRepo();
    const review = reviewer(repo);
    await review('approved');
    advanceBase(repo, { 100: 'base edit' });
    const unchanged = finding('shared.ts', 100, 100, '**[6/10]** Unclear value.');
    expect((await review('changes_requested', unchanged)).verdict).toBe('approved');
  });
});

describe('parseChangedLines', () => {
  it('reads new-side ranges, marks pure deletions, and skips deleted files', () => {
    const diff = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -3 +3 @@',
      '-a',
      '+b',
      '@@ -20,4 +19,0 @@',
      '-c',
      '-d',
      '-e',
      '-f',
      '@@ -40,0 +40,2 @@',
      '+g',
      '+h',
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-i',
      '-j',
    ].join('\n');
    const changed = parseChangedLines(diff);
    expect(changed.get('x.ts')).toEqual([
      [3, 3],
      [19, 20],
      [40, 41],
    ]);
    expect(changed.has('gone.ts')).toBe(false);
  });
});

describe('parseChangedLines structure', () => {
  it('does not read hunk content that looks like a header as a new file', () => {
    const diff = [
      'diff --git a/server/a.ts b/server/a.ts',
      '--- a/server/a.ts',
      '+++ b/server/a.ts',
      '@@ -4,0 +5,2 @@ function f() {',
      '+++ counter;',
      '+-- other;',
      '@@ -20 +21 @@',
      '--- removed;',
      '+kept();',
      '@@ -40,0 +41 @@',
      '+x();',
      '\\ No newline at end of file',
      'diff --git a/server/b.ts b/server/b.ts',
      '--- a/server/b.ts',
      '+++ b/server/b.ts',
      '@@ -1 +1 @@',
      '-y',
      '+z',
    ].join('\n');
    const changed = parseChangedLines(diff);
    expect([...changed.keys()]).toEqual(['server/a.ts', 'server/b.ts']);
    expect(changed.get('server/a.ts')).toEqual([
      [5, 6],
      [21, 21],
      [41, 41],
    ]);
    expect(changed.get('server/b.ts')).toEqual([[1, 1]]);
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/a.ts', line_start: 21, line_end: 21, body: '**[5/10]** x' }],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
  });

  it('walks hunks that carry context lines (diff.interHunkContext fuses hunks)', () => {
    // Two edits 600 lines apart fused into one hunk with context between them,
    // then a second hunk and a second file that must not be swallowed.
    const context = Array.from({ length: 600 }, (_, i) => ` ctx${i}`);
    const diff = [
      'diff --git a/server/a.ts b/server/a.ts',
      '--- a/server/a.ts',
      '+++ b/server/a.ts',
      '@@ -63,604 +63,605 @@',
      '-old63',
      '+new63',
      ...context,
      '+added664',
      '-old664',
      '+new665',
      ' ',
      '',
      '@@ -900 +901,0 @@',
      '-gone',
      'diff --git a/server/b.ts b/server/b.ts',
      '--- a/server/b.ts',
      '+++ b/server/b.ts',
      '@@ -1 +1 @@',
      '-y',
      '+z',
    ].join('\n');
    const changed = parseChangedLines(diff);
    expect(changed.get('server/a.ts')).toEqual([
      [63, 63],
      [664, 665],
      [901, 902],
    ]);
    expect(changed.get('server/b.ts')).toEqual([[1, 1]]);
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/a.ts', line_start: 665, line_end: 665, body: '**[6/10]** x' }],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
  });

  it('keeps a path with spaces, dropping only the header tab', () => {
    const diff = [
      'diff --git a/docs/my file.md b/docs/my file.md',
      '--- a/docs/my file.md\t',
      '+++ b/docs/my file.md\t',
      '@@ -3 +3 @@',
      '-a',
      '+b',
    ].join('\n');
    expect(parseChangedLines(diff).get('docs/my file.md')).toEqual([[3, 3]]);
  });
});

describe('quoted paths', () => {
  it('decodes a git-quoted non-ASCII path so its changed lines still count', () => {
    const diff = [
      'diff --git "a/server/caf\\303\\251.ts" "b/server/caf\\303\\251.ts"',
      '--- "a/server/caf\\303\\251.ts"',
      '+++ "b/server/caf\\303\\251.ts"',
      '@@ -5 +5 @@',
      '-a',
      '+b',
    ].join('\n');
    const changed = parseChangedLines(diff);
    expect(changed.get('server/café.ts')).toEqual([[5, 5]]);
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/café.ts', line_start: 5, line_end: 5, body: '**[5/10]** x' }],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
    expect(out.lateCount).toBe(0);
  });

  it('decodes simple escapes', () => {
    expect(unquoteGitPath('"b/a\\"q\\\\t.ts"')).toBe('b/a"q\\t.ts');
    expect(unquoteGitPath('b/plain.ts')).toBe('b/plain.ts');
  });
});

describe('scopeRoundFindings', () => {
  it('keeps an unscored finding on unchanged code blocking', () => {
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/b.ts', line_start: 1, line_end: 1, body: 'No score here.' }],
      changed: parseChangedLines(INTER_ROUND_DIFF),
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
    expect(out.lateCount).toBe(0);
  });

  const changed = parseChangedLines(INTER_ROUND_DIFF);

  it.each([
    ['waived', `**[6/10]** Early.${lateFindingNote(1)}`, 'approved'],
    ['advisory', '**[3/10]** Early.', 'approved'],
    ['blocking', '**[6/10]** Early.', 'changes_requested'],
  ])('a finding overlapping an earlier %s one', (_kind, body, verdict) => {
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [
        { file_path: 'server/b.ts', line_start: 4, line_end: 6, body: '**[6/10]** Later.' },
      ],
      changed,
      priorFindings: [{ file_path: 'server/b.ts', line_start: 2, line_end: 5, body }],
      priorRound: 2,
    });
    expect(out.verdict).toBe(verdict);
  });

  it('keeps a mixed round blocked but marks the late finding', () => {
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [
        { file_path: 'server/a.ts', line_start: 11, line_end: 11, body: '**[5/10]** in scope' },
        { file_path: 'server/b.ts', line_start: 1, line_end: 1, body: '**[5/10]** late' },
      ],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
    expect(out.lateCount).toBe(1);
    expect(out.threads[0]!.body).not.toContain(LATE_FINDING_NOTE_MARKER);
    expect(out.threads[1]!.body).toContain(LATE_FINDING_NOTE_MARKER);
  });

  it('treats a file-level note on an untouched file as late and on a touched file as in scope', () => {
    const late = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [
        { file_path: 'server/b.ts', line_start: null, line_end: null, body: '**[5/10]** x' },
      ],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(late.verdict).toBe('approved');
    const touched = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [
        { file_path: 'server/a.ts', line_start: null, line_end: null, body: '**[5/10]** x' },
      ],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(touched.verdict).toBe('changes_requested');
  });

  it('does not turn a changes_requested round with no blocking finding into approved', () => {
    const out = scopeRoundFindings({
      verdict: 'changes_requested',
      threads: [{ file_path: 'server/b.ts', line_start: 1, line_end: 1, body: '**[2/10]** nit' }],
      changed,
      priorFindings: [],
      priorRound: 1,
    });
    expect(out.verdict).toBe('changes_requested');
    expect(out.lateCount).toBe(0);
  });
});
