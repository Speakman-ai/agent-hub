import { mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { normalizeKanbanTitle } from '../kanban-title.js';

const SCHEMA = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/released-schema.sql',
);

/**
 * Put a database of the newest release, without rows, in `dataDir`. Opening it
 * with `initDb` upgrades it the way the next release does on a Hub in use.
 * `change` can damage it first.
 */
export function createReleasedDatabase(
  dataDir: string,
  change?: (db: Database.Database) => void,
): void {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'agent-hub.db'), { fileMustExist: false });
  try {
    // Hundreds of statements, each its own transaction.
    db.pragma('synchronous = OFF');
    db.function('kanban_title_norm', { deterministic: true }, (value: unknown) =>
      normalizeKanbanTitle(value),
    );
    db.exec(readFileSync(SCHEMA, 'utf8'));
    change?.(db);
  } finally {
    db.close();
  }
}
