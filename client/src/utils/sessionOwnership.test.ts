import { describe, it, expect } from 'vitest';
import { canOpenCodeModeHere, desktopRunMachineBoundReason } from '@shared/utils/desktopRunSession';
import { desktopRunControlBlock } from '@shared/utils/desktopRunModes';
import { onDemandReviewAvailability } from '@shared/utils/onDemandReview';
import {
  findKnownSessionRow,
  isLocalLinkedSession,
  isLocalUpdateForRunnerRow,
  sessionOwnership,
  sessionTurnsRunHere,
  showSessionLocalPush,
  sessionWorksInPlace,
  shouldShowSessionChangesButton,
  showSessionDiscardAction,
} from './sessionDerivedState';
import { isChangesCountableSession } from './diffFileCount';
import {
  applyBackgroundShellSnapshot,
  applyBackgroundShellUpdate,
  applyTerminalJobSnapshot,
  applyTerminalJobUpdate,
  type BackgroundShellsBySession,
  type BackgroundShellView,
} from './backgroundShells';
import {
  mergeSourcedSnapshot,
  noteSnapshotSources,
  type SessionHubScopes,
  type SnapshotSources,
} from './hubScopedSnapshot';

const MACHINE = 'this-mac';
const project = { id: 'p', mode: 'code' };

// A linked project's Hub session as the desktop app names it.
const hubRow = {
  id: 'hub-1',
  agent_id: 'hub~0123456789ab~dev',
  name: 'Fix login',
  use_worktree: 1,
  worktree_path: '/hub/workspaces/hub-1',
};
// The Hub's row of a session this computer runs, as the gateway relays it.
const runnerRow = {
  id: 'run-1',
  agent_id: 'hub~0123456789ab~dev',
  name: 'Fix login',
  owner_user_id: 'u1',
  use_worktree: 0,
  worktree_path: null,
  runner_kind: 'desktop',
  runner_machine_id: MACHINE,
  runner_online: true,
  hub_runner_session: true,
};
// The local server's copy of the same session, before the Hub's row lands.
const runnerShadowRow = {
  id: 'run-1',
  agent_id: 'local-dev',
  name: 'Cloud session',
  owner_user_id: 'u1',
  use_worktree: 1,
  worktree_path: '/data/runner-worktrees/run-1',
  hub_runner_session: true,
};
// The same desktop-run session as web sees it.
const webDesktopRunRow = { ...runnerRow, agent_id: 'dev', hub_runner_session: undefined };
const localRow = {
  id: 'loc-1',
  agent_id: 'local-dev',
  name: 'Local work',
  use_worktree: 1,
  worktree_path: '/projects/p/.worktrees/loc-1',
};
const localInPlaceRow = { ...localRow, id: 'loc-2', use_worktree: 0, worktree_path: null };
// A local session of a project linked to a Hub, on the project's own agent.
const linkedProject = {
  id: 'p',
  mode: 'code',
  remoteLink: { gateway: true },
  agents: [
    { id: 'hub~0123456789ab~dev', local: false },
    { id: 'local-dev', local: true },
  ],
};
const unlinkedProject = { id: 'p', mode: 'code', agents: [{ id: 'local-dev' }] };

const build = { isWorkflowProject: false, consultActive: false };
const consult = { isWorkflowProject: false, consultActive: true };

describe('sessionTurnsRunHere', () => {
  it('is true for local sessions and Hub sessions this computer runs', () => {
    for (const row of [localRow, localInPlaceRow, runnerRow, runnerShadowRow]) {
      expect(sessionTurnsRunHere(row, true)).toBe(true);
    }
  });

  it('is false for a session the Hub or another machine runs', () => {
    expect(sessionTurnsRunHere(hubRow, true)).toBe(false);
    const otherMachine = {
      ...runnerRow,
      runner_machine_id: 'other',
      hub_runner_session: undefined,
    };
    expect(sessionTurnsRunHere(otherMachine, true)).toBe(false);
  });

  it('is false after Finalize hands a session to the Hub, though this computer still marks it', () => {
    const handedOff = { ...runnerRow, runner_kind: null, runner_machine_id: null };
    expect(sessionTurnsRunHere(handedOff, true)).toBe(false);
  });

  it('is false on web and before the row is known', () => {
    expect(sessionTurnsRunHere(localRow, false)).toBe(false);
    expect(sessionTurnsRunHere(null, true)).toBe(false);
  });
});

describe('sessionOwnership', () => {
  it('names the owner of a Hub row, a runner row and a plain local row', () => {
    expect(sessionOwnership(hubRow, true)).toBe('hub');
    expect(sessionOwnership(runnerRow, true)).toBe('hub-running-here');
    expect(sessionOwnership(runnerShadowRow, true)).toBe('hub-running-here');
    expect(sessionOwnership(localRow, true)).toBe('local');
  });

  it("names a linked project's local session apart from its Hub and runner rows", () => {
    expect(sessionOwnership(hubRow, true, linkedProject)).toBe('hub');
    expect(sessionOwnership(runnerRow, true, linkedProject)).toBe('hub-running-here');
    expect(sessionOwnership(runnerShadowRow, true, linkedProject)).toBe('hub-running-here');
    expect(sessionOwnership(localRow, true, linkedProject)).toBe('local-linked');
    expect(sessionOwnership(localRow, true, unlinkedProject)).toBe('local');
    // A project linked without the gateway runs every session here.
    expect(sessionOwnership(localRow, true, { ...linkedProject, remoteLink: {} })).toBe('local');
    // Web and mobile never see these sessions as local.
    expect(sessionOwnership(localRow, false, linkedProject)).toBe('hub');
  });

  it('treats every row on a Hub page as a Hub session', () => {
    expect(sessionOwnership(localRow, false)).toBe('hub');
    expect(sessionOwnership(webDesktopRunRow, false)).toBe('hub');
  });
});

describe('Hub-owned decisions on a runner row', () => {
  it('never works in place, whichever copy of the row the window holds', () => {
    expect(sessionWorksInPlace(runnerRow, project, true)).toBe(false);
    expect(sessionWorksInPlace(runnerShadowRow, project, true)).toBe(false);
    expect(
      sessionWorksInPlace({ ...hubRow, use_worktree: 0, worktree_path: null }, project, true),
    ).toBe(false);
    expect(sessionWorksInPlace(localInPlaceRow, project, true)).toBe(true);
  });

  it('hides Discard as web does for the same session, and keeps it for Hub and local rows', () => {
    expect(showSessionDiscardAction({ ...build, session: runnerRow })).toBe(false);
    expect(showSessionDiscardAction({ ...build, session: runnerShadowRow })).toBe(false);
    expect(showSessionDiscardAction({ ...build, session: webDesktopRunRow })).toBe(false);
    expect(showSessionDiscardAction({ ...build, session: hubRow })).toBe(true);
    expect(showSessionDiscardAction({ ...build, session: localRow })).toBe(true);
  });

  it('shows Changes like web: always outside Consult, never in Consult', () => {
    for (const session of [runnerRow, runnerShadowRow, webDesktopRunRow]) {
      expect(shouldShowSessionChangesButton({ ...build, session })).toBe(true);
      expect(shouldShowSessionChangesButton({ ...consult, session })).toBe(false);
    }
    expect(shouldShowSessionChangesButton({ ...consult, session: hubRow })).toBe(true);
    expect(shouldShowSessionChangesButton({ ...consult, session: localRow })).toBe(true);
  });

  it('closes the same modes as web on either copy of the row', () => {
    expect(desktopRunControlBlock(runnerShadowRow, 'design')).toMatch(/not available/);
    expect(desktopRunControlBlock(runnerRow, 'design')).toMatch(/not available/);
    expect(desktopRunControlBlock(runnerShadowRow, 'merge')).toBeNull();
    expect(desktopRunControlBlock(localRow, 'design')).toBeNull();
  });
});

describe('machine-owned surfaces on a runner row', () => {
  const localUi = { clientMachineId: MACHINE, localUi: true };

  it('opens Code mode and the terminal here', () => {
    expect(canOpenCodeModeHere(runnerRow, localUi)).toBe(true);
    expect(canOpenCodeModeHere(runnerShadowRow, localUi)).toBe(true);
    // Even when the Hub row names no machine this window can match.
    expect(canOpenCodeModeHere({ ...runnerRow, runner_machine_id: null }, localUi)).toBe(true);
    expect(
      desktopRunMachineBoundReason({ ...runnerRow, runner_machine_id: 'other' }, MACHINE),
    ).toBeNull();
    expect(canOpenCodeModeHere(localRow, localUi)).toBe(true);
    expect(canOpenCodeModeHere(hubRow, { clientMachineId: MACHINE, localUi: false })).toBe(false);
  });

  it('keeps the on-demand Review button', () => {
    const ctx = {
      surface: 'web' as const,
      currentUserId: 'u1',
      clientMachineId: MACHINE,
      localServer: true,
    };
    expect(onDemandReviewAvailability(runnerRow, ctx).show).toBe(true);
    expect(onDemandReviewAvailability(runnerShadowRow, ctx).show).toBe(true);
    expect(onDemandReviewAvailability(localRow, ctx).show).toBe(true);
  });

  it('counts the Changes badge from the local worktree', () => {
    expect(isChangesCountableSession(runnerRow, false)).toBe(true);
    expect(isChangesCountableSession(webDesktopRunRow, false)).toBe(false);
    expect(isChangesCountableSession(localRow, false)).toBe(true);
  });
});

// The background-shells-snapshot handler in App.tsx, over its pure helpers.
function shellRow(over: Partial<BackgroundShellView>): BackgroundShellView {
  return {
    id: 'shell-1',
    session_id: 'run-1',
    command: 'npm run build',
    label: 'build',
    status: 'running',
    exit_code: null,
    watch: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function shellState(scopes: SessionHubScopes) {
  const sources: SnapshotSources = new Map();
  let shells: BackgroundShellsBySession = {};
  let jobs: BackgroundShellsBySession = {};
  return {
    snapshot(scope: string | null, sessions: unknown) {
      const snapshot = applyBackgroundShellSnapshot(sessions);
      const before = new Map(sources);
      noteSnapshotSources(sources, snapshot, scope);
      shells = mergeSourcedSnapshot(shells, scope, before, scopes, () => snapshot);
      jobs = mergeSourcedSnapshot(jobs, scope, before, scopes, (owned) =>
        applyTerminalJobSnapshot(owned, sessions),
      );
    },
    update(scope: string | null, shell: BackgroundShellView) {
      sources.set(shell.session_id, scope);
      shells = applyBackgroundShellUpdate(shells, shell);
      jobs = applyTerminalJobUpdate(jobs, shell);
    },
    ids: (map: 'shells' | 'jobs', sessionId: string) =>
      ((map === 'shells' ? shells : jobs)[sessionId] ?? []).map((s) => s.id).sort(),
  };
}

describe('background shell snapshots for a runner session', () => {
  // Cold load: a Hub active-task snapshot scopes run-1 to the Hub before any
  // session list loads, so nothing says run-1 is a runner row.
  const scopes = (): SessionHubScopes =>
    new Map([
      ['run-1', 'hubA'],
      ['hub-1', 'hubA'],
    ]);

  it("keeps the local server's shells when Hub snapshots arrive", () => {
    const state = shellState(scopes());
    state.snapshot(null, [{ sessionId: 'run-1', shells: [shellRow({ id: 'a' })] }]);
    state.snapshot('hubA', [
      { sessionId: 'hub-1', shells: [shellRow({ id: 'h', session_id: 'hub-1' })] },
    ]);
    expect(state.ids('shells', 'run-1')).toEqual(['a']);
    expect(state.ids('shells', 'hub-1')).toEqual(['h']);
    state.snapshot('hubA', []);
    expect(state.ids('shells', 'run-1')).toEqual(['a']);
    expect(state.ids('shells', 'hub-1')).toEqual([]);
    // The local snapshot still clears them once they finish.
    state.snapshot(null, []);
    expect(state.ids('shells', 'run-1')).toEqual([]);
  });

  it('keeps running and finished terminal jobs whole across an empty Hub snapshot', () => {
    const state = shellState(scopes());
    state.snapshot(null, [{ sessionId: 'run-1', shells: [shellRow({ id: 'live' })] }]);
    state.update(null, shellRow({ id: 'done', status: 'exited', exit_code: 0 }));
    expect(state.ids('jobs', 'run-1')).toEqual(['done', 'live']);
    state.snapshot('hubA', []);
    expect(state.ids('jobs', 'run-1')).toEqual(['done', 'live']);
    // Once the local server stops listing it, the finished job stays as a tab.
    state.snapshot(null, []);
    expect(state.ids('jobs', 'run-1')).toEqual(['done']);
    state.snapshot('hubA', []);
    expect(state.ids('jobs', 'run-1')).toEqual(['done']);
  });

  it('falls back to the session scope for entries with no recorded source', () => {
    const prev = { 'hub-1': ['hub shell'], 'loc-1': ['shell'] };
    expect(mergeSourcedSnapshot(prev, 'hubA', new Map(), scopes(), () => ({}))).toEqual({
      'loc-1': ['shell'],
    });
    expect(mergeSourcedSnapshot(prev, null, new Map(), scopes(), () => ({}))).toEqual({
      'hub-1': ['hub shell'],
    });
  });
});

describe('isLocalUpdateForRunnerRow', () => {
  it("drops the local server's row updates for a runner session, not the Hub's", () => {
    expect(
      isLocalUpdateForRunnerRow({ current: runnerRow, incoming: runnerShadowRow, hubScope: null }),
    ).toBe(true);
    expect(
      isLocalUpdateForRunnerRow({ current: null, incoming: runnerShadowRow, hubScope: null }),
    ).toBe(true);
    expect(
      isLocalUpdateForRunnerRow({ current: runnerRow, incoming: runnerRow, hubScope: 'hubA' }),
    ).toBe(false);
    expect(
      isLocalUpdateForRunnerRow({ current: localRow, incoming: localRow, hubScope: null }),
    ).toBe(false);
  });
});

describe('findKnownSessionRow', () => {
  it('finds a row in the id index or any agent list', () => {
    const byId = new Map([['loc-1', localRow]]);
    const byAgent = { 'hub~0123456789ab~dev': [runnerRow] };
    expect(findKnownSessionRow('loc-1', byId, byAgent)).toBe(localRow);
    expect(findKnownSessionRow('run-1', byId, byAgent)).toBe(runnerRow);
    expect(findKnownSessionRow('nope', byId, byAgent)).toBeNull();
    expect(findKnownSessionRow(null, byId, byAgent)).toBeNull();
  });
});

describe("toolbar of a linked project's local session", () => {
  const localUi = { clientMachineId: MACHINE, localUi: true };

  it('shows the Local badge only on that kind', () => {
    expect(isLocalLinkedSession(localRow, linkedProject, true)).toBe(true);
    expect(isLocalLinkedSession(localRow, unlinkedProject, true)).toBe(false);
    expect(isLocalLinkedSession(hubRow, linkedProject, true)).toBe(false);
    expect(isLocalLinkedSession(runnerShadowRow, linkedProject, true)).toBe(false);
    expect(isLocalLinkedSession(localRow, linkedProject, false)).toBe(false);
  });

  it('keeps Discard, Code mode and Review like an unlinked local session', () => {
    expect(showSessionDiscardAction({ ...build, session: localRow })).toBe(true);
    expect(canOpenCodeModeHere(localRow, localUi)).toBe(true);
    expect(
      onDemandReviewAvailability(localRow, {
        surface: 'web',
        currentUserId: 'u1',
        clientMachineId: MACHINE,
        localServer: true,
      }).show,
    ).toBe(true);
    expect(sessionWorksInPlace(localInPlaceRow, linkedProject, true)).toBe(true);
  });

  it('hides the local Push only for that kind', () => {
    expect(showSessionLocalPush(localRow, linkedProject, true)).toBe(false);
    expect(showSessionLocalPush(localRow, unlinkedProject, true)).toBe(true);
    expect(showSessionLocalPush(hubRow, linkedProject, true)).toBe(true);
    expect(showSessionLocalPush(localRow, linkedProject, false)).toBe(true);
  });
});
