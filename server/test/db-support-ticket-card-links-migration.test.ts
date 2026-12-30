/**
 * The links between tickets and cards on a database from a release without
 * `support_ticket_card_links`, and after such a release ran again in between.
 */
import { describe, expect, it, vi } from 'vitest';
import path from 'path';
import type Database from 'better-sqlite3';
import { openScratchDb } from './destructive-db.js';

const PROJECT = 'links-migration';

async function start() {
  vi.resetModules();
  const { getDb } = await import('../db.js');
  const { supportTicketIdsForCards } = await import('../support-tickets-store.js');
  return {
    db: getDb(),
    ticketsOf: (cardId: string) => supportTicketIdsForCards(PROJECT, [cardId]).sort(),
  };
}

/** What a release without the table does when it converts a ticket. */
function convertOnOldRelease(db: Database.Database, ticketId: string, cardId: string) {
  db.prepare(
    "UPDATE support_tickets SET converted_card_id = ?, status = 'converted' WHERE id = ?",
  ).run(cardId, ticketId);
}

describe('support_ticket_card_links', () => {
  it('is filled from both sides of the link, on every start', async () => {
    const dbPath = path.join(process.env.AGENT_HUB_DATA_DIR!, 'agent-hub.db');
    let { db, ticketsOf } = await start();
    db.exec(`
      DROP TABLE support_ticket_card_links;
      INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', '${PROJECT}', 'Board');
      INSERT INTO kanban_columns (id, board_id, name, position) VALUES ('done', 'b', 'Done', 0);
      INSERT INTO support_tickets (id, project_id, body, status, converted_card_id) VALUES
        ('original', '${PROJECT}', 'x', 'converted', 'second'),
        ('duplicate', '${PROJECT}', 'x', 'converted', 'first'),
        ('orphan', '${PROJECT}', 'x', 'converted', 'deleted-card');
      INSERT INTO kanban_cards (id, column_id, board_id, title, support_ticket_id, customer_report_id) VALUES
        ('first', 'done', 'b', 'First', 'original', 'original'),
        ('second', 'done', 'b', 'Second', 'original', 'original'),
        ('dangling', 'done', 'b', 'Its ticket was deleted', 'gone', 'gone');
    `);
    db.close();

    ({ db, ticketsOf } = await start());
    const links = () =>
      db
        .prepare(
          'SELECT support_ticket_id AS t, card_id AS c FROM support_ticket_card_links ORDER BY t, c',
        )
        .all();
    expect(links()).toEqual([
      { t: 'duplicate', c: 'first' },
      { t: 'original', c: 'first' },
      { t: 'original', c: 'second' },
    ]);

    // A person moved both tickets off cards, and the release before ran after that.
    const store = await import('../support-tickets-store.js');
    store.unlinkSupportTicketFromCard('original', 'first');
    store.convertSupportTicketToCard('duplicate', 'second');
    store.unlinkSupportTicketFromCard('duplicate', 'first');
    expect(ticketsOf('first')).toEqual([]);
    db.close();
    const old = openScratchDb(dbPath);
    convertOnOldRelease(old, 'duplicate', 'first');
    old.close();

    ({ db, ticketsOf } = await start());
    expect(ticketsOf('first')).toEqual(['duplicate']);
    expect(ticketsOf('second')).toEqual(['duplicate', 'original']);
    // A duplicate does not take the place of the ticket the card named.
    expect(
      db.prepare("SELECT support_ticket_id FROM kanban_cards WHERE id = 'first'").pluck().get(),
    ).toBeNull();
    db.close();
  });
});
