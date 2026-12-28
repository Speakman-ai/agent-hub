import path from 'path';
import { assertScratchDbFile } from '../db-safety.js';

const dir = process.argv[2];
if (!dir) throw new Error('usage: build-db-template.ts <empty temp dir>');
assertScratchDbFile(path.join(dir, 'agent-hub.db'));

// db.ts opens the configured data dir when it is imported, so point that at the
// checked dir first. Inside a Hub session the inherited one is the live Hub's.
process.env.AGENT_HUB_TEST_MODE = '1';
process.env.AGENT_HUB_DATA_DIR = dir;
process.env.AGENT_HUB_PROJECTS_DIR = path.join(dir, 'projects');
const { getDb, initDb } = await import('../db.js');

initDb(dir);
const db = getDb();
// Otherwise every copy would be taken for a database copied from another Hub.
db.exec('DELETE FROM hub_database_file');
// Fold the WAL into the main file: only that file is copied.
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();
process.exit(0);
