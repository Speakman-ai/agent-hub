/**
 * What a self-running project has from its creation without anybody setting it up:
 * the trigger that deploys a merge to its default branch, and the log source its app's
 * output goes to. Uptime and usage need nothing; the supervisor notes them.
 *
 * Both are made again on first need, so a project that is older than this, or whose
 * repository was not readable yet, gets them too. On any other project nothing happens.
 */
import { deleteMergeTrigger, ensureMergeTrigger } from '../deploy/production-merge-trigger.js';
import { removeBuiltInLogSource } from '../logs/log-sources-store.js';
import { deleteProjectLogs } from '../logs/logs-db.js';
import type { Project } from '../types.js';
import { ensureProductionLogSource, productionLogSourceId } from './production-output.js';

/** Never throws. */
export async function wireProduction(project: Project): Promise<void> {
  if (!project.autonomy) return;
  try {
    ensureProductionLogSource(project);
  } catch (err) {
    console.error(`[production] no log source for ${project.id} yet:`, err);
  }
  await ensureMergeTrigger(project);
}

/** Part of deleting the project, whose id can be used again by any other. */
export function unwireProduction(projectId: string): void {
  deleteMergeTrigger(projectId);
  try {
    removeBuiltInLogSource(productionLogSourceId(projectId));
    deleteProjectLogs(projectId);
  } catch (err) {
    // The log store is down. That must not keep the project; its lines expire by themselves.
    console.warn(`[production] the logs of ${projectId} were not removed:`, err);
  }
}
