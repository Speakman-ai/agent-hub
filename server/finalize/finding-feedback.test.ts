/**
 * Replies and disputes people leave on findings, as the next review pass
 * gets them: which are sent, the caps, the merge with the agent's disputes,
 * and the outcome stored once a pass weighs them.
 */
import '../test/setup.js';
import { describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import { recordFindingReply, listFindingReplies } from './finding-replies.js';
import {
  FINDING_COMMENTS_PER_FINDING_LIMIT,
  loadPendingFindingFeedback,
  mergeDisputes,
  recordFindingFeedbackOutcomes,
  settleFindingFeedback,
} from './finding-feedback.js';
import { findUpheldDisputes, REVIEW_DISPUTE_HARD_CAP } from './review-dispute.js';

function seedSession(): string {
  const id = `sess-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(id, `agent-${uuidv4().slice(0, 8)}`, 'Feedback session');
  return id;
}

function seedRun(sessionId: string, startedAt: number): string {
  const id = `run-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (
        id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
        trigger_source, worktree_path, triggered_by_user_id, author_name, author_email,
        active_seconds_consumed, started_at, ended_at, mode
      ) VALUES (?, 'card-1', ?, 'proj', 'feature/x', 'abc123', ?, 'running', 'review', 'ui_button',
        '/hub/wt/s1', 'user-1', 'T', 't@example.com', 0, ?, NULL, 'full')`,
    )
    .run(id, sessionId, `idem-${uuidv4()}`, startedAt);
  return id;
}

function seedRound(runId: string, round: number, createdAt: number): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_review_rounds (id, run_id, project_id, card_id, session_id, round, verdict, finding_count, created_at)
       VALUES (?, ?, 'proj', NULL, NULL, ?, 'changes_requested', 1, ?)`,
    )
    .run(uuidv4(), runId, round, createdAt);
}

function seedFinding(
  runId: string,
  round: number,
  opts: { body?: string; line?: number; stillRaised?: number | null; file?: string } = {},
): string {
  const threadId = `thread-${uuidv4().slice(0, 8)}`;
  const line = opts.line ?? 4;
  getDb()
    .prepare(
      `INSERT INTO finalize_review_findings
        (id, round_id, run_id, project_id, round, file_path, line_start, line_end, category,
         severity, cluster_key, fingerprint, body, still_raised, created_at, thread_id)
       VALUES (?, 'r', ?, 'proj', ?, ?, ?, ?, 'bug', 6, NULL, 'fp', ?, ?, 1, ?)`,
    )
    .run(
      uuidv4(),
      runId,
      round,
      opts.file ?? 'src/a.ts',
      line,
      line,
      opts.body ?? '**[6/10]** Null check missing.',
      opts.stillRaised ?? null,
      threadId,
    );
  return threadId;
}

function reply(
  sessionId: string,
  runId: string,
  findingId: string,
  kind: 'reply' | 'dispute',
  body: string,
  now: number,
) {
  return recordFindingReply(getDb(), {
    sessionId,
    runId,
    findingId,
    kind,
    body,
    authorUserId: null,
    authorName: 'ana',
    now,
  });
}

describe('loadPendingFindingFeedback', () => {
  it("turns a person's dispute into an implementer dispute on its finding, once", () => {
    const db = getDb();
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 1_000);
    seedRound(runId, 1, 1_100);
    const finding = seedFinding(runId, 1);
    const d = reply(sessionId, runId, finding, 'dispute', 'The caller checks it.', 2_000);

    const feedback = loadPendingFindingFeedback(db, { sessionId, runId, before: 3_000 });
    expect(feedback.disputes).toEqual([
      {
        file_path: 'src/a.ts',
        line_start: 4,
        line_end: 4,
        reason: 'The caller checks it.',
        finding: '**[6/10]** Null check missing.',
        raised_by: 'ana',
        reply_id: d.id,
      },
    ]);

    // Weighed by pass 2; a later pass does not get it again.
    const disputes = mergeDisputes([], feedback.disputes);
    recordFindingFeedbackOutcomes(db, {
      runId,
      round: 2,
      outcomes: settleFindingFeedback(feedback, disputes, [], []),
      now: 3_000,
    });
    expect(loadPendingFindingFeedback(db, { sessionId, runId, before: 9_000 }).disputes).toEqual(
      [],
    );
    const row = db
      .prepare(
        'SELECT consumed_run_id, consumed_round, outcome FROM finalize_finding_replies WHERE id = ?',
      )
      .get(d.id);
    expect(row).toEqual({ consumed_run_id: runId, consumed_round: 2, outcome: 'withdrawn' });
  });

  it('keeps a dispute recorded after the pass started for the next pass', () => {
    const db = getDb();
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 1_000);
    seedRound(runId, 1, 1_100);
    const finding = seedFinding(runId, 1);
    reply(sessionId, runId, finding, 'dispute', 'Late reason.', 5_000);

    expect(loadPendingFindingFeedback(db, { sessionId, runId, before: 4_000 }).disputes).toEqual(
      [],
    );
    expect(
      loadPendingFindingFeedback(db, { sessionId, runId, before: 6_000 }).disputes,
    ).toHaveLength(1);
  });

  it('does not send a dispute on a finding a later pass dropped, or one a ruling settled, and records it not_sent', () => {
    const db = getDb();
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 1_000);
    seedRound(runId, 1, 1_100);
    seedRound(runId, 2, 1_200);
    const dropped = seedFinding(runId, 1, { stillRaised: 0 });
    const ruled = seedFinding(runId, 2, { file: 'src/ruled.ts', line: 9 });
    db.prepare(
      `INSERT INTO finalize_dispute_rulings (session_id, run_id, ruling, note, disputes, created_at)
       VALUES (?, ?, 'agent', 'ok', ?, 1)`,
    ).run(
      sessionId,
      `other-${uuidv4()}`,
      JSON.stringify([
        { file_path: 'src/ruled.ts', line_start: 9, line_end: 9, reason: 'r', finding: 'f' },
      ]),
    );
    const a = reply(sessionId, runId, dropped, 'dispute', 'Already fixed.', 2_000);
    const b = reply(sessionId, runId, ruled, 'dispute', 'Settled already.', 2_000);

    const feedback = loadPendingFindingFeedback(db, { sessionId, runId, before: 3_000 });
    expect(feedback.disputes).toEqual([]);
    expect(feedback.notSent.sort()).toEqual([a.id, b.id].sort());

    recordFindingFeedbackOutcomes(db, {
      runId,
      round: 3,
      outcomes: settleFindingFeedback(feedback, [], [], []),
    });
    const replies = listFindingReplies(db, runId);
    expect(replies.get(dropped)?.[0]).toMatchObject({ kind: 'dispute', outcome: 'not_sent' });
  });

  it("sends a dispute left on the previous run's findings to the next run's first pass", () => {
    const db = getDb();
    const sessionId = seedSession();
    const oldRun = seedRun(sessionId, 1_000);
    seedRound(oldRun, 1, 1_100);
    const finding = seedFinding(oldRun, 1);
    reply(sessionId, oldRun, finding, 'dispute', 'Wrong file.', 2_000);
    const newRun = seedRun(sessionId, 3_000);

    const feedback = loadPendingFindingFeedback(db, { sessionId, runId: newRun, before: 3_500 });
    expect(feedback.disputes).toHaveLength(1);
    recordFindingFeedbackOutcomes(db, {
      runId: newRun,
      round: 1,
      outcomes: settleFindingFeedback(feedback, mergeDisputes([], feedback.disputes), [], []),
    });
    // The new run's lists show it, so its ship state carries the outcome.
    expect(listFindingReplies(db, newRun).get(finding)?.[0].outcome).toBe('withdrawn');
  });

  it('passes plain replies as comments, capped per finding, and sends the overflow on the next pass', () => {
    const db = getDb();
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 1_000);
    seedRound(runId, 1, 1_100);
    const finding = seedFinding(runId, 1);
    const first = reply(sessionId, runId, finding, 'reply', 'We keep it for the API.', 2_000);
    const long = 'x'.repeat(980);
    const extra = [1, 2, 3].map((i) => reply(sessionId, runId, finding, 'reply', long, 2_000 + i));

    const feedback = loadPendingFindingFeedback(db, { sessionId, runId, before: 3_000 });
    expect(feedback.disputes).toEqual([]);
    expect(feedback.comments[0]).toMatchObject({
      reply_id: first.id,
      finding_id: finding,
      author: 'ana',
      body: 'We keep it for the API.',
      finding: '**[6/10]** Null check missing.',
    });
    const sent = feedback.comments.reduce((n, c) => n + c.body.length, 0);
    expect(sent).toBeLessThanOrEqual(FINDING_COMMENTS_PER_FINDING_LIMIT);
    // The reply over the cap is not dropped: it waits for the next pass.
    expect(feedback.comments.map((c) => c.reply_id)).not.toContain(extra[2].id);
    expect(feedback.notSent).toEqual([]);
    recordFindingFeedbackOutcomes(db, {
      runId,
      round: 2,
      outcomes: settleFindingFeedback(feedback, [], [], []),
    });
    const next = loadPendingFindingFeedback(db, { sessionId, runId, before: 9_000 });
    expect(next.comments.map((c) => c.reply_id)).toEqual([extra[2].id]);
    expect(listFindingReplies(db, runId).get(finding)?.at(-1)?.outcome).toBe('pending');
  });

  it('keeps disputes over the per-pass cap pending for the next pass', () => {
    const db = getDb();
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 1_000);
    seedRound(runId, 1, 1_100);
    const finding = seedFinding(runId, 1);
    const all = Array.from({ length: REVIEW_DISPUTE_HARD_CAP + 2 }, (_, i) =>
      reply(sessionId, runId, finding, 'dispute', `reason ${i}`, 2_000 + i),
    );

    const first = loadPendingFindingFeedback(db, { sessionId, runId, before: 3_000 });
    expect(first.disputes).toHaveLength(REVIEW_DISPUTE_HARD_CAP);
    expect(first.notSent).toEqual([]);
    recordFindingFeedbackOutcomes(db, {
      runId,
      round: 2,
      outcomes: settleFindingFeedback(first, mergeDisputes([], first.disputes), [], []),
    });
    const second = loadPendingFindingFeedback(db, { sessionId, runId, before: 9_000 });
    expect(second.disputes.map((d) => d.reply_id)).toEqual(all.slice(-2).map((r) => r.id));
  });
});

describe('settleFindingFeedback', () => {
  it('marks an upheld dispute upheld and moves it to the finding that cites it', () => {
    const disputes = mergeDisputes(
      [{ file_path: 'src/a.ts', line_start: 4, line_end: 4, reason: 'agent says', finding: 'f' }],
      [
        {
          file_path: 'src/a.ts',
          line_start: 4,
          line_end: 4,
          reason: 'person says',
          finding: 'f',
          raised_by: 'ana',
          reply_id: 'r1',
        },
      ],
    );
    expect(disputes.map((d) => d.id)).toEqual(['D1', 'D2']);
    const latest = [
      {
        file_path: 'src/a.ts',
        line_start: 30,
        line_end: 30,
        body: '**[6/10]** [upholds D2] Still.',
      },
    ];
    const upheld = findUpheldDisputes(disputes, latest);
    expect(upheld.map((u) => u.dispute.raised_by)).toEqual(['ana']);
    const outcomes = settleFindingFeedback(
      { disputes: [disputes[1]], comments: [], notSent: [] },
      disputes,
      upheld,
      [{ id: 'thread-new', ...latest[0] }],
    );
    expect(outcomes).toEqual([
      { replyId: 'r1', outcome: 'upheld', carriedFindingId: 'thread-new' },
    ]);
  });
});
