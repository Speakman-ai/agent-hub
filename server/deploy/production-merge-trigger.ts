/**
 * The deploy trigger of a self-running project: a merge to its default branch deploys
 * the environment `production`. It is a trigger like those a person adds, shown and
 * changed on the Deployments page. The Hub makes it once, when the project is created,
 * or at the first merge of one that was created before there was such a trigger. One
 * that a person turned off, changed or deleted stays that way.
 *
 * While the project is being launched there is none yet: every merge then is a part of an
 * app that is not finished. `launch-run.ts` makes it once its own first deploy is verified.
 *
 * It follows the default branch as long as nobody changed its branch pattern.
 */
import { getDb } from '../db.js';
import { defaultBranchCommit } from '../finalize/qa-setup.js';
import { launchHoldsMergeDeploys } from '../launch-run-store.js';
import { stayInOrg } from '../org-work.js';
import { PRODUCTION_ENVIRONMENT } from '../preview/production-environment.js';
import type { DeploymentEnvironmentTriggerRow, Project } from '../types.js';
import {
  branchMatchesPattern,
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggersForEnvironment,
  updateTrigger,
} from './deployment-trigger-store.js';

interface MarkerRow {
  trigger_id: string;
  branch: string;
}

const markerOf = (projectId: string): MarkerRow | undefined =>
  getDb()
    .prepare('SELECT trigger_id, branch FROM production_merge_triggers WHERE project_id = ?')
    .get(projectId) as MarkerRow | undefined;

/** The trigger that deploys a merge to this branch, on or off. */
export function mergeTriggerFor(
  projectId: string,
  branch: string,
): DeploymentEnvironmentTriggerRow | null {
  const matching = listTriggersForEnvironment(projectId, PRODUCTION_ENVIRONMENT).filter(
    (t) => t.event === 'merge' && branchMatchesPattern(t.branch_pattern, branch),
  );
  return matching.find((t) => t.enabled === 1) ?? matching[0] ?? null;
}

/** Make the trigger for this branch, or move the one that was made to it. */
export function ensureMergeTriggerFor(project: Project, branch: string, now = Date.now()): void {
  if (!project.autonomy) return;
  getDb().transaction(() => {
    const marker = markerOf(project.id);
    if (marker?.branch === branch) return;
    const own = marker && getTrigger(project.id, marker.trigger_id);
    // A person changed or deleted it.
    if (marker && own?.branch_pattern !== marker.branch) return;
    const there = mergeTriggerFor(project.id, branch);
    if (there && own) deleteTrigger(project.id, own.id);
    const trigger =
      there ??
      (own
        ? updateTrigger(project.id, own.id, { branchPattern: branch })!
        : createTrigger({
            projectId: project.id,
            environmentName: PRODUCTION_ENVIRONMENT,
            event: 'merge',
            branchPattern: branch,
            meta: { createdBy: 'agent_hub' },
          }));
    getDb()
      .prepare(
        `INSERT INTO production_merge_triggers (project_id, trigger_id, branch, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           trigger_id = excluded.trigger_id, branch = excluded.branch`,
      )
      .run(project.id, trigger.id, branch, now);
  })();
}

/** Never throws. Without a readable repository it is left for the first merge. */
export async function ensureMergeTrigger(project: Project): Promise<void> {
  if (!project.autonomy) return;
  try {
    if (launchHoldsMergeDeploys(project.id)) return;
    await stayInOrg(async () => {
      const branch = (await defaultBranchCommit(project))?.branch;
      if (branch) ensureMergeTriggerFor(project, branch);
    });
  } catch (err) {
    console.error(`[deploy-trigger] no merge trigger for ${project.id} yet:`, err);
  }
}

/** Whether a merge to these branches has to look at the default branch first. */
export function mergeTriggerMayBeMissing(project: Project, branches: readonly string[]): boolean {
  if (!project.autonomy || launchHoldsMergeDeploys(project.id)) return false;
  const marker = markerOf(project.id);
  return !marker || !branches.includes(marker.branch);
}

/** A reused project id must not inherit the triggers of the one before. */
export function deleteMergeTrigger(projectId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `DELETE FROM deployment_env_trigger WHERE id =
         (SELECT trigger_id FROM production_merge_triggers WHERE project_id = ?)`,
    ).run(projectId);
    db.prepare('DELETE FROM production_merge_triggers WHERE project_id = ?').run(projectId);
  })();
}
