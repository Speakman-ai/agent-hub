/**
 * What an epic manager is waiting on a person to decide.
 *
 * Three kinds of row, told apart by their target:
 *   - no target: the manager's own open question (an unanswered ask picker)
 *   - card_id:   a card not to be offered until the person decides
 *   - phase_id:  every card of a phase, likewise
 *
 * Rows belong to the manager session that asked, so replacing the manager
 * leaves nothing held. A hold only stops the server from offering a card; a
 * start someone asks for still goes through.
 *
 * A person's message marks the rows answered instead of deleting them: when
 * the manager replies by asking again ("what was the question?"), the same
 * cards are still undecided and the rows reopen.
 */
import { v4 as uuidv4 } from 'uuid';
import type { Database } from 'better-sqlite3';

export interface EpicManagerHoldRow {
  id: string;
  epic_id: string;
  session_id: string;
  card_id: string | null;
  phase_id: string | null;
  question: string | null;
  created_at: number;
  /** When a person spoke in the manager session; null while undecided. */
  answered_at: number | null;
}

export interface HoldTarget {
  cardId?: string | null;
  phaseId?: string | null;
}

export class EpicManagerHoldStore {
  constructor(private readonly db: Database) {}

  /** Record a hold, reopening the target's row when it has one. */
  put(
    args: { epicId: string; sessionId: string; question?: string | null; now: number } & HoldTarget,
  ): EpicManagerHoldRow {
    const cardId = args.cardId ?? null;
    const phaseId = args.phaseId ?? null;
    const existing = this.db
      .prepare(
        `SELECT id FROM epic_manager_holds
          WHERE epic_id = ? AND session_id = ? AND card_id IS ? AND phase_id IS ?`,
      )
      .get(args.epicId, args.sessionId, cardId, phaseId) as { id: string } | undefined;
    const id = existing?.id ?? uuidv4();
    if (existing) {
      this.db
        .prepare(
          `UPDATE epic_manager_holds
              SET answered_at = NULL, question = COALESCE(?, question) WHERE id = ?`,
        )
        .run(args.question ?? null, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO epic_manager_holds
             (id, epic_id, session_id, card_id, phase_id, question, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, args.epicId, args.sessionId, cardId, phaseId, args.question ?? null, args.now);
    }
    return this.db
      .prepare('SELECT * FROM epic_manager_holds WHERE id = ?')
      .get(id) as EpicManagerHoldRow;
  }

  open(epicId: string, sessionId: string): EpicManagerHoldRow[] {
    return this.db
      .prepare(
        `SELECT * FROM epic_manager_holds
          WHERE epic_id = ? AND session_id = ? AND answered_at IS NULL ORDER BY rowid`,
      )
      .all(epicId, sessionId) as EpicManagerHoldRow[];
  }

  answered(epicId: string, sessionId: string): EpicManagerHoldRow[] {
    return this.db
      .prepare(
        `SELECT * FROM epic_manager_holds
          WHERE epic_id = ? AND session_id = ? AND answered_at IS NOT NULL ORDER BY rowid`,
      )
      .all(epicId, sessionId) as EpicManagerHoldRow[];
  }

  /** Whether an open hold of the epic's current manager covers the card, by itself or by phase. */
  covers(cardId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM kanban_cards c
             JOIN kanban_epics e ON e.id = c.epic_id
             JOIN epic_manager_holds h
               ON h.epic_id = e.id AND h.session_id = e.manager_session_id
            WHERE c.id = ? AND h.answered_at IS NULL
              AND (h.card_id = c.id OR h.phase_id = c.phase_id)
            LIMIT 1`,
        )
        .get(cardId) !== undefined
    );
  }

  /** A person spoke in the manager session: everything it was waiting on is answered. */
  markAnswered(sessionId: string, now: number): void {
    this.db
      .prepare(
        'UPDATE epic_manager_holds SET answered_at = ? WHERE session_id = ? AND answered_at IS NULL',
      )
      .run(now, sessionId);
  }

  reopen(id: string): void {
    this.db.prepare('UPDATE epic_manager_holds SET answered_at = NULL WHERE id = ?').run(id);
  }

  delete(id: string, epicId: string): boolean {
    return (
      this.db.prepare('DELETE FROM epic_manager_holds WHERE id = ? AND epic_id = ?').run(id, epicId)
        .changes > 0
    );
  }

  deleteAnswered(epicId: string): void {
    this.db
      .prepare('DELETE FROM epic_manager_holds WHERE epic_id = ? AND answered_at IS NOT NULL')
      .run(epicId);
  }

  deleteForCard(cardId: string): void {
    this.db.prepare('DELETE FROM epic_manager_holds WHERE card_id = ?').run(cardId);
  }

  deleteForEpic(epicId: string): void {
    this.db.prepare('DELETE FROM epic_manager_holds WHERE epic_id = ?').run(epicId);
  }
}
