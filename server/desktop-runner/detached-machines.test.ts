import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteDetachedMachinesStore } from './detached-machines.js';

describe('SqliteDetachedMachinesStore', () => {
  it('keeps detachments per person and project across store instances', () => {
    const db = new Database(':memory:');
    const store = new SqliteDetachedMachinesStore(db);
    store.add('alice', 'p', 'mac');
    store.add('alice', 'p', 'mac');
    store.add('alice', 'q', 'pc');
    store.add('bob', 'p', 'pc');
    const reopened = new SqliteDetachedMachinesStore(db);
    expect(reopened.list('alice', 'p')).toEqual(['mac']);
    expect(reopened.list('bob', 'p')).toEqual(['pc']);
    reopened.remove('alice', 'p', 'mac');
    expect(store.list('alice', 'p')).toEqual([]);
    expect(store.list('alice', 'q')).toEqual(['pc']);
    db.close();
  });
});
