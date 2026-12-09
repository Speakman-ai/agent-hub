import { describe, expect, it } from 'vitest';
import { sessionRunSections } from './sessionRunSections';
import { applyDesktopRunnerStatus } from './desktopRunSession';

const cloud = { id: 'cloud' };
const local = {
  id: 'local',
  runner_kind: 'desktop',
  runner_machine_id: 'mac',
  runner_machine_name: 'Ryan Mac',
  runner_online: false,
  runner_local_sessions_off: true,
};
const machine = { machineId: 'mac', machineName: 'Ryan Mac', linked: true };

describe('sessionRunSections', () => {
  it('keeps another Hub session status when the same machine disconnects from one Hub', () => {
    const a = { ...local, runner_online: true, agent_id: 'hub~aaa~dev' };
    const b = { ...local, runner_online: true, agent_id: 'hub~bbb~dev' };
    const changed = applyDesktopRunnerStatus([a, b], {
      type: 'desktop_runner_status',
      machineId: 'mac',
      online: false,
      gatewayHub: 'aaa',
    });
    expect(changed[0].runner_online).toBe(false);
    expect(changed[1]).toBe(b);
  });
  it('keeps unlinked desktop sessions in one Local section', () => {
    const sections = sessionRunSections({
      localOnly: true,
      sessions: [cloud, local],
    });
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      label: 'Local',
      sessions: [cloud, local],
      createOptions: {},
      blockedReason: null,
    });
  });

  it('separates Cloud, this machine, and other machines without dropping sessions', () => {
    const other = { ...local, id: 'other', runner_machine_id: 'pc' };
    const sections = sessionRunSections({
      clientMachineId: 'mac',
      sessions: [cloud, local, other],
      runners: [machine],
    });
    expect(sections.map((s) => s.key)).toEqual(['cloud', 'machine:mac', 'machine:pc']);
    expect(sections[1]).toMatchObject({
      label: 'Local this machine',
      sessions: [local],
      createOptions: { runner: { kind: 'desktop', machineId: 'mac' } },
      blockedReason: null,
    });
    expect(sections.flatMap((s) => s.sessions)).toEqual([cloud, local, other]);
  });

  it('shows online machines even with no sessions and blocks unlinked folders', () => {
    const sections = sessionRunSections({
      sessions: [cloud],
      runners: [machine, { machineId: 'pc', machineName: 'PC', linked: false }],
    });
    expect(sections.map((s) => s.label)).toEqual(['Cloud', 'Ryan Mac', 'PC']);
    expect(sections[2].blockedReason).toContain('folder linked');
  });

  it('keeps offline machines and their reasons, including this machine before connection', () => {
    const sections = sessionRunSections({ clientMachineId: 'pc', sessions: [local] });
    expect(sections[1].blockedReason).toContain('not connected');
    expect(sections[2].blockedReason).toBe('Local sessions are turned off on Ryan Mac');
  });

  it("never adds a section for another person's machine", () => {
    // As the Hub sends them to a viewer who does not own the machine.
    const theirSession = {
      id: 'theirs',
      runner_kind: 'desktop',
      runner_machine_id: null,
      runner_machine_name: "another person's computer",
      runner_machine_other_person: true,
      runner_online: false,
    };
    const sections = sessionRunSections({
      sessions: [cloud, theirSession],
      runners: [machine],
    });
    expect(sections.map((s) => s.key)).toEqual(['cloud', 'machine:mac']);
    expect(sections[0].sessions).toEqual([cloud, theirSession]);
    expect(sections[0].blockedReason).toBeNull();
    expect(sections[1].sessions).toEqual([]);
  });

  it('fails closed when the runner listing fails even if session status is stale online', () => {
    const sections = sessionRunSections({
      sessions: [{ ...local, runner_online: true }],
      runnerError: 'Hub unreachable',
    });
    expect(sections[1].blockedReason).toBe('Hub unreachable');
  });
});
