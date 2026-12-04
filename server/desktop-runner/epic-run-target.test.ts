import { describe, expect, it } from 'vitest';
import type { DesktopRunnerInfo } from './registry.js';
import {
  checkMachineDispatch,
  epicRunTarget,
  listKnownDesktopMachines,
  validateEpicRunTargetChange,
  workerSessionCapFor,
} from './epic-run-target.js';

const runner = (over: Partial<DesktopRunnerInfo> = {}): DesktopRunnerInfo => ({
  userId: 'alice',
  machineId: 'mac-1',
  machineName: 'Alice Mac',
  appVersion: '1',
  folders: [{ remoteProjectId: 'p1', folderName: 'repo' }],
  connectedAt: '2026-12-04T00:00:00Z',
  capabilities: ['turn-access'],
  ...over,
});

describe('epicRunTarget', () => {
  it('is the cloud unless a machine and its owner are stored', () => {
    expect(epicRunTarget({})).toBeNull();
    expect(epicRunTarget({ run_target_machine_id: 'mac-1' })).toBeNull();
    expect(
      epicRunTarget({
        run_target_machine_id: 'mac-1',
        run_target_machine_name: 'Alice Mac',
        run_target_user_id: 'alice',
      }),
    ).toEqual({ machineId: 'mac-1', machineName: 'Alice Mac', userId: 'alice' });
  });
});

describe('listKnownDesktopMachines', () => {
  it('lists connected machines, then ones used for this project before', () => {
    const machines = listKnownDesktopMachines({
      projectId: 'p1',
      projectAgentIds: new Set(['p1-dev']),
      connected: [runner()],
      seen: [
        { machine_id: 'mac-1', machine_name: 'Alice Mac', agent_id: 'p1-dev' },
        { machine_id: 'mac-old', machine_name: 'Old Mac', agent_id: 'p1-dev' },
        { machine_id: 'mac-other', machine_name: 'Other', agent_id: 'p2-dev' },
      ],
    });
    expect(machines).toEqual([
      { machineId: 'mac-1', machineName: 'Alice Mac', online: true, linked: true },
      { machineId: 'mac-old', machineName: 'Old Mac', online: false, linked: null },
    ]);
  });
});

describe('validateEpicRunTargetChange', () => {
  const mine = [{ machineId: 'mac-1', machineName: 'Alice Mac', online: true, linked: true }];

  it('lets anyone choose the cloud', () => {
    expect(
      validateEpicRunTargetChange({
        callerUserId: null,
        starterUserId: 'bob',
        machineId: null,
        callerMachines: [],
      }),
    ).toEqual({ ok: true, target: null });
  });

  it("takes the starter's own machine, and anyone's before the epic is started", () => {
    for (const starterUserId of ['alice', null]) {
      expect(
        validateEpicRunTargetChange({
          callerUserId: 'alice',
          starterUserId,
          machineId: 'mac-1',
          callerMachines: mine,
        }),
      ).toEqual({
        ok: true,
        target: { machineId: 'mac-1', machineName: 'Alice Mac', userId: 'alice' },
      });
    }
  });

  it('refuses someone other than the starter, the global key, and a machine not theirs', () => {
    expect(
      validateEpicRunTargetChange({
        callerUserId: 'alice',
        starterUserId: 'bob',
        machineId: 'mac-1',
        callerMachines: mine,
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateEpicRunTargetChange({
        callerUserId: null,
        starterUserId: null,
        machineId: 'mac-1',
        callerMachines: [],
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateEpicRunTargetChange({
        callerUserId: 'alice',
        starterUserId: 'alice',
        machineId: 'bobs-mac',
        callerMachines: mine,
      }),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe('checkMachineDispatch', () => {
  const base = {
    target: { machineId: 'mac-1', machineName: 'Alice Mac', userId: 'alice' },
    starterUserId: 'alice',
    ownerUserId: 'alice',
    starterIsMember: true,
    runner: runner(),
    projectId: 'p1',
    workflowProject: false,
    needsTurnAccess: false,
    activeWorkers: 0,
    hubCap: 2,
  };

  it('allows a worker with room left under the cap', () => {
    expect(checkMachineDispatch(base)).toEqual({
      ok: true,
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      room: 2,
    });
  });

  it.each([
    ['not_starter', { starterUserId: 'bob' }],
    ['owner_mismatch', { ownerUserId: 'bob' }],
    ['left_org', { starterIsMember: false }],
    ['offline', { runner: null }],
    ['automation_off', { runner: runner({ automatedTurns: false }) }],
    ['not_linked', { runner: runner({ folders: [] }) }],
    ['update_app', { needsTurnAccess: true, runner: runner({ capabilities: [] }) }],
    ['machine_full', { activeWorkers: 2 }],
    ['unsupported', { workflowProject: true }],
  ] as const)('refuses with %s', (code, over) => {
    expect(checkMachineDispatch({ ...base, ...over })).toMatchObject({ ok: false, code });
  });

  it('uses the cap the machine reports over the Hub default', () => {
    expect(
      checkMachineDispatch({ ...base, runner: runner({ workerSessionCap: 1 }), activeWorkers: 1 }),
    ).toMatchObject({ ok: false, code: 'machine_full' });
    expect(workerSessionCapFor(null, null)).toBe(2);
    expect(workerSessionCapFor({ workerSessionCap: 4 }, 2)).toBe(4);
    expect(workerSessionCapFor({}, 3)).toBe(3);
  });
});
