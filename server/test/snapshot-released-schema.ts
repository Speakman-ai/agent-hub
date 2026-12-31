/**
 * Write the schema of this checkout to `fixtures/released-schema.sql`. The release
 * workflow runs it for the release commit, so on every branch the file is the
 * schema of the newest release, which `released-database.ts` upgrades from. When
 * the tests that use the file fail with it, that release keeps the older schema.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), 'released-schema-'));
// db.ts opens the configured data folder when it is imported. In a session that
// is the running Hub's.
process.env.AGENT_HUB_DATA_DIR = dir;
process.env.AGENT_HUB_PROJECTS_DIR = path.join(dir, 'projects');
const { getDb } = await import('../db.js');

const objects = getDb()
  .prepare(
    `SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      ORDER BY type = 'table' DESC, rowid`,
  )
  .all() as Array<{ name: string; sql: string }>;
// A full-text table creates these itself.
const virtual = objects.filter((o) => /^CREATE VIRTUAL TABLE/i.test(o.sql)).map((o) => o.name);
const shadows = new Set(
  virtual.flatMap((v) => ['data', 'idx', 'content', 'docsize', 'config'].map((s) => `${v}_${s}`)),
);
const { version } = JSON.parse(readFileSync(path.join(HERE, '../../package.json'), 'utf8')) as {
  version: string;
};
writeFileSync(
  path.join(HERE, 'fixtures/released-schema.sql'),
  [
    `-- Schema of release ${version}. Written by the release workflow; do not edit.`,
    ...objects.filter((o) => !shadows.has(o.name)).map((o) => `${o.sql};`),
    '',
  ].join('\n'),
);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
