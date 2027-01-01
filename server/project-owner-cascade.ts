/**
 * Cascade — when a user is deleted, sweep their private projects.
 *
 * A private project is by definition unreachable to everyone except its
 * owner; if the owner ceases to exist, the project becomes orphaned with
 * no way for any non-Owner user to interact with it. Per the design
 * decision (call (a)), we auto-delete private projects when their owner is
 * removed.
 *
 * Shared projects owned by the deleted user survive — they're visible to
 * the whole org, so losing the owner is a metadata gap, not a lockout.
 * Their `ownerUserId` stays pointing at the deleted id; a follow-up could
 * reassign to the actor that performed the deletion, but that's out of
 * scope for the visibility feature.
 *
 * This helper is intentionally side-effect-only — no JSON return. Each
 * project delete is attempted independently; one failure does not block
 * the sweep. The caller logs.
 */

import type { Project } from './types.js';
import type { Stmts } from './types.js';
import { deleteAllPreviewSecretsForProject } from './preview/preview-secrets-store.js';
import { deleteProjectHealthChecks } from './deploy/deploy-health-store.js';
import { deleteAllEnvironmentSecretsForProject } from './deploy/deployment-env-secrets-store.js';
import { removeProductionEnvironment } from './preview/production-environment.js';
import { unwireProduction } from './preview/production-wiring.js';
import { removeProductionEmail } from './preview/production-email.js';
import { deleteProjectReleases } from './preview/production-release-store.js';
import { removeProductionDatabase } from './preview/production-database.js';
import { deleteProjectSkillsDir } from './project-skill-paths.js';
import { deleteProjectBrandingDir } from './project-branding.js';
import { removeAllProjectMembers } from './project-members-store.js';
import { purgeProjectWikiFiles } from './wiki-files.js';
import { queueDesktopWorktreeCleanupsForAgent } from './desktop-runner/worktree-cleanup.js';
import { getDb } from './db.js';
import { deleteQaPlansOfProject } from './qa-status.js';
import { deleteProjectTransferImports } from './project-transfer.js';
import { deleteProjectSpend } from './spend-ledger.js';
import { forgetProjectCosts } from './project-costs.js';
import { forgetProjectGoals } from './project-goals-store.js';
import { deleteLaunchRun } from './launch-run-store.js';
import { deleteOutreachRows } from './outreach-drafts-store.js';
import { deleteProductOwnerRows } from './product-owner-store.js';
import { deleteBillingChecks } from './billing/billing-check-store.js';
import { deleteBillingEventRows } from './billing/billing-events-store.js';
import { deleteSiteCheck } from './outreach-site-store.js';
import { deleteProjectReports } from './operations-report-store.js';
import { forgetEvidence } from './security-evidence-store.js';
import { deleteAutomaticWorkStops } from './project-stop-history.js';
import { deleteProjectSpendLimitNotices } from './spend-limit-notices.js';
import { deleteProjectGroupLabelsForProject } from './project-groups-store.js';

export interface CascadeDeps {
  stmts: Stmts;
  getProjects: () => Project[];
  saveProjects: () => void;
}

export interface CascadeResult {
  deletedProjectIds: string[];
  /** Shared projects that were owned by the deleted user; left alone but reported for audit. */
  orphanedSharedProjectIds: string[];
}

/**
 * Delete all project-scoped rows from the database for a single project.
 * Used by both the DELETE /api/projects/:projectId route handler and the
 * user-deletion cascade below — keep in sync with the database schema.
 *
 * If you add a new project-scoped table, add its statement here; both
 * delete paths will pick it up automatically.
 */
export function deleteProjectScopedRows(stmts: Stmts, project: Project): void {
  // Secrets must be gone before the project is: project ids can be reused, and
  // a new project with the same id (and environment names) would otherwise
  // inherit the old project's credentials, including production deploy keys.
  // A failure propagates so the delete is refused and can be retried.
  deleteAllPreviewSecretsForProject(project.id);
  deleteAllEnvironmentSecretsForProject(project.id);
  // Critical: project_members lives in orgs.db with no FK to projects.json.
  // Project ids can be reused, so deletion must stop if ACL cleanup fails;
  // otherwise a future project with the same id could inherit stale members.
  removeAllProjectMembers(project.id);
  deleteProjectSkillsDir(project);
  deleteProjectBrandingDir(project.id);
  stmts.deleteSupportTicketsByProject.run(project.id);
  stmts.deleteNotesByProject.run(project.id);
  stmts.deleteWikiPagesByProject.run(project.id);
  try {
    purgeProjectWikiFiles(project.id);
  } catch (err) {
    console.warn(`[deleteProjectScopedRows] Failed to purge wiki files for "${project.id}":`, err);
  }
  // qa_plans has no FK to the project; a reused id must not inherit plans.
  stmts.deleteFinalizeQaPlansByProject.run(project.id);
  deleteQaPlansOfProject(project.id);
  // Nor what Finalize QA recorded about its runs.
  getDb().prepare('DELETE FROM finalize_qa_rounds WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM finalize_qa_misses WHERE project_id = ?').run(project.id);
  getDb()
    .prepare('UPDATE finalize_runs SET qa_outcome = NULL WHERE project_id = ?')
    .run(project.id);
  // One that is still running loses its row, which ends its environment.
  getDb().prepare('DELETE FROM qa_readiness_checks WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM qa_account_logins WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM qa_setup WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM qa_setup_offers WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM setup_records WHERE project_id = ?').run(project.id);
  stmts.deleteQaEnvironmentsByProject.run(project.id);
  stmts.deleteBoardsByProject.run(project.id);
  getDb().prepare('DELETE FROM signal_cards WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM escaped_defects WHERE project_id = ?').run(project.id);
  getDb()
    .prepare(`DELETE FROM correction_checks WHERE project_id = ? AND source_type = 'proposal'`)
    .run(project.id);
  getDb().prepare('DELETE FROM chat_rules WHERE project_id = ?').run(project.id);
  getDb().prepare('DELETE FROM check_proposal_runs WHERE project_id = ?').run(project.id);
  // Nothing looks after a deleted project's PR environments, so give up the
  // claim on them; the environment sweep then removes what is still running.
  getDb()
    .prepare(
      `UPDATE pr_environments SET status = 'stopped', stop_reason = 'manual', updated_at = ?
        WHERE project_id = ? AND status != 'stopped'`,
    )
    .run(Date.now(), project.id);
  // No other project can have one.
  if (project.autonomy) removeProductionEnvironment(project.id);
  // No other project can have one. A last backup is made first and kept for a while.
  if (project.autonomy) removeProductionDatabase(project.id);
  if (project.autonomy) removeProductionEmail(project.id);
  if (project.autonomy) unwireProduction(project.id);
  // A reused project id must not treat a bundle as already imported.
  deleteProjectTransferImports(getDb(), project.id);
  deleteProjectSpend(getDb(), project.id);
  deleteProjectSpendLimitNotices(project.id);
  if (project.autonomy) forgetProjectCosts(project.id);
  if (project.autonomy) forgetProjectGoals(getDb(), project.id);
  deleteLaunchRun(project.id);
  deleteProductOwnerRows(project.id);
  deleteSiteCheck(getDb(), project.id);
  deleteBillingChecks(getDb(), project.id);
  deleteBillingEventRows(project.id);
  deleteOutreachRows(project.id);
  deleteProjectReports(project.id);
  deleteAutomaticWorkStops(project.id);
  if (project.autonomy) forgetEvidence(project.id);
  deleteProjectReleases(project.id);
  deleteProjectHealthChecks(project.id);
  // Switcher labels are per user and keyed by project id; a reused id must start unlabelled.
  deleteProjectGroupLabelsForProject(project.id);
  for (const agent of project.agents ?? []) {
    queueDesktopWorktreeCleanupsForAgent(agent.id);
    stmts.deleteSessionsByAgent.run(agent.id);
  }
}

/**
 * Delete every private project whose `ownerUserId` matches the given
 * userId. Returns the ids that were deleted plus any shared projects
 * that survived (caller may log).
 */
export function cascadeDeleteUserPrivateProjects(deps: CascadeDeps, userId: string): CascadeResult {
  const projects = deps.getProjects();
  const deletedProjectIds: string[] = [];
  const orphanedSharedProjectIds: string[] = [];

  // Iterate backwards because we splice from the array as we go.
  for (let i = projects.length - 1; i >= 0; i--) {
    const p = projects[i];
    if (p.ownerUserId !== userId) continue;

    // Default visibility is `'shared'` — only sweep `private` projects.
    if (p.visibility !== 'private') {
      orphanedSharedProjectIds.push(p.id);
      continue;
    }

    try {
      deleteProjectScopedRows(deps.stmts, p);
      projects.splice(i, 1);
      deletedProjectIds.push(p.id);
    } catch (err) {
      console.error(
        `[project-owner-cascade] Failed to delete private project "${p.id}":`,
        (err as Error).message,
      );
    }
  }

  if (deletedProjectIds.length > 0) {
    try {
      deps.saveProjects();
    } catch (err) {
      console.error(
        '[project-owner-cascade] Failed to persist projects.json after cascade:',
        (err as Error).message,
      );
    }
  }

  return { deletedProjectIds, orphanedSharedProjectIds };
}
