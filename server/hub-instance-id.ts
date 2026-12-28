/**
 * A stable identity for this Hub on its docker host, stamped on what it creates
 * there so that Hubs sharing a host only clean up after themselves.
 *
 * It combines a random id kept in orgs.db with that file's inode and the host
 * path of the workspaces directory. The last two make a Hub started from a copy
 * of another Hub's data a different Hub: it would otherwise find the
 * original's running environments missing from its own records. When they do
 * change for one Hub (restored data, a moved directory), older leftovers stop
 * matching and stay, which is the safe way round.
 */
import { createHash, randomUUID } from 'crypto';
import { statSync } from 'fs';
import type Database from 'better-sqlite3';
import { resolveHostMountPath } from './finalize/runner-exec-args.js';
import { getOrgsDb } from './orgs.js';
import { WORKSPACES_ROOT } from './workspaces-root.js';

const cached = new WeakMap<Database.Database, string>();

export function hubInstanceId(): string {
  const db = getOrgsDb();
  const known = cached.get(db);
  if (known) return known;
  db.prepare(`INSERT OR IGNORE INTO hub_instance (key, id) VALUES ('hub', ?)`).run(randomUUID());
  const { id } = db.prepare(`SELECT id FROM hub_instance WHERE key = 'hub'`).get() as {
    id: string;
  };
  const inode = statSync(db.name, { bigint: true }).ino;
  const instance = createHash('sha256')
    .update([id, inode, resolveHostMountPath(WORKSPACES_ROOT)].join('\0'))
    .digest('hex')
    .slice(0, 32);
  cached.set(db, instance);
  return instance;
}
