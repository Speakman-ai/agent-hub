/**
 * Makes the data folder of a Hub that has been in use, on the schema of the
 * newest release. The Hub of this checkout then opens it and upgrades it, as it
 * would a real one.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { claimDatabase } from '../../hub-data-owner.js';
import { createReleasedDatabase } from '../../test/released-database.js';
import type { Project } from '../../types.js';
import { BULK_TABLES, writeBulkRows } from './hub-rows.js';
import { writeOldContainerStart } from './old-container-start.js';
import { BULK_PROJECTS, BULK_SEED, bulkAgentId } from './projects.js';
import { createRowWriter, SchemaMismatchError } from './row-writer.js';

export interface BulkHub {
  counts: Readonly<Record<string, number>>;
  /** `table.column` of what the released schema does not have. */
  skipped: string[];
}

/** Fill a database that the caller just made, with the released schema and no rows. */
export function fillBulkDatabase(
  db: Database.Database,
  opts: { now: Date; seed?: number },
): BulkHub {
  // A second Hub, as every preview is, refuses a database of unknown origin.
  claimDatabase(db, true);
  return db.transaction(() => {
    const writer = createRowWriter(db, BULK_TABLES);
    writeBulkRows({ seed: opts.seed ?? BULK_SEED, now: opts.now, write: writer.write });
    try {
      // The Hub fills the search index in code, not with a trigger.
      db.exec(`INSERT INTO wiki_pages_fts (rowid, title, content, slug, project_id)
               SELECT rowid, title, content, slug, project_id FROM wiki_pages`);
    } catch (err) {
      throw new SchemaMismatchError(`wiki_pages_fts: ${(err as Error).message}`);
    }
    return { counts: { ...writer.counts }, skipped: writer.skipped() };
  })();
}

/** A repository with one commit, so that sessions of the project can open. */
export function createCheckout(folder: string, name: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'README.md'), `# ${name}\n`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git(
    ...['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'],
    ...['commit', '-q', '-m', 'First commit'],
  );
}

/** A repository nothing was committed to, so it has no default branch to read. */
export function createEmptyRepository(folder: string): void {
  mkdirSync(folder, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder, stdio: 'pipe' });
}

/**
 * Returns null when there is a database already: a container that restarts keeps
 * its data. After a failure nothing is left, so that the next start tries again.
 */
export function createBulkHub(opts: {
  dataDir: string;
  now?: Date;
  seed?: number;
}): BulkHub | null {
  const { dataDir } = opts;
  const now = opts.now ?? new Date();
  const file = path.join(dataDir, 'agent-hub.db');
  if (existsSync(file)) return null;
  const checkouts = path.join(dataDir, 'bulk-checkouts');
  const registry = path.join(dataDir, 'projects.json');
  try {
    let result: BulkHub | undefined;
    createReleasedDatabase(dataDir, (db) => {
      result = fillBulkDatabase(db, { now, seed: opts.seed });
      writeOldContainerStart(db, { dataDir, now });
    });
    const projects = BULK_PROJECTS.map((p): Omit<Project, 'ahw'> => {
      const cwd = path.join(checkouts, p.id);
      createCheckout(cwd, p.name);
      return {
        id: p.id,
        name: p.name,
        cwd,
        color: p.color,
        icon: p.icon,
        commands: { install: 'true' },
        agents: p.agents.map((a) => ({
          id: bulkAgentId(p.id, a.key),
          name: a.name,
          role: a.role,
          color: p.color,
          engine: 'claude-code',
          systemPrompt: `You are ${a.name} of ${p.name}.`,
        })),
      };
    });
    writeFileSync(registry, `${JSON.stringify(projects, null, 2)}\n`);
    return result!;
  } catch (err) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${file}${suffix}`, { force: true });
    }
    rmSync(registry, { force: true });
    rmSync(checkouts, { recursive: true, force: true });
    rmSync(path.join(dataDir, 'artifacts'), { recursive: true, force: true });
    throw err;
  }
}
