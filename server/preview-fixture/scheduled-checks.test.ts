import '../test/setup.js';
import { expect, it } from 'vitest';
import config from '../config.js';
import { getDb, initDb } from '../db.js';
import { seedFixtureScheduledCheck } from './scheduled-checks.js';

it('has one card for two failures, and adds nothing on a restart', async () => {
  initDb(config.dataDir);
  expect(await seedFixtureScheduledCheck('sample')).toBe(true);
  expect(await seedFixtureScheduledCheck('sample')).toBe(false);
  const cards = getDb().prepare('SELECT id, description FROM kanban_cards').all() as Array<{
    id: string;
    description: string;
  }>;
  expect(cards).toHaveLength(1);
  expect(cards[0]!.description).toContain('keeps the session until its date');
  const said = getDb().prepare('SELECT content FROM kanban_card_comments').pluck().all();
  expect(said).toEqual([expect.stringContaining('invite is still valid')]);
});
