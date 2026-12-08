import { describe, it, expect } from 'vitest';
import { resolveForwardRecipient, type ForwardRecipientDeps } from './session-forward-recipient.js';
import type { Project } from './types.js';

function deps(over: Partial<ForwardRecipientDeps> = {}): ForwardRecipientDeps {
  return {
    getMembershipRole: (uid) => (uid === 'bob' || uid === 'carol' ? 'User' : null),
    getUsername: (uid) => uid,
    assignedProjectIds: (uid) => new Set(uid === 'carol' ? ['priv'] : []),
    restrictedProjectIds: () => new Set(['restricted']),
    ...over,
  };
}

const shared = { id: 'shared', name: 'Shared' } as Project;
const priv = {
  id: 'priv',
  name: 'Private',
  visibility: 'private',
  ownerUserId: 'alice',
} as Project;
const restricted = { id: 'restricted', name: 'Restricted' } as Project;

describe('resolveForwardRecipient', () => {
  it('keeps the source owner when no recipient or the owner themselves is named', () => {
    for (const targetUserId of [undefined, '', '  ', 'alice']) {
      expect(
        resolveForwardRecipient(
          { targetUserId, sourceOwnerId: 'alice', orgId: 'org', targetProject: shared },
          deps(),
        ),
      ).toEqual({ kind: 'self', ownerUserId: 'alice' });
    }
  });

  it('hands the session to an org member who can view the project', () => {
    expect(
      resolveForwardRecipient(
        { targetUserId: 'bob', sourceOwnerId: 'alice', orgId: 'org', targetProject: shared },
        deps(),
      ),
    ).toEqual({ kind: 'user', ownerUserId: 'bob', username: 'bob' });
  });

  it('404s a user outside the org, or when there is no org', () => {
    const outsider = resolveForwardRecipient(
      { targetUserId: 'mallory', sourceOwnerId: 'alice', orgId: 'org', targetProject: shared },
      deps(),
    );
    expect(outsider).toMatchObject({ kind: 'error', status: 404, code: 'recipient_not_found' });
    const noOrg = resolveForwardRecipient(
      { targetUserId: 'bob', sourceOwnerId: 'alice', orgId: null, targetProject: shared },
      deps(),
    );
    expect(noOrg).toMatchObject({ kind: 'error', status: 404 });
  });

  it("judges the project with the recipient's own visibility, not the sender's", () => {
    const bobPrivate = resolveForwardRecipient(
      { targetUserId: 'bob', sourceOwnerId: 'alice', orgId: 'org', targetProject: priv },
      deps(),
    );
    expect(bobPrivate).toMatchObject({ status: 400, code: 'recipient_cannot_view_project' });
    const bobRestricted = resolveForwardRecipient(
      { targetUserId: 'bob', sourceOwnerId: 'alice', orgId: 'org', targetProject: restricted },
      deps(),
    );
    expect(bobRestricted).toMatchObject({ status: 400 });
    // An assigned member sees a private project.
    expect(
      resolveForwardRecipient(
        { targetUserId: 'carol', sourceOwnerId: 'alice', orgId: 'org', targetProject: priv },
        deps(),
      ).kind,
    ).toBe('user');
  });

  it('fails closed when the assignment ACL cannot be read', () => {
    const r = resolveForwardRecipient(
      { targetUserId: 'bob', sourceOwnerId: 'alice', orgId: 'org', targetProject: shared },
      deps({
        restrictedProjectIds: () => {
          throw new Error('orgs.db down');
        },
      }),
    );
    expect(r).toMatchObject({ kind: 'error', status: 400 });
  });
});
