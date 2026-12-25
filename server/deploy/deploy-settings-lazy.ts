/**
 * Lazy access to saved Deployments settings for modules that must not open the
 * database at import time. `deploy-settings-store.ts` imports `db.ts`, whose
 * module load runs `initDb()`; PR-list and PR environment helpers
 * are imported by routes and tests that never touch the DB, so they load the
 * store on first use instead.
 */
import type { DbHandle } from '../db.js';
import type { DeployConfig } from './deploy-config.js';

export async function loadStoredDeployConfig(
  projectId: string,
  /** Read from this org's database; the active one when omitted. */
  org?: DbHandle,
): Promise<DeployConfig | null> {
  const { storedDeployConfig } = await import('./deploy-settings-store.js');
  if (!org) return storedDeployConfig(projectId);
  const { withDbHandle } = await import('../db.js');
  return withDbHandle(org, () => storedDeployConfig(projectId));
}
