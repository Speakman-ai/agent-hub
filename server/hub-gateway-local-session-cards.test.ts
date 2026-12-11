/**
 * Cards a Local session's agent creates on the Hub board are linked to the
 * session when Finalize moves it, so their ids are never dropped: a record
 * that cannot be saved is kept in memory and still listed.
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  forgetLocalSessionHubCards,
  localSessionHubCards,
  recordLocalSessionHubCard,
  setHubGatewayDb,
} from './hub-gateway.js';

afterEach(() => setHubGatewayDb(null));

describe('Local session Hub card records', () => {
  it('saves, lists and forgets the cards of a session', async () => {
    setHubGatewayDb(new Database(':memory:'));
    await recordLocalSessionHubCard('s1', 'c1');
    await recordLocalSessionHubCard('s1', 'c2');
    await recordLocalSessionHubCard('s1', 'c1');
    expect(await localSessionHubCards('s1')).toEqual(['c1', 'c2']);
    await forgetLocalSessionHubCards('s1');
    expect(await localSessionHubCards('s1')).toEqual([]);
  });

  it('keeps a card whose record cannot be saved and still lists it', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE local_session_hub_cards (
      session_id TEXT NOT NULL, card_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now')),
      PRIMARY KEY (session_id, card_id));
      CREATE TRIGGER refuse BEFORE INSERT ON local_session_hub_cards
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    setHubGatewayDb(db);
    await expect(recordLocalSessionHubCard('s2', 'c9')).resolves.toBeUndefined();
    expect(await localSessionHubCards('s2')).toEqual(['c9']);
    await forgetLocalSessionHubCards('s2');
    expect(await localSessionHubCards('s2')).toEqual([]);
  });

  it('throws instead of answering none when the list cannot be read', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE VIEW local_session_hub_cards AS SELECT 1 AS x');
    setHubGatewayDb(db);
    await expect(localSessionHubCards('s3')).rejects.toThrow();
  });
});
