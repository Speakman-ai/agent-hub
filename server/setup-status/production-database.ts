/** The setup row of the app's production database. */
import { orgIdOfHandle } from '../org-databases.js';
import { readProductionDatabase } from '../preview/production-database.js';
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';
import { databaseBackupText, databaseDrillText } from '../../shared/utils/productionDatabase.js';

export function checkProductionDatabase(projectId: string, orgId?: string): SetupCheckResult {
  const db = { ...readProductionDatabase(projectId, orgId), canManage: false };
  if (db.state === 'none') return { state: 'missing', reason: `No database yet. ${db.detail}` };
  if (db.state === 'waiting') return { state: 'missing', reason: 'The database is being created.' };
  if (db.state === 'failed') {
    return { state: 'failing', reason: `The database could not be created: ${db.detail}` };
  }
  if (db.drill && !db.drill.ok) return { state: 'failing', reason: databaseDrillText(db) };
  return {
    state: 'ready',
    reason: `The app has a PostgreSQL database. Last backup: ${databaseBackupText(db)}`,
  };
}

registerSetupItem({
  id: 'database',
  label: 'Database',
  order: 50,
  check: ({ project, org }) => checkProductionDatabase(project.id, orgIdOfHandle(org)),
});
