/** Who may own the sessions the Hub starts from production signals. */
import { getAuthRecord } from '../auth-store.js';
import { isLocalBundledServer } from '../local-mode.js';
import { listMembersForOrg } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { autonomyOwnerProblem } from '../project-autonomy-owner.js';
import type { Project } from '../types.js';
import { getUserById } from '../users-store.js';
import { SIGNAL_LOCAL_OWNER_ID } from '../../shared/utils/signals.js';

const hubHasNoAccounts = (): boolean => isLocalBundledServer() || !getAuthRecord();

/** Whether this user exists and can open the project now. */
export function canOwnSignalSessions(project: Project, userId: string | null): boolean {
  if (!userId) return false;
  if (userId === SIGNAL_LOCAL_OWNER_ID) return hubHasNoAccounts();
  return getUserById(userId) !== null && autonomyOwnerProblem(project, userId) === null;
}

/** The owner to store on a session: none on a Hub without accounts. */
export const sessionOwnerOf = (userId: string): string | null =>
  userId === SIGNAL_LOCAL_OWNER_ID ? null : userId;

export function signalOwnerCandidates(project: Project): Array<{ userId: string; name: string }> {
  const members = listMembersForOrg(getActiveOrgId())
    .filter((m) => canOwnSignalSessions(project, m.userId))
    .map((m) => ({ userId: m.userId, name: m.username }));
  return members.length === 0 && hubHasNoAccounts()
    ? [{ userId: SIGNAL_LOCAL_OWNER_ID, name: 'You (this Hub has no accounts)' }]
    : members;
}
