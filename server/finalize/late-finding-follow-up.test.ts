import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';
import type { KanbanCardRow, KanbanColumnRow, MessageRow } from '../types.js';
import {
  fileLateFindingFollowUps,
  LATE_FINDING_CARD_LABEL,
  type FileLateFindingFollowUpsArgs,
} from './late-finding-follow-up.js';
import { recordReviewRound, type ReviewHistoryFindingInput } from './review-history.js';
import {
  acceptedFindingNote,
  deferredFindingNote,
  lateFindingNote,
  waivedFindingText,
} from './late-finding-note.js';
import { listQaFixOpenFindings } from './qa-fix-open-findings.js';
import { emitFinalizeRunSummary } from './run-summary.js';

const FINDING = {
  file_path: 'server/deploy/step.ts',
  line_start: 273,
  line_end: 279,
  body: '**[6/10]** Timeouts during `gh run watch` still miss jobs that fail after the initial marker.',
};
const WAIVED = { ...FINDING, body: `${FINDING.body}${lateFindingNote(1)}` };
const BLOCKER = {
  file_path: 'server/other.ts',
  line_start: 3,
  line_end: 3,
  body: '**[7/10]** Missing null guard here.',
};

/** What `git diff <final>..<reviewed>` prints when the given lines changed. */
const diffAt = (file: string, line: number): string =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${line} +${line} @@`,
    '-a',
    '+b',
    '',
  ].join('\n');

function world(opts: { epic?: boolean } = {}) {
  const stmts = getStmts();
  const db = getDb();
  const projectId = `proj-${randomUUID()}`;
  const { board } = getOrCreateBoard(stmts, projectId);
  const columns = stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[];
  const column = (name: string): string => columns.find((c) => c.name === name)!.id;
  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev-1', 'Timeout details', 'claude-code', 'm', 1, 0, 1);
  db.prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run('owner-1', sessionId);
  const cardId = randomUUID();
  stmts.createKanbanCard.run(
    cardId,
    column('In Progress'),
    board.id,
    'Keep failure details',
    '',
    'medium',
    null,
    null,
    sessionId,
    null,
    null,
    null,
    0,
  );
  let epicId: string | null = null;
  if (opts.epic) {
    epicId = randomUUID();
    stmts.createKanbanEpic.run(epicId, board.id, 'Deploys', '', '#3366ff', 0, null);
    stmts.updateKanbanCardEpic.run(epicId, cardId);
  }
  const run = (retryOf: string | null = null): string => {
    const id = randomUUID();
    stmts.insertFinalizeRun.run(
      id,
      cardId,
      sessionId,
      projectId,
      'feature',
      'head',
      id,
      'running',
      'review',
      'ui_button',
      '/tmp/wt',
      'owner-1',
      'A',
      'a@example.com',
      retryOf,
      Date.now(),
      'full',
    );
    return id;
  };
  const round = (
    runId: string,
    n: number,
    verdict: string,
    findings: ReviewHistoryFindingInput[],
  ): void => {
    recordReviewRound(stmts, {
      runId,
      projectId,
      cardId,
      sessionId,
      verdict,
      loopRound: n,
      headSha: `sha-${n}`,
      findings,
    });
  };
  const broadcast = vi.fn();
  const file = (
    runId: string,
    git: string | Error = '',
    extra: Partial<FileLateFindingFollowUpsArgs> = {},
  ) =>
    fileLateFindingFollowUps(
      {
        db,
        stmts,
        broadcast,
        runGit: async () => {
          if (git instanceof Error) throw git;
          return { stdout: git, stderr: '' };
        },
      },
      {
        reviewRunId: runId,
        sessionId,
        cardId,
        projectId,
        worktreePath: '/tmp/wt',
        headSha: 'final',
        ...extra,
      },
    );
  const filed = (): KanbanCardRow[] =>
    db
      .prepare('SELECT * FROM kanban_cards WHERE board_id = ? AND labels = ?')
      .all(board.id, LATE_FINDING_CARD_LABEL) as KanbanCardRow[];
  return {
    stmts,
    db,
    projectId,
    sessionId,
    cardId,
    epicId,
    column,
    run,
    round,
    file,
    filed,
    broadcast,
  };
}

describe('fileLateFindingFollowUps', () => {
  it("puts the card in the epic's current phase, not outside the phases", async () => {
    const w = world({ epic: true });
    const source = w.stmts.getKanbanCard.get(w.cardId) as KanbanCardRow;
    const [, current] = ['Site', 'Rides', 'Install'].map((name, i) => {
      const id = randomUUID();
      w.stmts.createKanbanPhase.run(id, w.epicId, source.board_id, name, null, i);
      return id;
    });
    w.stmts.updateKanbanCardPhase.run(current, w.cardId);
    const runId = w.run();
    w.round(runId, 1, 'approved', [WAIVED]);

    await w.file(runId);

    expect(w.filed()).toMatchObject([{ epic_id: w.epicId, phase_id: current }]);
  });

  it('files a linked card for a finding waived in the final round, and the summary links it', async () => {
    const w = world({ epic: true });
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [BLOCKER]);
    w.round(runId, 2, 'approved', [WAIVED]);

    const cards = await w.file(runId);

    expect(cards).toHaveLength(1);
    const [card] = w.filed();
    expect(card).toMatchObject({
      id: cards[0]!.id,
      column_id: w.column('To Do'),
      epic_id: w.epicId,
      session_id: null,
      created_by: 'owner-1',
      source_type: 'finalize_review',
      source_id: runId,
    });
    expect(card!.title).toMatch(/^Review follow-up: Timeouts during gh run watch/);
    expect(card!.description).toContain(FINDING.body);
    expect(card!.description).toContain('`server/deploy/step.ts` L273-279');
    expect(card!.description).toContain(w.sessionId);
    expect(card!.description).toContain(runId);
    expect(card!.description).not.toContain('Not blocking: raised late');
    expect(w.stmts.getBlockersForCard.all(card!.id)).toEqual([{ blocked_by_card_id: w.cardId }]);
    expect(w.broadcast).toHaveBeenCalledWith({ type: 'kanban_update', projectId: w.projectId });

    const messageId = await emitFinalizeRunSummary(
      {
        stmts: w.stmts,
        broadcast: vi.fn(),
        collectCommits: async () => [],
        collectDiffStat: async () => '',
      },
      {
        sessionId: w.sessionId,
        runId,
        round: 2,
        worktreePath: null,
        baseBranch: 'main',
        followUpCards: cards,
      },
    );
    const message = w.stmts.getMessageById.get(messageId) as MessageRow;
    expect(message.content).toContain(`/projects/${w.projectId}/board?card=${card!.id}`);
    expect(JSON.parse(message.metadata!).followUpCards[0].id).toBe(card!.id);
  });

  it('files nothing when a later round came after the finding was fixed', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [BLOCKER]);
    w.round(runId, 2, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 3, 'approved', []);
    expect(await w.file(runId, diffAt(FINDING.file_path, 275))).toEqual([]);
    expect(w.filed()).toEqual([]);
  });

  it('files it when later rounds were silent but nobody touched the code', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [BLOCKER]);
    w.round(runId, 2, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 3, 'approved', []);
    expect(await w.file(runId, diffAt(FINDING.file_path, 900))).toHaveLength(1);
  });

  it.each([
    ['just above', 272, 1],
    ['its first line', 273, 0],
    ['its last line', 279, 0],
    ['just below', 280, 1],
    ['three lines below', 282, 1],
  ])('after a silent round, an edit %s (L%i) leaves %i card(s)', async (_where, line, count) => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'approved', []);
    expect(await w.file(runId, diffAt(FINDING.file_path, line))).toHaveLength(count);
  });

  it.each([
    ['before', '@@ -273 +272,0 @@', 1],
    ['after', '@@ -280 +279,0 @@', 1],
    ['inside', '@@ -276 +275,0 @@', 0],
  ])('a line inserted %s the finding (%s) leaves %i card(s)', async (_where, hunk, count) => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'approved', []);
    const f = FINDING.file_path;
    const diff = [`diff --git a/${f} b/${f}`, `--- a/${f}`, `+++ b/${f}`, hunk, '-// note', ''];
    expect(await w.file(runId, diff.join('\n'))).toHaveLength(count);
  });

  it('keeps a file-level finding when something else in the file changed', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [
      { ...WAIVED, line_start: null, line_end: null },
      BLOCKER,
    ]);
    w.round(runId, 2, 'approved', []);
    expect(await w.file(runId, diffAt(FINDING.file_path, 5))).toHaveLength(1);
  });

  it('is not retired by a different blocker on the same lines', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'changes_requested', [
      { ...FINDING, body: '**[7/10]** Shell quoting breaks for names containing spaces.' },
    ]);
    w.round(runId, 3, 'approved', []);
    expect(await w.file(runId)).toHaveLength(1);
  });

  it('adds a different finding on the same lines to the open card', async () => {
    const w = world();
    const first = w.run();
    w.round(first, 1, 'approved', [WAIVED]);
    const [card] = await w.file(first);
    const second = w.run();
    const other = '**[5/10]** Shell quoting breaks for names containing spaces.';
    w.round(second, 1, 'approved', [{ ...FINDING, body: `${other}${lateFindingNote(1)}` }]);

    for (let i = 0; i < 2; i += 1) {
      expect(await w.file(second)).toMatchObject([{ id: card!.id }]);
    }
    expect(w.filed()).toHaveLength(1);
    const comments = w.db
      .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ?')
      .all(card!.id) as Array<{ content: string }>;
    expect(comments).toHaveLength(1);
    expect(comments[0]!.content).toContain(other);
  });

  describe('similarly worded findings on the same lines of one commit', () => {
    const on = (name: string) => ({
      file_path: 'server/a.ts',
      line_start: 10,
      line_end: 10,
      body: `**[6/10]** Missing null guard for ${name} crashes on empty input.${lateFindingNote(1)}`,
    });

    it('puts both on a new card', async () => {
      const w = world();
      const runId = w.run();
      w.round(runId, 1, 'approved', [on('primary.name'), on('secondary.name')]);
      expect(await w.file(runId)).toMatchObject([{ findingCount: 2 }]);
      expect(w.filed()[0]!.description).toContain('primary.name');
      expect(w.filed()[0]!.description).toContain('secondary.name');
    });

    it('adds the second to an open card, and an exact repeat only once', async () => {
      const w = world();
      const first = w.run();
      w.round(first, 1, 'approved', [on('primary.name')]);
      const [card] = await w.file(first);
      const second = w.run();
      w.round(second, 1, 'approved', [on('primary.name'), on('secondary.name')]);
      expect(await w.file(second)).toMatchObject([{ id: card!.id, findingCount: 2 }]);
      const comments = w.db
        .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ?')
        .all(card!.id) as Array<{ content: string }>;
      expect(comments).toHaveLength(1);
      expect(comments[0]!.content).toContain('secondary.name');
    });
  });

  it('files it when git cannot say whether the code changed', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED]);
    w.round(runId, 2, 'approved', []);
    expect(await w.file(runId, new Error('bad object'))).toHaveLength(1);
  });

  it.each([
    ['its lines were edited', diffAt(FINDING.file_path, 275), 0],
    ['its lines were not', diffAt(FINDING.file_path, 900), 1],
  ])('raised again as a blocker, then approved, and %s', async (_name, diff, count) => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'changes_requested', [FINDING]);
    w.round(runId, 3, 'approved', []);
    expect(await w.file(runId, diff)).toHaveLength(count);
  });

  // Line 10 is the waived finding; the blocker's fix touches only its own line.
  it.each([10, 200])(
    'is not retired by a similarly worded blocker (raised at L%i) fixed elsewhere',
    async (blockerLine) => {
      const w = world();
      const runId = w.run();
      const text = '**[6/10]** Missing null guard crashes on empty input.';
      const spot = (line: number) => ({
        file_path: 'server/a.ts',
        line_start: line,
        line_end: line,
      });
      w.round(runId, 1, 'changes_requested', [
        { ...spot(10), body: `${text}${lateFindingNote(1)}` },
        BLOCKER,
      ]);
      w.round(runId, 2, 'changes_requested', [{ ...spot(blockerLine), body: text }]);
      w.round(runId, 3, 'approved', []);
      expect(await w.file(runId, diffAt('server/a.ts', 200))).toHaveLength(1);
      expect(w.filed()[0]!.description).toContain('`server/a.ts` L10');
    },
  );

  it('keeps similarly worded waivers from different commits even on the same line', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'approved', [WAIVED]);
    expect(await w.file(runId)).toMatchObject([{ findingCount: 2 }]);
  });

  it('ignores ordinary findings', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [FINDING]);
    w.round(runId, 2, 'approved', []);
    expect(await w.file(runId)).toEqual([]);
  });

  it('puts several findings on one card', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'approved', [
      WAIVED,
      { ...BLOCKER, body: `${BLOCKER.body}${lateFindingNote(1)}` },
    ]);
    const cards = await w.file(runId);
    expect(cards).toMatchObject([
      { findingCount: 2, title: 'Review follow-up: 2 findings from Keep failure details' },
    ]);
    expect(w.filed()).toHaveLength(1);
    expect(w.filed()[0]!.description).toContain('`server/other.ts` L3');
  });

  it('returns the open card instead of filing again on a rerun of the session', async () => {
    const w = world();
    const first = w.run();
    w.round(first, 1, 'approved', [WAIVED]);
    const [card] = await w.file(first);
    expect(await w.file(first)).toMatchObject([{ id: card!.id }]);

    const second = w.run();
    w.round(second, 1, 'approved', [WAIVED]);
    expect(await w.file(second)).toMatchObject([{ id: card!.id }]);
    expect(w.filed()).toHaveLength(1);
  });

  describe('unrelated waived findings at separate lines of one file', () => {
    const at = (line: number, text: string) => ({
      file_path: 'server/a.ts',
      line_start: line,
      line_end: line,
      body: `**[6/10]** ${text}${lateFindingNote(1)}`,
    });
    const guard = at(10, 'Missing null guard crashes on empty input.');
    const retry = at(200, 'Retry timeout leaves worker process running forever.');

    it('files the new one when an earlier run already has a card', async () => {
      const w = world();
      const first = w.run();
      w.round(first, 1, 'approved', [guard]);
      const [card] = await w.file(first);

      const second = w.run();
      w.round(second, 1, 'approved', [retry]);
      const cards = await w.file(second);

      expect(cards).toHaveLength(1);
      expect(cards[0]!.id).not.toBe(card!.id);
      const filed = w.filed().find((c) => c.id === cards[0]!.id)!;
      expect(filed.description).toContain('Retry timeout leaves worker');
    });

    it('keeps both when they were waived in different rounds', async () => {
      const w = world();
      const runId = w.run();
      w.round(runId, 1, 'changes_requested', [guard, BLOCKER]);
      w.round(runId, 2, 'approved', [retry]);
      expect(await w.file(runId)).toMatchObject([{ findingCount: 2 }]);
    });
  });

  it('finds a waiver in the run an infra retry replaced', async () => {
    const w = world();
    const parent = w.run();
    w.round(parent, 1, 'changes_requested', [BLOCKER]);
    w.round(parent, 2, 'approved', [WAIVED]);
    const retry = w.run(parent);
    w.round(retry, 1, 'approved', []);
    expect(await w.file(retry)).toHaveLength(1);
  });

  it('skips a finding the reviewer withdrew after a reply', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'approved', []);
    const finding = w.db
      .prepare('SELECT id FROM finalize_review_findings WHERE run_id = ? AND file_path = ?')
      .get(runId, WAIVED.file_path) as { id: string };
    w.db
      .prepare(
        `INSERT INTO finalize_finding_replies
           (id, session_id, run_id, finding_id, kind, body, author_name, created_at, outcome)
         VALUES (?, ?, ?, ?, 'dispute', 'no', 'A', 1, 'withdrawn')`,
      )
      .run(randomUUID(), w.sessionId, runId, finding.id);
    expect(await w.file(runId)).toEqual([]);
  });
});

describe('waivedFindingText', () => {
  it('strips the note, and reads only a trailing one as a waiver', () => {
    expect(waivedFindingText(WAIVED.body)).toBe(FINDING.body);
    expect(waivedFindingText(FINDING.body)).toBeNull();
    expect(
      waivedFindingText('**[5/10]** The text "_Not blocking: raised late" is parsed loosely.'),
    ).toBeNull();
    expect(waivedFindingText(`${WAIVED.body}\n\nMore prose.`)).toBeNull();
  });
});

describe('open findings sent with a QA fix', () => {
  it.each([false, true])(
    'rechecks the current head before each request (fixed=%s)',
    async (fixed) => {
      const w = world();
      const runId = w.run();
      w.round(runId, 1, 'approved', [WAIVED]);
      const read = (diff: string) =>
        listQaFixOpenFindings(
          { db: w.db, stmts: w.stmts, runGit: async () => ({ stdout: diff, stderr: '' }) },
          { reviewRunId: runId, worktreePath: '/tmp/wt', headSha: 'after-qa', testDataOnly: false },
        );
      expect(await read('')).toMatchObject([WAIVED]);
      const diff = diffAt(FINDING.file_path, fixed ? 275 : 900);
      expect(await read(diff)).toHaveLength(fixed ? 0 : 1);
      expect(await w.file(runId, diff)).toHaveLength(fixed ? 0 : 1);
      expect(w.filed()).toHaveLength(fixed ? 0 : 1);
    },
  );

  it('settles repeats in earlier rounds when QA fixes the final occurrence', async () => {
    const w = world();
    const runId = w.run();
    w.round(runId, 1, 'changes_requested', [WAIVED, BLOCKER]);
    w.round(runId, 2, 'approved', [WAIVED]);
    expect(await w.file(runId, diffAt(FINDING.file_path, 275))).toEqual([]);
  });

  it('leaves deferred, accepted and ordinary findings out, including on retries', async () => {
    const w = world();
    const prior = w.run();
    w.round(prior, 1, 'approved', [WAIVED]);
    const runId = w.run(prior);
    w.round(runId, 1, 'approved', [
      {
        ...BLOCKER,
        body: `Owned elsewhere.${deferredFindingNote({ title: 'Other work', path: '/card/other' })}`,
      },
      { ...BLOCKER, body: `Accepted elsewhere.${acceptedFindingNote()}` },
      BLOCKER,
    ]);
    const read = (testDataOnly: boolean) =>
      listQaFixOpenFindings(
        { db: w.db, stmts: w.stmts, runGit: async () => ({ stdout: '', stderr: '' }) },
        { reviewRunId: runId, worktreePath: '/tmp/wt', headSha: 'after-qa', testDataOnly },
      );
    expect(await read(false)).toMatchObject([WAIVED]);
    expect(await read(true)).toEqual([]);
  });
});
