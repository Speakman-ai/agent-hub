import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { currentDbHandle } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';
import { QA_REVIEW_SAMPLES } from './fixture.js';
import { QA_LATE_FINDING, seedFixtureQaReviewFindings } from './qa-review-findings.js';
import { fixtureAgentId } from './seed.js';
import type { FinalizeRunRow, KanbanCardRow, KanbanPhaseRow, MessageRow } from '../types.js';
import { LATE_FINDING_CARD_LABEL } from '../finalize/late-finding-follow-up.js';

vi.mock('../orgs.js', async (original) => ({
  ...(await original<object>()),
  getActiveOrgId: () => 'org',
}));

describe('QA fix requests with open review findings in the preview', () => {
  it('seeds each acceptance scenario through dispatch and follow-up filing, once', async () => {
    const { db, stmts } = currentDbHandle();
    const projectId = `qa-review-${randomUUID()}`;
    const { board } = getOrCreateBoard(stmts, projectId);
    const ids = new Map(
      QA_REVIEW_SAMPLES.map((sample) => {
        const id = randomUUID();
        stmts.createSession.run(
          id,
          fixtureAgentId(projectId, 'dev'),
          sample.name,
          'claude-code',
          'model',
          0,
          0,
          1,
        );
        return [sample.key, id];
      }),
    );
    await seedFixtureQaReviewFindings(projectId);
    const count = () =>
      db
        .prepare(
          'SELECT COUNT(*) AS n FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE agent_id = ?)',
        )
        .get(fixtureAgentId(projectId, 'dev'));
    const before = count();
    await seedFixtureQaReviewFindings(projectId);
    expect(count()).toEqual(before);

    for (const { key } of QA_REVIEW_SAMPLES) {
      const sessionId = ids.get(key)!;
      const messages = stmts.getMessages.all(sessionId) as MessageRow[];
      const fixes = messages.filter(
        (m) => JSON.parse(m.metadata ?? '{}').kind === 'finalize_fix_dispatch',
      );
      expect(fixes).toHaveLength(key === 'repeat' ? 2 : 1);
      const first = fixes[0]!.content;
      if (key === 'none' || key === 'data') {
        expect(first).not.toMatch(/Reviewer notes|Not blocking|Archived cards still count/);
      } else {
        expect(first).toContain(QA_LATE_FINDING.file_path);
        expect(first).toContain(QA_LATE_FINDING.body);
      }
      expect(first).not.toContain('The archived filter toggle is missing');
      if (key === 'data') {
        expect(first).toContain('One card archived by another member.');
        expect(first).toContain('not product code, tests or the QA cases');
      } else {
        expect(first).toContain('Steps:\n> 1. Open the board.');
        expect(first).toContain('The archived card reappears after reload.');
      }
      if (key === 'repeat')
        expect(fixes[1]!.content).not.toMatch(/Reviewer notes|Archived cards still count/);
      const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow;
      expect(run.status).toBe('pushed');
      if (key === 'deferred') {
        const epicId = `${run.id}-epic`;
        const phases = stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[];
        expect(phases).toHaveLength(1);
        const epicCards = stmts.getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
        expect(epicCards).toHaveLength(3);
        for (const card of epicCards) expect(card.phase_id).toBe(phases[0]!.id);
      }
      const cards = db
        .prepare('SELECT * FROM kanban_cards WHERE board_id = ? AND labels = ? AND source_id = ?')
        .all(board.id, LATE_FINDING_CARD_LABEL, run.id) as KanbanCardRow[];
      const leftOpen = key === 'open' || key === 'deferred' || key === 'data';
      expect(cards).toHaveLength(leftOpen ? 1 : 0);
      const summary = messages.find(
        (m) => JSON.parse(m.metadata ?? '{}').kind === 'finalize_run_summary',
      );
      expect(summary).toBeDefined();
      if (leftOpen) {
        expect(cards[0]!.description).toContain(
          'Archived cards still count toward the board total.',
        );
        expect(summary!.content).toContain(`/projects/${projectId}/board?card=${cards[0]!.id}`);
      } else {
        expect(summary!.content).not.toContain('Open review findings');
      }
    }
  }, 60_000);
});
