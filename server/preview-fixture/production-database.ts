/**
 * Production databases in several states, on projects that exist for other cases. The
 * rows are written directly: a preview is a second Hub, which has no database service
 * and runs no supervisor, so they stay as they are. Restore, switch, delete and change
 * password answer that the service belongs to the live Hub.
 */
import { randomUUID } from 'node:crypto';
import { getActiveOrgId } from '../orgs.js';
import { databaseTime } from '../../shared/utils/productionDatabase.js';
import { newCopyName, newDatabaseName, newPassword } from '../preview/production-database-sql.js';
import {
  finishDrill,
  getProjectDatabase,
  insertCopy,
  insertDatabase,
  insertDrill,
  insertRestore,
  patchDatabase,
  saveDrillResult,
  saveService,
  setRestoreState,
} from '../preview/production-database-store.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;

/** `ready` has a second database from a restore, `full` failed its drill and a restore. */
export type SeedDatabase = 'ready' | 'full' | 'waiting' | 'failed';

export const DATABASE_SEEDS: Record<string, SeedDatabase> = {
  'self-running-paused': 'ready',
  'self-running-launch-live': 'ready',
  'self-running-settings': 'full',
  'self-running-active': 'waiting',
  'self-running-supervised': 'failed',
};

export function seedProductionDatabase(
  projectId: string,
  kind = DATABASE_SEEDS[projectId],
  now = Date.now(),
): void {
  const orgId = getActiveOrgId();
  if (!kind || getProjectDatabase(orgId, projectId)) return;
  const id = randomUUID();
  const name = newDatabaseName();
  const createdAt = now - 20 * DAY;
  insertDatabase({
    ...{ id, orgId, projectId, name, password: newPassword(), now: createdAt },
    limitBytes: 5 * GIB,
  });
  if (kind === 'waiting') return;
  if (kind === 'failed') {
    patchDatabase(id, { failures: 3, detail: 'connect ETIMEDOUT 10.0.154.12:5432' });
    return;
  }
  const latest = Math.floor((now - 5 * MINUTE) / 1000) * 1000;
  saveService({ host: 'database.invalid', port: 5432, latestRestorableAt: latest, checkedAt: now });
  const full = kind === 'full';
  patchDatabase(id, {
    ...{ state: 'ready', readyAt: createdAt + MINUTE, measuredAt: now - 20 * MINUTE },
    ...{ sizeBytes: full ? Math.round(4.3 * GIB) : 212 * 1024 ** 2, tableCount: 12 },
    storedBytes: full ? Math.round(4.3 * GIB) : 398 * 1024 ** 2,
  });
  const restoreTime = now - 3 * DAY;
  const restoreId = randomUUID();
  const targetName = newCopyName(name);
  insertRestore({
    ...{ id: restoreId, databaseId: id, temporaryId: `fixture-${restoreId}`, sourceName: name },
    ...{ targetName, restoreTime, userId: null, createdAt: now - 2 * DAY },
  });
  const endedAt = now - 2 * DAY + 41 * MINUTE;
  if (full) {
    setRestoreState(restoreId, 'failed', 'pg_restore ended with exit code 1: disk full', endedAt);
  } else {
    insertCopy({
      id: restoreId,
      databaseId: id,
      name: targetName,
      restoredTo: restoreTime,
      ready: true,
      now: endedAt,
    });
    setRestoreState(restoreId, 'ready', null, endedAt);
  }
  const drillId = randomUUID();
  const checkedAt = now - 4 * DAY;
  insertDrill({
    ...{ id: drillId, temporaryId: `fixture-${drillId}`, startedAt: checkedAt - 50 * MINUTE },
    restoreTime: checkedAt - 55 * MINUTE,
  });
  finishDrill(drillId, !full, checkedAt);
  saveDrillResult({
    ...{ drillId, databaseId: id, ok: !full, checkedAt },
    detail: full
      ? 'The backup could not be restored and read: the restored database is empty, and the app had 12 tables.'
      : `Read 48210 rows in 12 tables from the backup of ${databaseTime(new Date(checkedAt - 55 * MINUTE).toISOString())}, and restored the same to a new database.`,
  });
}
