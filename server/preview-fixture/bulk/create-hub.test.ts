/** The generated Hub: made on the released schema, then upgraded by this branch. */
import '../../test/setup.js';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb, openDbHandle } from '../../db.js';
import { assertOwnDataDir, isCopiedDatabase } from '../../hub-data-owner.js';
import { projectSpend } from '../../project-spend.js';
import { backfillSpendLedger } from '../../spend-ledger.js';
import { createReleasedDatabase } from '../../test/released-database.js';
import { previewBulkEnabled } from '../readiness.js';
import { createBulkHub, fillBulkDatabase } from './create-hub.js';
import {
  BULK_COLLEAGUES,
  BULK_LANDMARKS,
  BULK_PROJECTS,
  BULK_USERS,
  LONG_SESSIONS,
} from './projects.js';
import type { Row } from './row-writer.js';
import { writeBulkRows } from './hub-rows.js';

const NOW = new Date('2027-03-04T05:06:07Z');
const tempDir = () => mkdtempSync(path.join(tmpdir(), 'ah-bulk-hub-'));

function rowsOf(seed: number, now: Date): Array<[string, Row]> {
  const rows: Array<[string, Row]> = [];
  writeBulkRows({ seed, now, write: (table, row) => rows.push([table, row]) });
  return rows;
}

const hub = tempDir();
beforeAll(() => {
  createBulkHub({ dataDir: hub, now: NOW });
}, 60_000);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('the generated Hub', () => {
  it('is the same for the same seed, and moves with the time it is made', () => {
    const rows = rowsOf(7, NOW);
    expect(rowsOf(7, NOW)).toEqual(rows);
    expect(rowsOf(8, NOW)).not.toEqual(rows);

    const later = rowsOf(7, new Date(NOW.getTime() + 86_400_000));
    expect(later).toHaveLength(rows.length);
    const session = (from: typeof rows) => from.find(([table]) => table === 'sessions')![1];
    expect(session(later).id).toBe(session(rows).id);
    const at = (row: Row) => Date.parse(`${row.created_at}Z`);
    expect(at(session(later)) - at(session(rows))).toBe(86_400_000);
  }, 60_000);

  it('has no address outside example.com, and nothing from the future or still going on', () => {
    const rows = rowsOf(7, NOW);
    const text = JSON.stringify([
      rows,
      BULK_USERS,
      BULK_COLLEAGUES,
      readFileSync(path.join(hub, 'projects.json'), 'utf8'),
    ]);
    const addresses = text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [];
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.filter((a) => !a.endsWith('@example.com'))).toEqual([]);
    expect(text).not.toMatch(/https?:\/\//);

    const now = NOW.toISOString().replace('T', ' ').slice(0, 19);
    const late = rows.filter(
      ([, r]) => String(r.updated_at ?? r.created_at ?? '') > now || Number(r.ended_at) > +NOW,
    );
    expect(late).toEqual([]);
    const open = rows.filter(([table, r]) => table === 'finalize_runs' && !r.ended_at);
    expect(open).toEqual([]);
    expect(
      rows.filter(([t, r]) => t === 'finalize_qa_environments' && r.cleanup !== 'done'),
    ).toEqual([]);
  }, 60_000);

  it('keeps all its rows through the migrations of this branch, and is no copy', () => {
    const count = (db: Database.Database, table: string) =>
      db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
    const tables = ['kanban_cards', 'messages', 'session_events', 'wiki_pages', 'qa_results'];
    const before = new Database(path.join(hub, 'agent-hub.db'), { readonly: true });
    const expected = tables.map((t) => count(before, t));
    before.close();

    initDb(hub);
    const db = getDb();
    expect(tables.map((t) => count(db, t))).toEqual(expected);
    expect(isCopiedDatabase(db)).toBe(false);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const cards = db
      .prepare(
        `SELECT COUNT(*) FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
          WHERE b.project_id = ?`,
      )
      .pluck();
    for (const { id, cards: planned } of BULK_PROJECTS) {
      expect(cards.get(id)).toBe(Object.values(planned).reduce((a, b) => a + b, 0));
    }
    const messages = db.prepare(
      `SELECT COUNT(m.id) AS n, MAX(LENGTH(m.content)) AS longest
           FROM sessions s JOIN messages m ON m.session_id = s.id WHERE s.name = ? GROUP BY s.id`,
    );
    expect(messages.get(BULK_LANDMARKS.longestSession)).toMatchObject({
      n: LONG_SESSIONS[0].messages,
    });
    const { longest } = messages.get(BULK_LANDMARKS.longestMessage) as { longest: number };
    expect(longest).toBeGreaterThanOrEqual(400_000);
    const comments = db
      .prepare(
        `SELECT COUNT(*) FROM kanban_card_comments m JOIN kanban_cards c ON c.id = m.card_id
          WHERE c.title = ?`,
      )
      .pluck();
    expect(comments.get(BULK_LANDMARKS.busiestCard)).toBe(600);
    const found = db
      .prepare(`SELECT COUNT(*) FROM wiki_pages_fts WHERE wiki_pages_fts MATCH 'invoice'`)
      .pluck()
      .get();
    expect(found).toBeGreaterThan(0);
  }, 60_000);

  it('answers the spend of its largest project fast', async () => {
    initDb(hub);
    const db = getDb();
    const { id } = BULK_PROJECTS[0]!;
    const agents = db.prepare('SELECT DISTINCT agent_id FROM sessions').pluck().all() as string[];
    const own = new Set(agents.filter((a) => a.startsWith(id)));
    await backfillSpendLedger(db, (agentId) => (own.has(agentId) ? id : null));
    const reported = db
      .prepare(
        `SELECT COUNT(*) AS turns, SUM(json_extract(e.payload, '$.costUsd')) AS usd
           FROM session_events e JOIN messages m ON m.id = e.parent_id
           JOIN sessions s ON s.id = m.session_id
          WHERE e.event_type = 'result' AND s.agent_id IN (SELECT value FROM json_each(?))`,
      )
      .get(JSON.stringify([...own])) as { turns: number; usd: number };

    const started = performance.now();
    const { totals, by_epic } = projectSpend(db, id);
    const took = performance.now() - started;
    expect(totals.priced.turns + totals.unpriced.turns).toBe(reported.turns);
    expect(reported.turns).toBeGreaterThan(1000);
    expect(totals.total_usd).toBeCloseTo(reported.usd, 4);
    expect(by_epic.length).toBeGreaterThan(10);
    expect(took).toBeLessThan(200);
  }, 60_000);

  it('has the text of a reply among its events, where the chat takes it from', () => {
    const rows = rowsOf(7, NOW);
    const text = new Map<unknown, unknown>();
    const parents = new Set<unknown>();
    for (const [table, row] of rows) {
      if (table !== 'session_events') continue;
      parents.add(row.parent_id);
      const event = JSON.parse(String(row.payload)) as { type: string; text?: string };
      if (event.type === 'assistant_text') text.set(row.parent_id, event.text);
    }
    expect(parents.size).toBeGreaterThan(0);
    const wrong = rows.filter(
      ([table, r]) => table === 'messages' && parents.has(r.id) && text.get(r.id) !== r.content,
    );
    expect(wrong).toEqual([]);
  }, 60_000);

  it('shows every run in the chat of its session, one after the other, with its QA result', () => {
    const rows = rowsOf(7, NOW);
    const of = (table: string) => rows.filter(([t]) => t === table).map(([, r]) => r);
    const messages = of('messages').filter((m) => m.metadata);
    const told = (kind: string) =>
      new Map(
        messages
          .map((m) => ({ m, meta: JSON.parse(String(m.metadata)) as Record<string, unknown> }))
          .filter(({ meta }) => meta.kind === kind)
          .map(({ m, meta }) => [meta.runId, { sessionId: m.session_id, meta }]),
      );
    const ends = told('finalize_run_terminal');
    const qa = told('finalize_qa_round');
    const bySession = new Map<unknown, Row[]>();
    for (const run of of('finalize_runs')) {
      expect(ends.get(run.id)).toMatchObject({
        sessionId: run.session_id,
        meta: { status: run.status },
      });
      const outcome = run.qa_outcome ? JSON.parse(String(run.qa_outcome)) : null;
      if (outcome && outcome.status !== 'skipped') {
        expect(qa.get(run.id)?.meta).toMatchObject({ progress: { outcome } });
      }
      bySession.set(run.session_id, [...(bySession.get(run.session_id) ?? []), run]);
    }
    expect(qa.size).toBe(BULK_PROJECTS.reduce((n, p) => n + p.qaRounds, 0));
    for (const runs of bySession.values()) {
      runs.sort((a, b) => Number(a.started_at) - Number(b.started_at));
      for (const [i, run] of runs.slice(1).entries()) {
        expect(Number(run.started_at)).toBeGreaterThan(Number(runs[i]!.ended_at));
      }
    }
  }, 60_000);

  it('opens in the preview it was made for, also after a restart', () => {
    const dir = tempDir();
    vi.stubEnv('AGENT_HUB_PREVIEW_FIXTURE', '1');
    try {
      // The two steps of the container's command, each a process of its own there.
      expect(createBulkHub({ dataDir: dir, now: NOW })).not.toBeNull();
      const { db } = openDbHandle(dir);
      expect(isCopiedDatabase(db)).toBe(false);
      expect(() => assertOwnDataDir(dir)).not.toThrow();
      expect(createBulkHub({ dataDir: dir, now: NOW })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('leaves an existing database alone', () => {
    expect(createBulkHub({ dataDir: hub, now: NOW })).toBeNull();
  });

  it('is only made for a preview that asks for it', () => {
    const on = { AGENT_HUB_PREVIEW_FIXTURE: '1', AGENT_HUB_PREVIEW_BULK: '1' };
    expect(previewBulkEnabled(on)).toBe(true);
    expect(previewBulkEnabled({ AGENT_HUB_PREVIEW_FIXTURE: '1' })).toBe(false);
    expect(previewBulkEnabled({ AGENT_HUB_PREVIEW_BULK: '1' })).toBe(false);
  });
});

describe('a released schema the generator does not fit', () => {
  const fill = (change: string) => {
    const dir = tempDir();
    let result: ReturnType<typeof fillBulkDatabase> | undefined;
    createReleasedDatabase(dir, (db) => {
      db.exec(change);
      result = fillBulkDatabase(db, { now: NOW });
    });
    return result!;
  };

  // Each change is one that SQLite carries through to the triggers, views and
  // indexes that use the table, so it works whatever the release came with.
  it('leaves out a column it does not need, and says so', () => {
    const { skipped, counts } = fill(
      `CREATE INDEX probe_index ON wiki_pages (updated_by);
       CREATE VIEW probe_view AS SELECT updated_by FROM wiki_pages;
       CREATE TRIGGER probe_trigger AFTER UPDATE ON wiki_pages
         WHEN NEW.updated_by IS NOT OLD.updated_by BEGIN SELECT 1; END;
       ALTER TABLE wiki_pages RENAME COLUMN updated_by TO edited_by`,
    );
    expect(skipped).toContain('wiki_pages.updated_by');
    expect(counts.wiki_pages).toBe(BULK_PROJECTS.reduce((n, p) => n + p.wiki, 0));
  }, 60_000);

  it.each([
    ['a missing table', 'ALTER TABLE qa_results RENAME TO results', 'there is no table qa_results'],
    [
      'a missing column it needs',
      'ALTER TABLE messages RENAME COLUMN content TO body',
      'messages has no column content',
    ],
    [
      'a new column that has to be filled',
      'ALTER TABLE kanban_card_blockers ADD COLUMN reason TEXT NOT NULL',
      'kanban_card_blockers.reason has to be filled',
    ],
    [
      'a value that is no longer allowed',
      `ALTER TABLE messages ADD COLUMN writer TEXT CHECK (role IN ('person', 'agent'))`,
      'messages: CHECK constraint failed',
    ],
  ])(
    'stops with the name of %s',
    (_what, change, message) => {
      expect(() => fill(change)).toThrow(message);
    },
    60_000,
  );

  it('leaves nothing behind when it stops, so that the next start tries again', () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'bulk-checkouts'), 'in the way');
    expect(() => createBulkHub({ dataDir: dir, now: NOW })).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  }, 60_000);
});
