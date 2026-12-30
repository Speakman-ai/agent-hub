/**
 * Holds a self-running project's automatic work when the person it runs as is
 * gone or can no longer open the project. Running it as someone else, or as
 * nobody, would use an identity nobody agreed to. Imported at boot.
 */
import { getAuthRecord } from './auth-store.js';
import { isLocalBundledServer } from './local-mode.js';
import { getMembershipRole } from './memberships-store.js';
import { getActiveOrgId } from './orgs.js';
import { automaticWorkOwner, registerAutomaticWorkCheck } from './project-autonomy.js';
import { assignedProjectIdsForUser, restrictedProjectIds } from './project-members-store.js';
import { canViewProject } from './project-visibility.js';
import { getUserById } from './users-store.js';
import type { Project } from './types.js';

export const AUTONOMY_OWNER_MISSING = 'autonomy_owner_missing';
export const AUTONOMY_OWNER_NO_ACCESS = 'autonomy_owner_no_access';

export function automaticWorkOwnerRefusal(project: Project): string | null {
  // The desktop app has one person, who sees every project.
  if (isLocalBundledServer()) return null;
  const userId = automaticWorkOwner(project);
  if (!userId) return getAuthRecord() ? AUTONOMY_OWNER_MISSING : null;
  if (!getUserById(userId)) return AUTONOMY_OWNER_MISSING;
  const role = getMembershipRole(userId, getActiveOrgId());
  if (!role) return AUTONOMY_OWNER_NO_ACCESS;
  const canView = canViewProject(project, {
    userId,
    role,
    assignedProjectIds: assignedProjectIdsForUser(userId),
    restrictedProjectIds: restrictedProjectIds(),
  });
  return canView ? null : AUTONOMY_OWNER_NO_ACCESS;
}

const EXPLANATIONS: Record<string, string> = {
  [AUTONOMY_OWNER_MISSING]: 'Automatic work has no account to run as on this Hub.',
  [AUTONOMY_OWNER_NO_ACCESS]:
    'The person automatic work runs as can no longer open this project. Give them access again to continue.',
};

registerAutomaticWorkCheck(
  'autonomy_owner',
  automaticWorkOwnerRefusal,
  (_project, reason) => EXPLANATIONS[reason] ?? null,
);
