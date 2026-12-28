/**
 * An epic whose manager can post Session forward cards. The bundle importer
 * never brings in a running epic, so the epic is set running and linked to its
 * manager session here. Written straight to the rows: starting it through the
 * API would brief the manager and offer it the ticket, and the ticket has to
 * stay in To Do with no worker. `fake-agent-cli.sh` scripts the manager's cards.
 */
import { getDb, getStmts } from '../db.js';
import { PREVIEW_FIXTURE } from './fixture.js';
import { fixtureAgentId } from './seed.js';

export function seedFixtureForwardCards(projectId: string): void {
  const db = getDb();
  const stmts = getStmts();
  const epicName = PREVIEW_FIXTURE.epics.find((e) => e.key === 'forward-cards')!.name;
  const sessionName = PREVIEW_FIXTURE.sessions.find((s) => s.key === 'forward-manager')!.name;
  const epic = db
    .prepare(
      `SELECT e.id, e.manager_session_id FROM kanban_epics e
         JOIN kanban_boards b ON b.id = e.board_id
        WHERE b.project_id = ? AND e.name = ?`,
    )
    .get(projectId, epicName) as { id: string; manager_session_id: string | null } | undefined;
  const session = db
    .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), sessionName) as { id: string } | undefined;
  if (!epic || !session) throw new Error('Preview fixture: no epic for the forward cards');
  if (epic.manager_session_id) return;
  stmts.updateSessionMode.run('orchestrate', session.id);
  stmts.updateSessionLinkedEpic.run(epic.id, session.id);
  stmts.setEpicManagerSession.run(session.id, epic.id);
  db.prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(epic.id);
}
