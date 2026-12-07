import { describe, it, expect, vi } from 'vitest';
import {
  shouldDeliverBroadcast,
  shouldDeliverSessionScopedBroadcast,
  type BroadcastFilterDeps,
} from './broadcast-filter.js';
import type { WsVisibilityStamp } from './session-ownership.js';
import type { Project } from './types.js';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'p1',
    cwd: '/tmp/p1',
    ahw: '/tmp/p1-ahw',
    agents: [],
    ...overrides,
  };
}

function makeDeps(overrides: Partial<BroadcastFilterDeps> = {}): BroadcastFilterDeps {
  return {
    resolveProjectId: () => null,
    findProject: () => null,
    getSessionOwner: () => null,
    ...overrides,
  };
}

describe('shouldDeliverBroadcast', () => {
  describe('retained organization sessions', () => {
    const identity = {
      server_id: 'server-a',
      organization_id: 'org-1',
      workspace_id: 'org-workspace',
      agent_id: 'removed-agent',
    };
    const workspace = makeProject({
      id: 'org-workspace',
      workspaceKind: 'organization',
      organizationId: 'org-1',
      serverId: 'server-a',
    } as Partial<Project>);
    const recipients: Array<[string, WsVisibilityStamp | undefined]> = [
      ['an unstamped recipient', undefined],
      ['a localBypass recipient', { userId: null, role: 'Owner', localBypass: true }],
      ['an unrelated user', { userId: 'other', serverId: 'server-a', role: 'Owner' }],
      ['the owner', { userId: 'owner', serverId: 'server-a', role: 'User' }],
    ];
    const events = [
      { type: 'done', sessionId: 'org-session', content: 'private' },
      { sessionId: 'org-session' },
    ];

    it.each(recipients)('denies %s when the workspace is missing', (_label, stamp) => {
      const deps = makeDeps({
        // The removed agent leaves the resolver with the retained workspace id.
        resolveProjectId: () => 'org-workspace',
        findProject: () => null,
        getSessionOwner: () => 'owner',
        getOrganizationSessionIdentity: () => identity,
        canReadOrganizationWorkspaceEvent: () => true,
      });
      for (const event of events) expect(shouldDeliverBroadcast(event, stamp, deps)).toBe(false);
    });

    it('denies a workspace that no longer matches the recorded organization', () => {
      const deps = makeDeps({
        resolveProjectId: () => null,
        findProject: () => ({ ...workspace, organizationId: 'org-2' }),
        getSessionOwner: () => 'owner',
        getOrganizationSessionIdentity: () => identity,
        canReadOrganizationWorkspaceEvent: () => true,
      });
      const owner: WsVisibilityStamp = { userId: 'owner', serverId: 'server-a', role: 'User' };
      expect(shouldDeliverBroadcast(events[0], owner, deps)).toBe(false);
    });

    it('denies an event resolved to a different project than the recorded workspace', () => {
      const deps = makeDeps({
        resolveProjectId: () => 'shared-project',
        findProject: (id) => (id === 'org-workspace' ? workspace : makeProject({ id })),
        getSessionOwner: () => 'owner',
        getOrganizationSessionIdentity: () => identity,
        canReadOrganizationWorkspaceEvent: () => true,
      });
      const owner: WsVisibilityStamp = { userId: 'owner', serverId: 'server-a', role: 'User' };
      expect(shouldDeliverBroadcast(events[0], owner, deps)).toBe(false);
    });

    it('denies an event attributed to a different agent than the recorded identity', () => {
      const deps = makeDeps({
        resolveProjectId: () => null,
        findProject: () => workspace,
        getSessionOwner: () => 'owner',
        getOrganizationSessionIdentity: () => identity,
        canReadOrganizationWorkspaceEvent: () => true,
      });
      const owner: WsVisibilityStamp = { userId: 'owner', serverId: 'server-a', role: 'User' };
      expect(shouldDeliverBroadcast({ ...events[0], agentId: 'other-agent' }, owner, deps)).toBe(
        false,
      );
      expect(shouldDeliverBroadcast({ ...events[0], agentId: 'removed-agent' }, owner, deps)).toBe(
        true,
      );
    });

    it('delivers only to the owner with current organization access', () => {
      const canRead = vi.fn(() => true);
      const deps = makeDeps({
        resolveProjectId: () => null,
        findProject: () => workspace,
        getSessionOwner: () => 'owner',
        getOrganizationSessionIdentity: () => identity,
        canReadOrganizationWorkspaceEvent: canRead,
      });
      for (const [label, stamp] of recipients) {
        expect(shouldDeliverBroadcast(events[0], stamp, deps), label).toBe(label === 'the owner');
      }
      expect(
        shouldDeliverBroadcast(
          events[0],
          { userId: 'owner', serverId: 'server-b', role: 'User' },
          deps,
        ),
      ).toBe(false);
      canRead.mockReturnValue(false);
      expect(
        shouldDeliverBroadcast(
          events[0],
          { userId: 'owner', serverId: 'server-a', role: 'User' },
          deps,
        ),
      ).toBe(false);
    });
  });

  it.each(['organization_updated', 'organization_invalidated', 'organization_access_revoked'])(
    'fails closed for %s without an organization authorization resolver',
    (type) => {
      const event = { type, serverId: 'server-a', organizationId: 'private-organization' };
      for (const stamp of [
        undefined,
        { userId: 'outsider', role: 'Owner' as const },
        { userId: null, localBypass: true },
      ]) {
        expect(shouldDeliverBroadcast(event, stamp, makeDeps())).toBe(false);
      }
    },
  );

  it('delivers to clients without a visibility stamp (legacy / test harness)', () => {
    const data = { type: 'done', sessionId: 's1' };
    const deps = makeDeps({
      resolveProjectId: vi.fn(),
      findProject: vi.fn(),
    });
    expect(shouldDeliverBroadcast(data, undefined, deps)).toBe(true);
    // Organization chats must be identified before legacy bypasses apply.
    expect(deps.resolveProjectId).toHaveBeenCalledWith(data);
    expect(deps.findProject).not.toHaveBeenCalled();
  });

  it('delivers everything to localBypass clients (apiKey / bundled / no-auth)', () => {
    const stamp: WsVisibilityStamp = { userId: null, role: 'Owner', localBypass: true };
    const data = { type: 'done', sessionId: 's1' };
    const deps = makeDeps({
      resolveProjectId: vi.fn(),
      findProject: vi.fn(),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
    expect(deps.resolveProjectId).toHaveBeenCalledWith(data);
  });

  it('delivers to authenticated user for a shared project they can view', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'done', projectId: 'proj-1' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('delivers to the owner of a private project', () => {
    const stamp: WsVisibilityStamp = { userId: 'u-owner', role: 'User' };
    const data = { type: 'done', projectId: 'proj-priv' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-priv',
      findProject: () =>
        makeProject({ id: 'proj-priv', visibility: 'private', ownerUserId: 'u-owner' }),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('SKIPS delivery to non-owner for a private project', () => {
    const stamp: WsVisibilityStamp = { userId: 'u-other', role: 'User' };
    const data = { type: 'done', projectId: 'proj-priv' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-priv',
      findProject: () =>
        makeProject({ id: 'proj-priv', visibility: 'private', ownerUserId: 'u-owner' }),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('SKIPS delivery to a JWT org Owner for a private project they do not own', () => {
    // Org Owners get a kill-switch on DELETE but cannot READ private
    // projects they don't own — matches `canViewProject` policy.
    const stamp: WsVisibilityStamp = { userId: 'u-admin', role: 'Owner' };
    const data = { type: 'done', projectId: 'proj-priv' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-priv',
      findProject: () =>
        makeProject({ id: 'proj-priv', visibility: 'private', ownerUserId: 'u-actual-owner' }),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('delivers events whose project cannot be resolved (back-compat fan-out)', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'some_new_event', payload: { foo: 'bar' } };
    const deps = makeDeps({ resolveProjectId: () => null });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('delivers events whose resolved project no longer exists (deleted)', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'done', projectId: 'proj-gone' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-gone',
      findProject: () => null,
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('treats stamp without userId as localBypass even when localBypass flag is missing', () => {
    // A stamp with no userId and no localBypass shouldn't happen with the
    // current websocket.ts wiring, but the policy is "no userId → cannot
    // enforce, so deliver". Confirm canViewProject would fall back to
    // the localBypass check for the null-user case via the explicit flag.
    const stamp: WsVisibilityStamp = { userId: null, role: undefined, localBypass: false };
    const data = { type: 'done', projectId: 'proj-priv' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-priv',
      findProject: () =>
        makeProject({ id: 'proj-priv', visibility: 'private', ownerUserId: 'u-owner' }),
    });
    // With localBypass=false AND no userId, canViewProject would return
    // false → we skip. The websocket layer prevents this state by setting
    // localBypass=true whenever userId is null, but the filter still
    // honours the stamp as-is for predictability.
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });
  it('SKIPS background-shell events for a non-owner who can view the project', () => {
    // The shared-project default means "can view the project" is nearly the
    // whole org. The shell payload carries another user's command line, cwd,
    // pid, and log path, and the REST surface gates all of it on
    // `userOwnsSession` — the WebSocket must not be the way around that.
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const data = { type: 'background_shell_update', sessionId: 's1', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('delivers Connect your Chrome events only to the session owner', () => {
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    for (const type of ['chrome_connect_requested', 'chrome_connect_resolved']) {
      const data = {
        type,
        sessionId: 's1',
        projectId: 'proj-1',
        sessionName: 'Private session',
        request: { requestId: 'r1', reason: 'Read my inbox' },
      };
      expect(shouldDeliverBroadcast(data, { userId: 'u2', role: 'User' }, deps)).toBe(false);
      expect(shouldDeliverBroadcast(data, { userId: 'u-admin', role: 'Owner' }, deps)).toBe(false);
      expect(shouldDeliverBroadcast(data, { userId: 'u1', role: 'User' }, deps)).toBe(true);
    }
  });

  it('SKIPS background-shell events for an org Owner who does not own the session', () => {
    // No admin override: `userOwnsSession` does not grant one either.
    const stamp: WsVisibilityStamp = { userId: 'u-admin', role: 'Owner' };
    const data = { type: 'background_shell_update', sessionId: 's1', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('SKIPS background-shell log chunks for a non-owner who can view the project', () => {
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const data = {
      type: 'background_shell_log',
      sessionId: 's1',
      shellId: 'sh1',
      chunk: 'secret output\n',
    };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('delivers background-shell log chunks to the session owner', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = {
      type: 'background_shell_log',
      sessionId: 's1',
      shellId: 'sh1',
      chunk: 'ok\n',
    };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('delivers background-shell events to the session owner', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'background_shell_update', sessionId: 's1', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
  });

  it('still applies project visibility to the session owner', () => {
    // Ownership is an extra gate, not a bypass of the project check.
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'background_shell_update', sessionId: 's1', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-priv',
      findProject: () =>
        makeProject({ id: 'proj-priv', visibility: 'private', ownerUserId: 'u-other' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('SKIPS background-shell events for unowned sessions (cron / heartbeat spawns)', () => {
    // NULL-owner rows belong to nobody, and `userOwnsSession` grants them to
    // no one — `GET /api/sessions/:id/background-shells` already 404s here for
    // every human. Fanning the rows out anyway would leak the command line,
    // cwd, pid, and log path org-wide and light a pill for a panel that
    // cannot load.
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const data = { type: 'background_shell_update', sessionId: 's1', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => null,
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('SKIPS a session-private event that carries no session id', () => {
    // Cannot attribute it, so cannot safely broadcast it. The runtime always
    // stamps `sessionId`; this is the malformed-event guard.
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const data = { type: 'background_shell_update', shell: { id: 'sh1' } };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(false);
  });

  it('leaves other session-scoped event types on project visibility alone', () => {
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const data = { type: 'done', sessionId: 's1' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: vi.fn(() => 'u1'),
    });
    expect(shouldDeliverBroadcast(data, stamp, deps)).toBe(true);
    expect(deps.getSessionOwner).not.toHaveBeenCalled();
  });

  it('SKIPS session-event / session-progress for a non-owner on a private session', () => {
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
      isSharedReadableSession: () => false,
    });
    expect(shouldDeliverBroadcast({ type: 'session-event', sessionId: 's1' }, stamp, deps)).toBe(
      false,
    );
    expect(shouldDeliverBroadcast({ type: 'session-progress', sessionId: 's1' }, stamp, deps)).toBe(
      false,
    );
  });

  it('delivers session-progress to non-owners when the session is shared-readable', () => {
    const stamp: WsVisibilityStamp = { userId: 'u2', role: 'User' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
      isSharedReadableSession: () => true,
    });
    expect(shouldDeliverBroadcast({ type: 'session-progress', sessionId: 's1' }, stamp, deps)).toBe(
      true,
    );
  });

  it('delivers session-progress to the session owner', () => {
    const stamp: WsVisibilityStamp = { userId: 'u1', role: 'User' };
    const deps = makeDeps({
      resolveProjectId: () => 'proj-1',
      findProject: () => makeProject({ id: 'proj-1', visibility: 'shared' }),
      getSessionOwner: () => 'u1',
    });
    expect(shouldDeliverBroadcast({ type: 'session-progress', sessionId: 's1' }, stamp, deps)).toBe(
      true,
    );
  });
});

describe('shouldDeliverSessionScopedBroadcast', () => {
  const owned = { getSessionOwner: () => 'u1' };

  it('delivers to the owner and skips everyone else', () => {
    expect(shouldDeliverSessionScopedBroadcast('s1', { userId: 'u1', role: 'User' }, owned)).toBe(
      true,
    );
    expect(shouldDeliverSessionScopedBroadcast('s1', { userId: 'u2', role: 'User' }, owned)).toBe(
      false,
    );
  });

  it('delivers to the callers `userOwnsSession` itself waves through', () => {
    // No stamp (test harness / pre-visibility connection) and localBypass
    // (no auth configured, x-api-key break-glass, bundled-local) are exactly
    // the branches where `userOwnsSession` returns true unconditionally.
    expect(shouldDeliverSessionScopedBroadcast('s1', undefined, owned)).toBe(true);
    expect(
      shouldDeliverSessionScopedBroadcast(
        's1',
        { userId: null, role: 'Owner', localBypass: true },
        owned,
      ),
    ).toBe(true);
  });

  it('fails closed when ownership cannot be established', () => {
    // Unowned session — no user may read it over REST, so none may over WS.
    expect(
      shouldDeliverSessionScopedBroadcast(
        's1',
        { userId: 'u2', role: 'User' },
        { getSessionOwner: () => null },
      ),
    ).toBe(false);
    // Unattributable payload.
    expect(shouldDeliverSessionScopedBroadcast(null, { userId: 'u2', role: 'User' }, owned)).toBe(
      false,
    );
    // A stamped recipient with no user id cannot match any owner.
    expect(
      shouldDeliverSessionScopedBroadcast(
        's1',
        { userId: null, role: 'User', localBypass: false },
        owned,
      ),
    ).toBe(false);
  });
});

describe('google_chat_draft_update', () => {
  const data = { type: 'google_chat_draft_update', ownerUserId: 'u1', sessionId: 's1' };

  it('goes only to the draft owner, with no Owner-role override', () => {
    const deps = makeDeps();
    expect(shouldDeliverBroadcast(data, { userId: 'u1', role: 'User' }, deps)).toBe(true);
    expect(shouldDeliverBroadcast(data, { userId: 'u2', role: 'Owner' }, deps)).toBe(false);
  });
});

describe('bell inbox events', () => {
  for (const type of ['notification_created', 'notification_read']) {
    it(`${type} reaches only its owner and denies when the owner is missing`, () => {
      const deps = makeDeps();
      const owner: WsVisibilityStamp = { userId: 'u1', role: 'User' };
      const admin: WsVisibilityStamp = { userId: 'u2', role: 'Owner' };
      expect(shouldDeliverBroadcast({ type, ownerUserId: 'u1' }, owner, deps)).toBe(true);
      expect(shouldDeliverBroadcast({ type, ownerUserId: 'u1' }, admin, deps)).toBe(false);
      expect(shouldDeliverBroadcast({ type }, owner, deps)).toBe(false);
    });
  }
});
