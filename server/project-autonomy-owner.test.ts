import './test/setup.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getRequest } from './test/helpers.js';
import { autonomy } from './test/autonomy.js';
import * as authStore from './auth-store.js';
import { createMembership, deleteMembership } from './memberships-store.js';
import { getActiveOrgId } from './orgs.js';
import { automaticWorkOwner, automaticWorkRefusal } from './project-autonomy.js';
import { addProjectMember, removeProjectMember } from './project-members-store.js';
import { createUser } from './users-store.js';
import type { Project } from './types.js';

let userId: string;
beforeAll(async () => {
  await getRequest();
  userId = createUser({
    username: `work-owner-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(userId, getActiveOrgId(), 'User');
}, 60_000);
afterEach(() => vi.restoreAllMocks());

const project = (over: Partial<Project> = {}): Project =>
  ({ id: 'owned-p', name: 'P', autonomy: autonomy({ ownerUserId: userId }), ...over }) as Project;
const ask = (p: Project) => automaticWorkRefusal(p, 'background_agent');

describe('automaticWorkOwner', () => {
  it('names the autonomy owner only while the option is on', () => {
    expect(automaticWorkOwner(project())).toBe(userId);
    expect(automaticWorkOwner(project({ autonomy: undefined }))).toBeNull();
    expect(
      automaticWorkOwner(project({ autonomy: autonomy({ enabled: false, ownerUserId: userId }) })),
    ).toBeNull();
  });
});

describe('the gate, about the owner', () => {
  it('lets work run while the owner can open the project', () => {
    expect(ask(project())).toBeNull();
  });

  it('holds work whose owner no longer exists, but only with the option on', () => {
    const gone = autonomy({ ownerUserId: 'deleted-user' });
    expect(ask(project({ autonomy: gone }))).toBe('autonomy_owner_missing');
    expect(ask(project({ autonomy: { ...gone, enabled: false } }))).toBeNull();
    expect(ask(project({ autonomy: undefined }))).toBeNull();
  });

  it('holds work once the owner may no longer open the project', () => {
    expect(ask(project({ visibility: 'private', ownerUserId: 'someone-else' }))).toBe(
      'autonomy_owner_no_access',
    );

    const restricted = project({ id: 'restricted-p' });
    addProjectMember(restricted.id, userId, null);
    expect(ask(restricted)).toBeNull();
    removeProjectMember(restricted.id, userId);
    expect(ask(restricted)).toBe('autonomy_owner_no_access');

    deleteMembership(userId, getActiveOrgId());
    expect(ask(project())).toBe('autonomy_owner_no_access');
    createMembership(userId, getActiveOrgId(), 'User');
  });

  it('accepts no owner only while the install has no sign-in', () => {
    const nobody = project({ autonomy: autonomy({ ownerUserId: null }) });
    expect(ask(nobody)).toBeNull();
    vi.spyOn(authStore, 'getAuthRecord').mockReturnValue({ username: 'a' } as never);
    expect(ask(nobody)).toBe('autonomy_owner_missing');
  });
});
