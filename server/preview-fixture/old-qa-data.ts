/**
 * What the Hub does at its first start on a database that QA against deployed
 * servers left data in: a plan a person wrote, with a failed result whose finding
 * was filed as a card, is written to a file and removed, and the card stays.
 *
 * A preview starts on an empty database, where that was done with nothing to
 * remove. So this adds the rows and has the same code do it again.
 */
import path from 'path';
import { currentDbHandle } from '../db.js';
import { isOldQaPlan, removeOldQaData } from '../qa-old-data-removal.js';
import {
  addQaCase,
  approveQaPlan,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import { OLD_QA_FINDING_TITLE, OLD_QA_PLAN_ID } from './fixture.js';

/** Does nothing when it was done before. */
export function seedFixtureOldQaData(projectId: string, ownerId: string | null): void {
  const { db, stmts: s } = currentDbHandle();
  if (isOldQaPlan(db, projectId, OLD_QA_PLAN_ID)) return;
  const card = db
    .prepare(
      `SELECT c.id FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? AND c.title = ?`,
    )
    .pluck()
    .get(projectId, OLD_QA_FINDING_TITLE) as string | undefined;
  db.transaction(() => {
    s.insertQaPlan.run(
      ...([OLD_QA_PLAN_ID, projectId, 'manual', 'Check the board on a phone'] as const),
      ...(['The board is usable on a small screen.', null, ownerId] as const),
    );
    const { id: caseId } = addQaCase(OLD_QA_PLAN_ID, {
      title: 'Read a long card title',
      steps: 'Open the board on a phone and find a card with a long title',
      expected: 'The whole title can be read',
    });
    approveQaPlan(OLD_QA_PLAN_ID);
    const { run } = startQaRun(OLD_QA_PLAN_ID, { startedBy: ownerId });
    markQaRunRunning(run.id);
    recordQaResult(run.id, caseId, { verdict: 'fail', actual: 'The title is cut off' });
    db.prepare('UPDATE qa_results SET finding_card_id = ? WHERE run_id = ?').run(
      card ?? null,
      run.id,
    );
    db.prepare('DELETE FROM qa_old_data_removal').run();
  })();
  if (!removeOldQaData(db, path.dirname(db.name))) throw new Error('old QA data was not removed');
}
