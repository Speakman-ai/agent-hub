import { describe, it, expect, vi } from 'vitest';
import { stmts } from './db.js';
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

describe('kept organization chats', () => {
  const orgChat = (id: string) => id === 'org-chat';
  const deps = () =>
    makeDeps({
      isOrganizationChatSession: orgChat,
      getSessionOwner: (id) => (id === 'org-chat' ? 'creator' : null),
    });
  const renamed = { type: 'session-updated', session: { id: 'org-chat', name: 'Q3 plans' } };

  it('delivers a nested session payload only to the user who started the chat', () => {
    expect(shouldDeliverBroadcast(renamed, { userId: 'creator', role: 'User' }, deps())).toBe(true);
    expect(shouldDeliverBroadcast(renamed, { userId: 'other', role: 'User' }, deps())).toBe(false);
    expect(shouldDeliverBroadcast(renamed, { userId: 'admin', role: 'Owner' }, deps())).toBe(false);
  });

  it('refuses unstamped and bypass connections that otherwise get every event', () => {
    expect(shouldDeliverBroadcast(renamed, undefined, deps())).toBe(false);
    expect(
      shouldDeliverBroadcast(renamed, { userId: null, role: 'Owner', localBypass: true }, deps()),
    ).toBe(false);
  });

  it('filters connection snapshot entries keyed by session id', () => {
    const stamp: WsVisibilityStamp = { userId: 'other', role: 'User' };
    expect(shouldDeliverBroadcast({ sessionId: 'org-chat' }, stamp, deps())).toBe(false);
    expect(shouldDeliverBroadcast({ sessionId: 'normal' }, stamp, deps())).toBe(true);
  });

  it('identifies them from the database when no lookup is injected', () => {
    if (!stmts) throw new Error('stmts not initialized');
    const id = `org-chat-${Date.now()}`;
    stmts.createSession.run(id, '__organization_abc__assistant', 'Q3', 'claude-code', 'm', 0, 0, 1);
    const event = { type: 'session-updated', session: { id, name: 'Q3' } };
    const plain = makeDeps({ getSessionOwner: () => 'creator' });
    expect(shouldDeliverBroadcast(event, undefined, plain)).toBe(false);
    expect(shouldDeliverBroadcast(event, { userId: 'creator', role: 'User' }, plain)).toBe(true);
  });
});

describe('shouldDeliverBroadcast', () => {
  it('delivers to clients without a visibility stamp (legacy / test harness)', () => {
    const data = { type: 'done', sessionId: 's1' };
    const deps = makeDeps({
      resolveProjectId: vi.fn(),
      findProject: vi.fn(),
    });
    expect(shouldDeliverBroadcast(data, undefined, deps)).toBe(true);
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

describe('slack_draft_update', () => {
  it('goes only to the draft owner, and to nobody without one', () => {
    const deps = makeDeps();
    const data = { type: 'slack_draft_update', ownerUserId: 'u1' };
    expect(shouldDeliverBroadcast(data, { userId: 'u1', role: 'User' }, deps)).toBe(true);
    expect(shouldDeliverBroadcast(data, { userId: 'u2', role: 'Owner' }, deps)).toBe(false);
    expect(shouldDeliverBroadcast({ type: data.type }, { userId: 'u1', role: 'User' }, deps)).toBe(
      false,
    );
  });
});

describe('bell inbox events', () => {
  for (const type of [
    'notification_created',
    'deploy_schedule_notice',
    'notification_read',
    'server_agent_proactive_message',
  ]) {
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

describe('finalize_qa_progress', () => {
  const event = { type: 'finalize_qa_progress', run_id: 'r', session_id: 's1', progress: {} };
  // Two users who both see the project.
  const deps = makeDeps({
    resolveProjectId: () => 'p1',
    findProject: () => makeProject({ visibility: 'shared' }),
    getSessionOwner: (id) => (id === 's1' ? 'ana' : null),
  });
  const seenBy = (userId: string, role: WsVisibilityStamp['role'] = 'User', data = event) =>
    shouldDeliverBroadcast(data, { userId, role }, deps);

  it('reaches the session owner and org admins, as the REST read does', () => {
    expect(seenBy('ana')).toBe(true);
    expect(seenBy('admin', 'Admin')).toBe(true);
  });

  it('does not reach another user of the same project', () => {
    expect(seenBy('ben')).toBe(false);
  });

  it('is dropped when it names no session', () => {
    expect(seenBy('ana', 'User', { ...event, session_id: null as never })).toBe(false);
  });
});
