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
import {
  AUTONOMY_OWNER_MISSING,
  AUTONOMY_OWNER_NO_ACCESS,
  type AutonomyOwnerProblem,
} from '../shared/utils/projectAutonomy.js';

/** Why automatic work on this project could not run as `userId`, or null when it could. */
export function autonomyOwnerProblem(
  project: Project,
  userId: string | null,
): AutonomyOwnerProblem | null {
  // The desktop app has one person, who sees every project.
  if (isLocalBundledServer()) return null;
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

/**
 * Work that would run as `userId` has to wait, because that is the person
 * automatic work runs as and they are unavailable. A takeover moves it to the
 * new owner. This is no failure: telling the work about its answer
 * (`always-ask.ts`) returns false meanwhile, also when a person gave the answer.
 */
export function heldForNewOwner(
  project: Project | null | undefined,
  userId: string | null,
): boolean {
  return (
    !!project?.autonomy?.enabled &&
    userId === automaticWorkOwner(project) &&
    autonomyOwnerProblem(project, userId) !== null
  );
}

const TAKE_OVER = 'an Admin or Owner can take over in the Autonomy settings of the project';

const EXPLANATIONS: Record<string, string> = {
  [AUTONOMY_OWNER_MISSING]: `Automatic work has no account to run as on this Hub. To continue, ${TAKE_OVER}.`,
  [AUTONOMY_OWNER_NO_ACCESS]: `The person automatic work runs as can no longer open this project. To continue, give them access again, or ${TAKE_OVER}.`,
};

registerAutomaticWorkCheck(
  'autonomy_owner',
  (project) => autonomyOwnerProblem(project, automaticWorkOwner(project)),
  (_project, reason) => EXPLANATIONS[reason] ?? null,
);
