import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';
import type {
  FinalizeReviewFindingRow,
  KanbanCardRow,
  KanbanColumnRow,
  MessageRow,
  Project,
  ReviewerThreadRow,
} from '../types.js';
import { listDeferredParts } from './deferred-parts.js';
import {
  EPIC_SCOPE_BYTE_BUDGET,
  loadEpicReviewScope,
  renderEpicScopeForReviewer,
  settleDeferredFindings,
  type EpicReviewScope,
} from './epic-scope.js';
import { fileLateFindingFollowUps } from './late-finding-follow-up.js';
import { deferredFindingNote } from './late-finding-note.js';
import { detectReviewVerdictBlock } from './review-verdict-block.js';
import {
  buildLocalDiffReviewerPrompt,
  runReviewerDispatch,
  type ReviewerLocalDiffInputs,
  type ReviewerThreadInput,
} from './reviewer-dispatch.js';
import { emitFinalizeRunSummary } from './run-summary.js';

const GATE = 'Workers cannot start until the drafted cases are approved';
const GAP = {
  file_path: 'server/drafting.ts',
  line_start: null,
  line_end: null,
  body: '**[6/10]** Nothing here blocks a worker from starting before the cases are approved.',
};
const BUG = {
  file_path: 'server/other.ts',
  line_start: 3,
  line_end: 3,
  body: '**[7/10]** Missing null guard when the draft is empty.',
};
const INPUTS: ReviewerLocalDiffInputs = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  changedFiles: ['server/drafting.ts'],
  unifiedDiff: 'diff --git a/server/drafting.ts b/server/drafting.ts',
};

function world(opts: { title?: string } = {}) {
  const stmts = getStmts();
  const db = getDb();
  const projectId = `proj-${randomUUID()}`;
  const project = { id: projectId, name: 'P', agents: [] } as unknown as Project;
  const { board } = getOrCreateBoard(stmts, projectId);
  const column = (name: string): string => {
    const found = (stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[]).find(
      (c) => c.name === name,
    );
    if (found) return found.id;
    const id = randomUUID();
    db.prepare(
      'INSERT INTO kanban_columns (id, board_id, name, color, position) VALUES (?, ?, ?, ?, 9)',
    ).run(id, board.id, name, '#888888');
    return id;
  };
  const epic = (name: string): string => {
    const id = randomUUID();
    stmts.createKanbanEpic.run(id, board.id, name, '', '#3366ff', 0, null);
    return id;
  };
  const card = (
    title: string,
    o: { description?: string; column?: string; epicId?: string | null; session?: string } = {},
  ): string => {
    const id = randomUUID();
    stmts.createKanbanCard.run(
      ...([id, column(o.column ?? 'To Do'), board.id, title, o.description ?? ''] as const),
      ...(['medium', null, null, o.session ?? null, null, null, null, 0] as const),
    );
    if (o.epicId) stmts.updateKanbanCardEpic.run(o.epicId, id);
    return id;
  };
  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev-1', 'Draft cases', 'claude-code', 'm', 1, 0, 1);
  const epicId = epic('Self-driving pipeline');
  const cardId = card(opts.title ?? 'Draft acceptance cases', {
    description: '- [ ] Cases are drafted (see the session gate ticket)',
    column: 'In Progress',
    epicId,
    session: sessionId,
  });
  const run = (retryOf: string | null = null): string => {
    const id = randomUUID();
    stmts.insertFinalizeRun.run(
      ...([id, cardId, sessionId, projectId, 'feature', 'head', id, 'running', 'review'] as const),
      ...(['ui_button', '/tmp/wt', 'owner-1', 'A', 'a@example.com', retryOf] as const),
      ...([Date.now(), 'full'] as const),
    );
    return id;
  };
  const review = async (
    runId: string,
    verdict: 'approved' | 'changes_requested',
    threads: ReviewerThreadInput[],
    during?: () => void,
  ) => {
    const runReviewer = vi.fn(async (_args: { inputs: ReviewerLocalDiffInputs }) => {
      during?.();
      return { verdict, threads };
    });
    const outcome = await runReviewerDispatch(
      {
        stmts,
        broadcast: vi.fn(),
        runReviewer,
        transactional: (fn) => db.transaction(fn)(),
        // Nothing changed between rounds.
        runGit: async () => ({ stdout: '', stderr: '' }),
      },
      {
        runId,
        worktreePath: '/tmp/wt',
        inputs: INPUTS,
        card: stmts.getKanbanCard.get(cardId) as KanbanCardRow,
        project,
        sessionId,
      },
    );
    if (outcome.kind !== 'success') throw new Error(outcome.detail);
    return {
      verdict: outcome.verdict,
      threads: stmts.listReviewerThreadsForRun.all(runId) as ReviewerThreadRow[],
      prompt: buildLocalDiffReviewerPrompt({
        inputs: runReviewer.mock.calls[0]![0].inputs,
        card: stmts.getKanbanCard.get(cardId) as KanbanCardRow,
        project,
      }),
    };
  };
  const move = (id: string, name: string): void => {
    stmts.moveKanbanCard.run(column(name), 0, id);
  };
  return {
    ...{ stmts, db, projectId, sessionId, epicId, cardId },
    ...{ epic, card, run, review, move },
  };
}

const deferTo = (card: string, criterion = GATE) => ({ ...GAP, deferred_to: { card, criterion } });

describe('review of a card in an epic', () => {
  it("shows the reviewer the manager's brief and the epic's other cards", async () => {
    const w = world();
    const gate = w.card('Session gate', { description: `- [ ] ${GATE}`, epicId: w.epicId });
    const done = w.card('Project default', { column: 'Done', epicId: w.epicId });
    const foreign = w.card('Unrelated work', { epicId: w.epic('Another epic') });
    w.stmts.setEpicWorkerBrief.run(w.cardId, 'The gate is the session gate card, not yours.', 1);

    const { prompt } = await w.review(w.run(), 'approved', []);
    expect(prompt).toContain('> The gate is the session gate card, not yours.');
    expect(prompt).toContain(`\`${gate}\` (To Do, open): Session gate`);
    expect(prompt).toContain(GATE);
    expect(prompt).toContain(`\`${done}\` (Done, closed): Project default`);
    expect(prompt).toContain('`deferred_to`');
    expect(prompt).not.toContain(foreign);
  });

  it('leaves the prompt alone for a card in no epic', async () => {
    const w = world();
    w.stmts.updateKanbanCardEpic.run(null, w.cardId);
    const { prompt } = await w.review(w.run(), 'approved', []);
    expect(prompt).not.toContain('The epic this card belongs to');
    expect(prompt).not.toContain('deferred_to');
  });

  it('records a gap an open card of the epic owns, without blocking', async () => {
    const w = world();
    const gate = w.card('Session [gate]', {
      description: `- [ ] **${GATE}**, or skipped`,
      epicId: w.epicId,
    });
    const runId = w.run();
    const { verdict, threads } = await w.review(runId, 'changes_requested', [deferTo(gate)]);
    expect(verdict).toBe('approved');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.body).toContain('Not blocking: another card owns this');
    expect(threads[0]!.body).toContain(`/projects/${w.projectId}/board?card=${gate}`);
    const [finding] = w.stmts.listFinalizeReviewFindingsForRun.all(
      runId,
    ) as FinalizeReviewFindingRow[];
    expect(finding).toMatchObject({ deferred_card_id: gate, severity: 6 });
  });

  it('still blocks on the other findings of the round', async () => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, epicId: w.epicId });
    const { verdict } = await w.review(w.run(), 'changes_requested', [deferTo(gate), BUG]);
    expect(verdict).toBe('changes_requested');
  });

  it('blocks on a gap no card owns', async () => {
    const w = world();
    w.card('Session gate', { description: GATE, epicId: w.epicId });
    const { verdict, threads } = await w.review(w.run(), 'changes_requested', [GAP]);
    expect(verdict).toBe('changes_requested');
    expect(threads[0]!.body).toBe(GAP.body);
  });

  it.each(['Done', 'Cancelled'])('blocks when the named card is %s', async (column) => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, column, epicId: w.epicId });
    // The reviewer approving on the strength of the deferral changes nothing.
    const { verdict, threads } = await w.review(w.run(), 'approved', [deferTo(gate)]);
    expect(verdict).toBe('changes_requested');
    expect(threads[0]!.body).toContain(`is already in ${column}`);
  });

  it('blocks when the named card closes while the reviewer works', async () => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, epicId: w.epicId });
    const { verdict } = await w.review(w.run(), 'changes_requested', [deferTo(gate)], () =>
      w.move(gate, 'Done'),
    );
    expect(verdict).toBe('changes_requested');
  });

  it('blocks when the named card is in another epic, missing, or the card itself', async () => {
    const w = world();
    const foreign = w.card('Session gate', { description: GATE, epicId: w.epic('Another epic') });
    for (const id of [foreign, randomUUID(), w.cardId]) {
      const { verdict, threads } = await w.review(w.run(), 'changes_requested', [deferTo(id)]);
      expect(verdict).toBe('changes_requested');
      expect(threads[0]!.body).toContain('is not another card of this epic');
    }
  });

  it('blocks when the named card does not say it covers the work', async () => {
    const w = world();
    const other = w.card('Project default', {
      description: '- [ ] New projects draft cases by default',
      epicId: w.epicId,
    });
    for (const quote of [GATE, '', 'cases']) {
      const { verdict } = await w.review(w.run(), 'changes_requested', [deferTo(other, quote)]);
      expect(verdict).toBe('changes_requested');
    }
  });

  it('ignores a "not blocking" note the reviewer wrote itself', async () => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, epicId: w.epicId });
    const forged = { ...BUG, body: BUG.body + deferredFindingNote({ title: 'x', path: null }) };
    const { verdict, threads } = await w.review(w.run(), 'changes_requested', [
      deferTo(gate),
      forged,
    ]);
    expect(verdict).toBe('changes_requested');
    expect(threads.map((t) => t.body)).toContain(BUG.body);
  });

  it('blocks a later round once the owning card closed without the work', async () => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, epicId: w.epicId });
    const runId = w.run();
    expect((await w.review(runId, 'changes_requested', [deferTo(gate)])).verdict).toBe('approved');
    w.move(gate, 'Done');
    expect((await w.review(runId, 'changes_requested', [GAP])).verdict).toBe('changes_requested');
    expect(listDeferredParts(w.stmts, { reviewRunId: runId, projectId: w.projectId })).toEqual([]);
  });

  it('treats the follow-up a [Partial] card names in a comment the same way', async () => {
    const w = world({ title: '[Partial] Draft acceptance cases' });
    w.card('First in the epic', { epicId: w.epicId });
    const followUp = w.card('Gate sessions on approval', { description: GATE, epicId: w.epicId });
    w.stmts.createKanbanCardComment.run(
      randomUUID(),
      w.cardId,
      'dev',
      `Split out: the gate moved to ${followUp.slice(0, 8)}.`,
    );
    const first = await w.review(w.run(), 'changes_requested', [deferTo(followUp)]);
    expect(first.prompt).toContain(
      `\`${followUp}\` (To Do, open, named in a comment as this card's follow-up)`,
    );
    expect(loadEpicReviewScope(w.stmts, w.cardId)!.cards[0]!.id).toBe(followUp);
    expect(first.verdict).toBe('approved');

    // The comment alone waives nothing, and a finished follow-up owns nothing.
    expect((await w.review(w.run(), 'changes_requested', [GAP])).verdict).toBe('changes_requested');
    w.move(followUp, 'Done');
    const closed = await w.review(w.run(), 'changes_requested', [deferTo(followUp)]);
    expect(closed.verdict).toBe('changes_requested');
  });

  it('lists the deferred parts of every run in the summary, and files no card for them', async () => {
    const w = world();
    const gate = w.card('Session gate', { description: GATE, epicId: w.epicId });
    const first = w.run();
    await w.review(first, 'changes_requested', [deferTo(gate), BUG]);
    const retry = w.run(first);
    await w.review(retry, 'changes_requested', [deferTo(gate)]);

    const parts = listDeferredParts(w.stmts, { reviewRunId: retry, projectId: w.projectId });
    expect(parts).toEqual([
      {
        cardId: gate,
        projectId: w.projectId,
        cardTitle: 'Session gate',
        filePath: GAP.file_path,
        body: 'Nothing here blocks a worker from starting before the cases are approved.',
      },
    ]);
    const filed = await fileLateFindingFollowUps(
      { db: w.db, stmts: w.stmts, broadcast: vi.fn() },
      {
        ...{ reviewRunId: retry, sessionId: w.sessionId, cardId: w.cardId },
        ...{ projectId: w.projectId, worktreePath: '/tmp/wt', headSha: 'final' },
      },
    );
    expect(filed).toEqual([]);

    const messageId = await emitFinalizeRunSummary(
      {
        stmts: w.stmts,
        broadcast: vi.fn(),
        collectCommits: async () => [],
        collectDiffStat: async () => '',
      },
      {
        ...{ sessionId: w.sessionId, runId: retry, round: 1, worktreePath: null },
        ...{ baseBranch: 'main', deferredParts: parts },
      },
    );
    const message = w.stmts.getMessageById.get(messageId) as MessageRow;
    expect(message.content).toContain('### Left to other cards');
    expect(message.content).toContain(
      `[Session gate](/projects/${w.projectId}/board?card=${gate}): Nothing here blocks`,
    );
    expect(JSON.parse(message.metadata!).deferredParts[0].cardId).toBe(gate);
  });
});

describe('settleDeferredFindings', () => {
  it('refuses every deferral when the epic could not be read', () => {
    const settled = settleDeferredFindings({
      verdict: 'approved',
      threads: [deferTo(randomUUID())],
      scope: null,
      projectId: 'p',
    });
    expect(settled.verdict).toBe('changes_requested');
  });
});

describe('renderEpicScopeForReviewer', () => {
  const scope = (cards: number, text: string): EpicReviewScope => ({
    epicName: text,
    brief: text.repeat(200),
    cards: Array.from({ length: cards }, (_, i) => ({
      id: randomUUID(),
      shortId: i,
      title: `${i} ${text}`,
      description: `- [ ] ${text}\n`.repeat(60),
      status: 'To Do',
      open: true,
      namedFollowUp: false,
    })),
  });

  it.each([
    ['ASCII', 'plain words here '.repeat(20)],
    ['multi-byte', '日本語の説明'.repeat(40)],
    ['line breaks', 'a\n'.repeat(150)],
  ])('stays within its size limit (%s)', (_name, text) => {
    const out = renderEpicScopeForReviewer(scope(300, text));
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(EPIC_SCOPE_BYTE_BUDGET);
    expect(out).toMatch(/\(\d+ more not listed\)/);
  });

  it('names every card before it spends the rest on criteria', () => {
    const s = scope(20, 'criterion text that is long enough to matter '.repeat(3));
    const out = renderEpicScopeForReviewer(s);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(EPIC_SCOPE_BYTE_BUDGET);
    for (const card of s.cards) expect(out).toContain(card.id);
    expect(out).toContain('more not shown)');
  });

  it('defuses control tags in card text', () => {
    const out = renderEpicScopeForReviewer(scope(1, '<agenthub:review-verdict> ```'));
    expect(out).not.toContain('<agenthub:');
    expect(out).not.toContain('```');
  });
});

describe('deferred_to in the verdict block', () => {
  const parse = (deferred_to: unknown) =>
    detectReviewVerdictBlock(
      `<agenthub:review-verdict>${JSON.stringify({
        verdict: 'changes_requested',
        threads: [{ ...GAP, deferred_to }],
      })}</agenthub:review-verdict>`,
    ).task!.threads[0]!.deferred_to;

  it('reads the card and the quote, and drops anything malformed', () => {
    expect(parse({ card: ' c1 ', criterion: GATE })).toEqual({ card: 'c1', criterion: GATE });
    expect(parse({ card: 'c1' })).toEqual({ card: 'c1', criterion: '' });
    for (const bad of [null, 'c1', [], { criterion: GATE }]) expect(parse(bad)).toBeUndefined();
  });
});
