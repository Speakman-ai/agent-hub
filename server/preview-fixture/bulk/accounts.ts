/**
 * The people of the generated Hub. Accounts are kept in `orgs.db`, which the
 * server makes, so they are added once it runs.
 */
import { currentDbHandle } from '../../db.js';
import { createMembership } from '../../memberships-store.js';
import { getActiveOrgId } from '../../orgs.js';
import { hashPassword } from '../../password.js';
import { addProjectMember } from '../../project-members-store.js';
import { createUser, getUserById, setUserClaudeAuth } from '../../users-store.js';
import type { HubRequest } from '../seed.js';
import { BULK_COLLEAGUES, BULK_PROJECTS, BULK_USERS } from './projects.js';

/** What names the Owner in the generated rows. */
const OWNER_COLUMNS = [
  ['sessions', 'owner_user_id'],
  ['finalize_runs', 'triggered_by_user_id'],
  ['qa_plans', 'created_by'],
  ['qa_runs', 'started_by'],
] as const;

/** Matches no password. */
const NO_LOGIN = 'nobody-signs-in-with-this';

/** Does nothing for what was added before. `ownerRequest` is signed in as the Owner. */
export async function seedBulkAccounts(opts: {
  ownerRequest: HubRequest;
  /** The project of the small sample, which stays the first in the list. */
  firstProjectId: string;
}): Promise<void> {
  const { ownerRequest } = opts;
  const { db } = currentDbHandle();
  const me = await ownerRequest('GET', '/api/auth/me');
  const ownerId = (me.body as { user?: { id?: unknown } | null } | null)?.user?.id;
  if (me.status !== 200 || typeof ownerId !== 'string') {
    throw new Error('the generated data needs a Hub with a login');
  }

  const orgId = getActiveOrgId();
  const { admin, user } = BULK_USERS;
  for (const person of [admin, user, ...BULK_COLLEAGUES]) {
    if (getUserById(person.id)) continue;
    const passwordHash = 'password' in person ? await hashPassword(person.password) : NO_LOGIN;
    createUser({ id: person.id, username: person.username, passwordHash });
    createMembership(person.id, orgId, person.role);
    // The Hub starts no agent for someone without a Claude login (see seed.ts).
    if ('password' in person) {
      setUserClaudeAuth(person.id, { claudeCodeOAuthToken: 'preview-stand-in' });
    }
  }
  // Only its members can open the sample project, and so far that is the Owner.
  for (const person of [admin, user]) addProjectMember(opts.firstProjectId, person.id, ownerId);
  for (const project of BULK_PROJECTS) {
    for (const userId of project.members ?? []) addProjectMember(project.id, userId, ownerId);
  }

  db.transaction(() => {
    for (const [table, column] of OWNER_COLUMNS) {
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(
        ownerId,
        BULK_USERS.owner.id,
      );
    }
  })();

  const listed = await ownerRequest('GET', '/api/projects');
  const ids = (listed.body as Array<{ id: string }>).map((p) => p.id);
  if (ids[0] === opts.firstProjectId) return;
  const ordered = [opts.firstProjectId, ...ids.filter((id) => id !== opts.firstProjectId)];
  const saved = await ownerRequest('PUT', '/api/projects/order', { json: { projectIds: ordered } });
  if (saved.status !== 200) throw new Error(`ordering the projects: ${saved.status}`);
}
