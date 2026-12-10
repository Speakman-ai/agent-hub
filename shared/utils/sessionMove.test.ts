import { describe, expect, it } from 'vitest';
import { sessionMoveBlock, sessionMoveBody, sessionMoveTargets } from './sessionMove';

const hubSession = { owner_user_id: 'u1', session_mode: 'chat', runner_kind: null };
const machineSession = {
  owner_user_id: 'u1',
  runner_kind: 'desktop',
  runner_machine_id: 'm1',
  runner_machine_name: 'Laptop',
};
const runners = [
  { machineId: 'm2', machineName: 'Desk', linked: true },
  { machineId: 'm1', machineName: 'Laptop', linked: true },
  { machineId: 'm3', machineName: 'Unlinked', linked: false },
];

describe('sessionMoveTargets', () => {
  it('offers Cloud for a session on a machine', () => {
    expect(sessionMoveTargets(machineSession, { viewerUserId: 'u1', runners: [] })).toEqual([
      { kind: 'cloud', label: 'Move to Cloud' },
    ]);
  });

  it('lists linked machines for a Hub session, this computer first', () => {
    const targets = sessionMoveTargets(hubSession, {
      viewerUserId: 'u1',
      runners,
      clientMachineId: 'm1',
    });
    expect(targets.map((t) => t.label)).toEqual(['Move to this computer', 'Move to Desk']);
  });

  it('offers nothing to someone other than the owner, or for a mode machines do not run', () => {
    expect(sessionMoveTargets(hubSession, { viewerUserId: 'u2', runners })).toEqual([]);
    expect(
      sessionMoveTargets(
        { ...hubSession, session_mode: 'design' },
        { viewerUserId: 'u1', runners },
      ),
    ).toEqual([]);
  });

  it('leaves the owner check to the Hub when the client does not know its user', () => {
    expect(sessionMoveBlock(hubSession, null)).toBeNull();
    expect(sessionMoveBlock({ ...hubSession, owner_user_id: null }, null)).not.toBeNull();
  });

  it('offers no move for a session in a shared folder', () => {
    const opts = { viewerUserId: 'u1', runners };
    expect(sessionMoveTargets({ ...hubSession, use_worktree: 0 }, opts)).toEqual([]);
    expect(sessionMoveTargets({ ...hubSession, sidebar_parent_id: 'p' }, opts)).toEqual([]);
    expect(
      sessionMoveTargets({ ...hubSession, use_worktree: 1, worktree_path: '/w' }, opts),
    ).toHaveLength(2);
  });

  it('builds the request body', () => {
    expect(sessionMoveBody({ kind: 'cloud', label: '' })).toEqual({ to: 'cloud' });
    expect(sessionMoveBody({ kind: 'machine', machineId: 'm1', label: '', here: true })).toEqual({
      to: 'machine',
      machineId: 'm1',
    });
  });
});
