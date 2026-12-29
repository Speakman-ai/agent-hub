/** The people of the generated Hub, added once the server runs. */
import '../../test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getDb } from '../../db.js';
import { getMembershipRole } from '../../memberships-store.js';
import { getActiveOrgId, initOrgsDb, setOrgsDbPathForTests } from '../../orgs.js';
import { verifyPassword } from '../../password.js';
import { isProjectMember } from '../../project-members-store.js';
import { createUser, getUserById, getUserClaudeAuth, listUsers } from '../../users-store.js';
import type { HubRequest } from '../seed.js';
import { seedBulkAccounts } from './accounts.js';
import { BULK_COLLEAGUES, BULK_USERS } from './projects.js';

const OWNER = 'the-real-owner';
const { admin, user } = BULK_USERS;

beforeEach(() => {
  setOrgsDbPathForTests(path.join(mkdtempSync(path.join(tmpdir(), 'ah-bulk-orgs-')), 'orgs.db'));
  initOrgsDb();
  createUser({ id: OWNER, username: 'admin@example.com', passwordHash: 'x' });
  getDb()
    .prepare(`INSERT INTO sessions (id, agent_id, name, owner_user_id) VALUES (?, 'a', 'S', ?)`)
    .run('bulk-owned', BULK_USERS.owner.id);
});

afterEach(() => {
  getDb().prepare(`DELETE FROM sessions WHERE id = 'bulk-owned'`).run();
  setOrgsDbPathForTests(null);
});

it('adds the logins, hands the rows to the real Owner and keeps the sample first', async () => {
  let order = ['harbor-ledger', 'sample'];
  const saved: string[][] = [];
  const ownerRequest: HubRequest = async (method, url, body) => {
    if (url === '/api/auth/me') return { status: 200, body: { user: { id: OWNER } } };
    if (method === 'PUT') {
      order = (body as { json: { projectIds: string[] } }).json.projectIds;
      saved.push(order);
    }
    return { status: 200, body: order.map((id) => ({ id })) };
  };
  const seed = () => seedBulkAccounts({ ownerRequest, firstProjectId: 'sample' });

  await seed();
  // A container that restarts does it again.
  await seed();

  const org = getActiveOrgId();
  expect(getMembershipRole(admin.id, org)).toBe('Admin');
  expect(getMembershipRole(user.id, org)).toBe('User');
  for (const { id, password } of [admin, user]) {
    expect(await verifyPassword(password, getUserById(id)!.password_hash)).toBe(true);
    expect(getUserClaudeAuth(id)?.claudeCodeOAuthToken).toBe('preview-stand-in');
    expect(isProjectMember('sample', id)).toBe(true);
  }
  expect(listUsers()).toHaveLength(3 + BULK_COLLEAGUES.length);
  expect(isProjectMember('payroll-restricted', admin.id)).toBe(true);
  expect(isProjectMember('payroll-restricted', user.id)).toBe(false);
  expect(
    getDb().prepare(`SELECT owner_user_id FROM sessions WHERE id = 'bulk-owned'`).pluck().get(),
  ).toBe(OWNER);
  // Once: the second time it is in place already.
  expect(saved).toEqual([['sample', 'harbor-ledger']]);
});
