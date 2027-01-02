/** Historical QA fix turns, built with the dispatch and follow-up paths and real git edits. */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { currentDbHandle } from '../db.js';
import { linkCardToEpic } from '../routes/board.js';
import { worktreeGitRunner } from '../finalize/base-drift.js';
import { ensureKanbanCardForSession } from '../finalize/ensure-kanban-card.js';
import { dispatchFixMessage } from '../finalize/fix-dispatch.js';
import { fileLateFindingFollowUps } from '../finalize/late-finding-follow-up.js';
import { lateFindingNote, deferredFindingNote } from '../finalize/late-finding-note.js';
import { loadFinalizeQaReport } from '../finalize/qa-fix-findings.js';
import { listQaFixOpenFindings } from '../finalize/qa-fix-open-findings.js';
import { recordReviewRound } from '../finalize/review-history.js';
import { emitFinalizeRunSummary } from '../finalize/run-summary.js';
import { writeFinalizeReviewRoundTimeline } from '../finalize/timeline-message.js';
import {
  startQaRun,
  markQaRunRunning,
  recordQaResult,
  completeQaRunIfCovered,
} from '../qa-status.js';
import type { KanbanColumnRow, SessionRow } from '../types.js';
import { QA_REVIEW_SAMPLES } from './fixture.js';
import { fixtureAgentId } from './seed.js';
import {
  insertFixtureRun,
  insertFixturePlan,
  insertFixtureEnvironment,
  insertFixtureChecks,
  finishFixtureRound,
  sqlTime,
} from './qa-rows.js';

export const QA_LATE_FINDING = {
  file_path: 'server/cards.ts',
  line_start: 12,
  line_end: 12,
  body: `**[5/10]** Archived cards still count toward the board total.${lateFindingNote(1)}`,
};
const CASE = {
  title: 'Archived cards are hidden',
  steps: '1. Open the board.\n2. Archive a card.\n3. Reload.',
  expected: 'The archived card is absent.',
};

export async function seedFixtureQaReviewFindings(projectId: string): Promise<void> {
  const org = currentDbHandle();
  const { db, stmts } = org;
  const timeline = { stmts, broadcast: () => {} };
  for (const sample of QA_REVIEW_SAMPLES) {
    const session = db
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), sample.name) as SessionRow | undefined;
    if (!session) throw new Error(`Preview fixture: no session "${sample.name}"`);
    if (stmts.getLatestFinalizeRunForSession.get(session.id)) continue;
    const { card } = ensureKanbanCardForSession(
      { ...timeline, findAgent: () => null },
      { projectId, session },
    );
    const cwd = await mkdtemp(path.join(tmpdir(), 'qa-review-fixture-'));
    try {
      const git = worktreeGitRunner(cwd);
      await git(['init', '-q', '-b', 'main']);
      await mkdir(path.join(cwd, 'server'));
      const lines = Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`);
      lines[11] = 'export const total = cards.length;';
      const commit = async () => {
        await writeFile(path.join(cwd, QA_LATE_FINDING.file_path), `${lines.join('\n')}\n`);
        await git(['add', '.']);
        await git([
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qm',
          'Update board totals',
        ]);
        return (await git(['rev-parse', 'HEAD'])).trim();
      };
      const reviewedSha = await commit();
      const startedAt = Date.now() - 20 * 60_000;
      const run = insertFixtureRun({
        projectId,
        sessionId: session.id,
        ownerId: session.owner_user_id ?? null,
        headSha: reviewedSha,
        branch: 'fixture/qa-review',
        startedAt,
        endedAt: Date.now(),
      });
      const findings = sample.key === 'none' ? [] : [QA_LATE_FINDING];
      if (sample.key === 'deferred') {
        const epicId = `${run.id}-epic`;
        stmts.createKanbanEpic.run(epicId, card.board_id, 'Board totals', '', '#3366ff', 0, null);
        linkCardToEpic(stmts, { epicId, cardId: card.id, boardId: card.board_id });
        const columns = stmts.getKanbanColumns.all(card.board_id) as KanbanColumnRow[];
        const otherId = `${run.id}-other`;
        stmts.createKanbanCard.run(
          otherId,
          columns.find((c) => c.name === 'To Do')!.id,
          card.board_id,
          'Add the archived cards filter',
          'Owns the archived filter toggle.',
          'medium',
          null,
          null,
          null,
          null,
          null,
          null,
          0,
        );
        linkCardToEpic(stmts, { epicId, cardId: otherId, boardId: card.board_id });
        findings.push({
          ...QA_LATE_FINDING,
          line_start: 18,
          line_end: 18,
          body: `**[5/10]** The archived filter toggle is missing.${deferredFindingNote({
            title: 'Add the archived cards filter',
            path: `/projects/${projectId}/board?card=${otherId}`,
          })}`,
        });
      }
      recordReviewRound(stmts, {
        runId: run.id,
        projectId,
        cardId: card.id,
        sessionId: session.id,
        loopRound: 2,
        headSha: reviewedSha,
        verdict: 'approved',
        findings,
      });
      const reviewMessage = writeFinalizeReviewRoundTimeline(timeline, {
        sessionId: session.id,
        runId: run.id,
        round: 2,
        verdict: 'approved',
        threads: findings.map((f, i) => ({ ...f, id: `${run.id}-finding-${i}` })),
      });
      const stamp = (id: string | null, at: number) => {
        if (id) db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(sqlTime(at), id);
      };
      stamp(reviewMessage, startedAt);
      stmts.updateFinalizeRunReviewerVerdict.run('approved', run.id);
      const plan = insertFixturePlan(run, { title: sample.name, goal: '', cases: [CASE] });
      const round = (n: number, passed: boolean) => {
        const endedAt = startedAt + n * 60_000;
        const environmentId = insertFixtureEnvironment(run, {
          attempt: n,
          bootedAt: endedAt - 50_000,
          endedAt,
        });
        const qaRunIds = Array.from({ length: passed || sample.key === 'data' ? 1 : 2 }, () => {
          const { run: qa } = startQaRun(plan.id, { scope: 'full', startedBy: run.ownerId });
          stmts.setQaRunFinalizeEnvironment.run(environmentId, run.headSha, qa.id);
          markQaRunRunning(qa.id);
          recordQaResult(qa.id, plan.cases[0]!.id, {
            verdict: passed ? 'pass' : sample.key === 'data' ? 'blocked' : 'fail',
            actual: passed
              ? 'The archived card is absent.'
              : sample.key === 'data'
                ? 'No archived cards exist.'
                : 'The archived card reappears after reload.',
            ...(sample.key === 'data' && !passed
              ? {
                  blockedReason: 'missing_test_data' as const,
                  missingData: 'One card archived by another member.',
                }
              : {}),
          });
          completeQaRunIfCovered(qa.id);
          return qa.id;
        });
        insertFixtureChecks(run, n, endedAt);
        return finishFixtureRound(run, {
          plan,
          environmentId,
          qaRunIds,
          round: n,
          fixRounds: n - 1,
          endedAt,
          inTimeline: true,
          followUp: passed ? { kind: 'none' } : { kind: 'fix', fixRound: n, maxFixRounds: 3 },
        });
      };
      const requests = sample.key === 'repeat' ? 2 : 1;
      for (let n = 1; n <= requests; n++) {
        const outcome = round(n, false);
        const openFindings = await listQaFixOpenFindings(org, {
          reviewRunId: run.id,
          worktreePath: cwd,
          headSha: run.headSha,
          testDataOnly: sample.key === 'data',
        });
        const fix = await dispatchFixMessage(
          {
            ...timeline,
            log: () => {},
            turnEnd: {
              subscribe: (_id, onEnd) => {
                onEnd('turn_ended');
                return () => {};
              },
            },
          },
          {
            runId: run.id,
            sessionId: session.id,
            projectId,
            cardId: card.id,
            triggerSource: 'agent_block',
            trigger: {
              openFindings,
              qa: {
                report: loadFinalizeQaReport(org, { id: run.id, qa_outcome: null }, outcome),
                fixRound: n,
                maxFixRounds: 3,
                testData:
                  sample.key === 'data'
                    ? {
                        projectId,
                        source: {
                          kind: 'seed_command',
                          command: 'npm run seed',
                          cwd: null,
                          agentMaySet: false,
                        },
                      }
                    : null,
              },
            },
          },
        );
        stamp(fix.messageId, startedAt + n * 60_000 + 1000);
        if (sample.key === 'fixed' || sample.key === 'repeat')
          lines[11] = 'export const total = cards.filter(c => !c.archived).length;';
        lines[17] = `// QA fix ${n}`;
        run.headSha = await commit();
      }
      const qaOutcome = round(requests + 1, true);
      const followUpCards = await fileLateFindingFollowUps(
        { ...org, broadcast: () => {} },
        {
          reviewRunId: run.id,
          sessionId: session.id,
          cardId: card.id,
          projectId,
          worktreePath: cwd,
          headSha: run.headSha,
        },
      );
      const summary = await emitFinalizeRunSummary(
        { ...timeline, collectCommits: async () => [], collectDiffStat: async () => '' },
        {
          sessionId: session.id,
          runId: run.id,
          round: requests + 1,
          worktreePath: null,
          baseBranch: 'main',
          followUpCards,
          qaOutcome,
        },
      );
      stamp(summary, startedAt + (requests + 1) * 60_000 + 1000);
      // Keep the finished historical run out of automation after preview restarts.
      db.prepare(
        "UPDATE finalize_runs SET status = 'pushed', phase = 'summary', validated_head_sha = ?, failure_reason = NULL WHERE id = ?",
      ).run(run.headSha, run.id);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
