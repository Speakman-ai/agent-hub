/**
 * Inserts rows into a database whose schema may be older than this code.
 *
 *   - A column the table does not have is left out and listed in `skipped`: it
 *     came with this branch, or was removed. That needs no edit here.
 *   - A table that is missing, a column the data is useless without, or a new
 *     column that has to be filled stops everything, with its name in the error.
 */
import type Database from 'better-sqlite3';

export type Row = Readonly<Record<string, string | number | null>>;

export class SchemaMismatchError extends Error {
  constructor(problem: string) {
    super(
      `The generated preview data does not fit the schema of the latest release: ${problem}. ` +
        'Change server/preview-fixture/bulk/ to match server/test/fixtures/released-schema.sql.',
    );
    this.name = 'SchemaMismatchError';
  }
}

interface Column {
  name: string;
  notnull: 0 | 1;
  dflt_value: string | null;
  pk: number;
}

export interface RowWriter {
  write(table: string, row: Row): void;
  /** Rows written, by table. */
  counts: Readonly<Record<string, number>>;
  /** `table.column` of what the schema did not have. */
  skipped(): string[];
}

/** `needed`: every table that is written, with the columns it cannot do without. */
export function createRowWriter(
  db: Database.Database,
  needed: Readonly<Record<string, readonly string[]>>,
): RowWriter {
  const tables = new Map<string, Map<string, Column>>();
  for (const [table, columns] of Object.entries(needed)) {
    const found = db.prepare(`PRAGMA table_info("${table}")`).all() as Column[];
    if (found.length === 0) throw new SchemaMismatchError(`there is no table ${table}`);
    const byName = new Map(found.map((c) => [c.name, c]));
    for (const column of columns) {
      if (!byName.has(column)) throw new SchemaMismatchError(`${table} has no column ${column}`);
    }
    tables.set(table, byName);
  }

  const skipped = new Set<string>();
  const statements = new Map<string, { names: string[]; insert: Database.Statement }>();
  const counts: Record<string, number> = {};

  const prepare = (table: string, row: Row) => {
    const columns = tables.get(table);
    if (!columns) throw new Error(`${table} is not in the list of needed tables`);
    const names = Object.keys(row).filter((name) => {
      if (columns.has(name)) return true;
      skipped.add(`${table}.${name}`);
      return false;
    });
    for (const c of columns.values()) {
      if (c.notnull && c.dflt_value === null && !c.pk && !names.includes(c.name)) {
        throw new SchemaMismatchError(`${table}.${c.name} has to be filled and is not`);
      }
    }
    const list = names.map((n) => `"${n}"`).join(', ');
    const values = names.map(() => '?').join(', ');
    return {
      names,
      insert: db.prepare(`INSERT INTO "${table}" (${list}) VALUES (${values})`),
    };
  };

  return {
    counts,
    skipped: () => [...skipped].sort(),
    write(table, row) {
      const key = `${table}:${Object.keys(row).join()}`;
      let statement = statements.get(key);
      if (!statement) statements.set(key, (statement = prepare(table, row)));
      try {
        statement.insert.run(...statement.names.map((name) => row[name]));
      } catch (err) {
        // A changed CHECK, a new foreign key, a type that is no longer accepted.
        throw new SchemaMismatchError(`${table}: ${(err as Error).message}`);
      }
      counts[table] = (counts[table] ?? 0) + 1;
    },
  };
}
