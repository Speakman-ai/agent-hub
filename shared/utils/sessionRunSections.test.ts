import { describe, expect, it } from 'vitest';
import {
  defaultSessionPlace,
  hubAgentBaseId,
  hubUnavailableReason,
  linkedAgentPairs,
  pairLinkedAgents,
  sectionRowsFor,
  sessionRunSections,
} from './sessionRunSections';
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
      label: 'This computer',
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

  it('offers Detach only on machines that are offline or have no linked folder', () => {
    const offline = { ...local, id: 'offline', runner_machine_id: 'old' };
    const sections = sessionRunSections({
      sessions: [cloud, offline],
      runners: [machine, { machineId: 'pc', machineName: 'PC', linked: false }],
    });
    expect(sections.map((s) => [s.key, s.detachMachineId])).toEqual([
      ['cloud', null],
      ['machine:mac', null],
      ['machine:pc', 'pc'],
      ['machine:old', 'old'],
    ]);
  });

  it('drops detached machines and lists their sessions under Cloud', () => {
    const offline = { ...local, id: 'offline', runner_machine_id: 'old' };
    const sections = sessionRunSections({
      clientMachineId: 'pc',
      sessions: [cloud, local, offline],
      runners: [machine, { machineId: 'pc', machineName: 'PC', linked: false }],
      detachedMachineIds: ['old', 'pc'],
    });
    expect(sections.map((s) => s.key)).toEqual(['cloud', 'machine:mac']);
    expect(sections[0].sessions).toEqual([cloud, offline]);
    expect(sections[0].blockedReason).toBeNull();
    expect(sections[1].sessions).toEqual([local]);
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

  it('offers only Hub and Local on a linked desktop project', () => {
    const own = { id: 'own' };
    const sections = sessionRunSections({
      clientMachineId: 'mac',
      sessions: [cloud, local],
      runners: [machine, { machineId: 'pc', machineName: 'Ryan PC', linked: true }],
      linkedDesktop: true,
      localAgent: { agentId: 'dev', sessions: [own] },
    });
    expect(sections.map((s) => [s.key, s.label])).toEqual([
      ['cloud', 'Hub'],
      ['local', 'Local'],
    ]);
    // A Hub session this computer runs is still a Hub session.
    expect(sections[0]).toMatchObject({
      sessions: [cloud, local],
      createOptions: { place: 'hub' },
      blockedReason: null,
    });
    expect(sections[1]).toMatchObject({
      sessions: [own],
      createOptions: { place: 'local', agentId: 'dev' },
      blockedReason: null,
    });
  });

  it("keeps this computer's copies of Hub sessions out of Local", () => {
    const own = { id: 'own' };
    const runnerRow = { id: 'runner', hub_runner_session: true };
    const linked = sessionRunSections({
      clientMachineId: 'mac',
      sessions: [cloud],
      runners: [machine],
      linkedDesktop: true,
      localAgent: { agentId: 'dev', sessions: [own, runnerRow] },
    });
    expect(linked.find((s) => s.key === 'local')?.sessions).toEqual([own]);
    const localOnly = sessionRunSections({
      sessions: [own, runnerRow],
      localOnly: true,
      linkedDesktop: true,
    });
    expect(localOnly[0].sessions).toEqual([own]);
  });

  it('gives a linked local agent with no Hub counterpart only a Local section', () => {
    const sections = sessionRunSections({
      localOnly: true,
      linkedDesktop: true,
      sessions: [cloud],
    });
    expect(sections).toHaveLength(1);
    expect(sections[0].createOptions).toEqual({ place: 'local' });
  });

  it('blocks Hub places with the offline message while Local stays open', () => {
    const reason = hubUnavailableReason('offline', 'hub.example.com');
    const sections = sessionRunSections({
      clientMachineId: 'mac',
      runners: [machine],
      linkedDesktop: true,
      localAgent: { agentId: 'dev', sessions: [] },
      hubUnavailable: reason,
    });
    expect(reason).toBe(
      'hub.example.com is unreachable. This project is offline until it answers.',
    );
    expect(sections.map((s) => s.blockedReason)).toEqual([reason, null]);
  });

  it('adds no Local section and keeps Cloud on web, mobile and unlinked rows', () => {
    const sections = sessionRunSections({
      sessions: [cloud],
      runners: [machine],
      localAgent: { agentId: 'dev', sessions: [] },
      hubUnavailable: 'offline',
    });
    expect(sections.map((s) => s.label)).toEqual(['Cloud', 'Ryan Mac']);
    expect(sections[0]).toMatchObject({ createOptions: {}, blockedReason: null });
  });

  it('defaults to the Hub unless it is offline or signed out', () => {
    expect(defaultSessionPlace('ok')).toBe('hub');
    expect(defaultSessionPlace('unknown')).toBe('hub');
    expect(defaultSessionPlace(null)).toBe('hub');
    expect(defaultSessionPlace('offline')).toBe('local');
    expect(defaultSessionPlace('signed_out')).toBe('local');
    expect(hubUnavailableReason('ok', 'h')).toBeNull();
    expect(hubUnavailableReason('signed_out', 'h')).toBe(
      'Signed out of h. Sign in again to use this project.',
    );
  });

  it('pairs each Hub agent with its local agent and keeps unmatched local agents', () => {
    const hubDev = { id: 'hub~0123456789ab~dev' };
    const hubQa = { id: 'hub~0123456789ab~qa' };
    const dev = { id: 'dev', local: true };
    const extra = { id: 'scratch', local: true };
    expect(hubAgentBaseId(hubDev.id)).toBe('dev');
    expect(hubAgentBaseId('dev')).toBeNull();
    expect(pairLinkedAgents([hubDev, hubQa, dev, extra])).toEqual([
      { agent: hubDev, localAgent: dev },
      { agent: hubQa, localAgent: null },
      { agent: extra, localAgent: null },
    ]);
  });

  it("pairs a local dev agent whose id differs from the Hub dev agent's", () => {
    const hubDev = { id: 'hub~0123456789ab~acme-app-dev', role: 'dev' };
    const hubQa = { id: 'hub~0123456789ab~acme-app-qa', role: 'qa' };
    const dev = { id: 'acmeapp-dev', local: true, role: 'dev' };
    expect(pairLinkedAgents([hubDev, hubQa, dev])).toEqual([
      { agent: hubDev, localAgent: dev },
      { agent: hubQa, localAgent: null },
    ]);
    expect(linkedAgentPairs([hubDev, hubQa, dev])).toEqual(new Map([[hubDev.id, dev.id]]));
  });

  it('prefers an exact id match and pairs by role only one dev with one dev', () => {
    const hubA = { id: 'hub~0123456789ab~a-dev', role: 'dev' };
    const hubB = { id: 'hub~0123456789ab~b-dev', role: 'dev' };
    const a = { id: 'a-dev', local: true, role: 'dev' };
    const other = { id: 'other-dev', local: true, role: 'dev' };
    // a-dev matches exactly, so other-dev pairs with the one Hub dev left.
    expect(linkedAgentPairs([hubA, hubB, a, other])).toEqual(
      new Map([
        [hubA.id, a.id],
        [hubB.id, other.id],
      ]),
    );
    // Two unmatched Hub devs: no guess.
    expect(linkedAgentPairs([hubA, hubB, other])).toEqual(new Map());
  });

  it('pairs the same way from the full agent list as from the sidebar rows', () => {
    const hubDev = { id: 'hub~0123456789ab~acme-app-dev', role: 'dev' };
    const hubOld = { id: 'hub~0123456789ab~acme-old-dev', role: 'dev', active: false };
    const dev = { id: 'acmeapp-dev', local: true, role: 'dev' };
    const all = [hubDev, hubOld, dev];
    const shown = [hubDev, dev];
    expect(linkedAgentPairs(all)).toEqual(new Map([[hubDev.id, dev.id]]));
    expect(linkedAgentPairs(all)).toEqual(linkedAgentPairs(shown));
    expect(pairLinkedAgents(shown)).toEqual([{ agent: hubDev, localAgent: dev }]);
  });
});

describe('sectionRowsFor', () => {
  const hubRow = { id: 's1', name: 'Fix login', runner_kind: 'desktop', runner_machine_id: 'm1' };
  const runnerCopy = { id: 's1', name: 'Cloud session', hub_runner_session: true };
  const localRow = { id: 'l1', name: 'Local work' };

  it('draws a session in both lists once, as the Hub row, in a machine section', () => {
    const rows = sectionRowsFor({
      section: { key: 'machine:m1', sessions: [{ id: 's1' }] },
      hubRows: [hubRow],
      localRows: [runnerCopy, localRow],
    });
    expect(rows).toEqual([hubRow]);
  });

  it('drops a repeated id in the Hub section', () => {
    const rows = sectionRowsFor({
      section: { key: 'cloud', sessions: [{ id: 's1' }] },
      hubRows: [hubRow, { ...hubRow, name: 'dup' }],
      localRows: [],
    });
    expect(rows).toEqual([hubRow]);
  });

  it('reads only local rows for Local', () => {
    const rows = sectionRowsFor({
      section: { key: 'local', sessions: [{ id: 'l1' }, { id: 's1' }] },
      hubRows: [hubRow],
      localRows: [localRow],
    });
    expect(rows).toEqual([localRow]);
  });
});
