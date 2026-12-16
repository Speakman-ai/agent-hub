import { describe, expect, it } from 'vitest';
import {
  linkedForwardAgents,
  linkedForwardStart,
  sessionForwardRunner,
  sessionForwardTargetLabel,
  sessionForwardTargetText,
  sessionForwardTargets,
} from './sessionForwardTarget';

describe('sessionForwardTargets', () => {
  it('offers Cloud only outside the desktop app or before the project is linked', () => {
    const cloudOnly = { options: ['cloud'], defaultTarget: 'cloud' };
    expect(
      sessionForwardTargets({ machineId: null, projectLinked: null, sourceMachineId: null }),
    ).toEqual(cloudOnly);
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: false, sourceMachineId: 'mac-1' }),
    ).toEqual(cloudOnly);
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: null, sourceMachineId: null }),
    ).toEqual(cloudOnly);
  });

  it('defaults to where the forwarding session runs', () => {
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: 'mac-1' }),
    ).toEqual({ options: ['this-computer', 'cloud'], defaultTarget: 'this-computer' });
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: null }),
    ).toEqual({ options: ['this-computer', 'cloud'], defaultTarget: 'cloud' });
    // A session on another machine: this one is not where it runs.
    expect(
      sessionForwardTargets({ machineId: 'mac-1', projectLinked: true, sourceMachineId: 'mac-2' })
        .defaultTarget,
    ).toBe('cloud');
  });

  it("keeps an epic card's worker in the cloud", () => {
    expect(
      sessionForwardTargets({
        machineId: 'mac-1',
        projectLinked: true,
        sourceMachineId: 'mac-1',
        cardId: 'card-1',
      }),
    ).toEqual({ options: ['cloud'], defaultTarget: 'cloud' });
  });

  it('builds the dispatch runner only for this computer', () => {
    expect(sessionForwardRunner('this-computer', 'mac-1')).toEqual({
      kind: 'desktop',
      machineId: 'mac-1',
    });
    expect(sessionForwardRunner('cloud', 'mac-1')).toBeUndefined();
    expect(sessionForwardRunner('this-computer', null)).toBeUndefined();
  });
});

describe('sessionForwardTargetText', () => {
  it("says an epic card's worker runs where the epic says", () => {
    expect(sessionForwardTargetText('cloud', null)).toBe('Cloud');
    expect(sessionForwardTargetText('cloud', 'card-7')).toBe("The epic's run target");
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'cloud' })).toBe(
      "Cloud (epic's target)",
    );
    expect(
      sessionForwardTargetText('cloud', 'card-7', {
        kind: 'desktop',
        machineId: 'mac-1',
        machineName: 'Ana Mac',
      }),
    ).toBe("Ana Mac (epic's target)");
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'local' })).toBe(
      "This computer (epic's target)",
    );
  });
});

describe('sessionForwardTargetLabel', () => {
  it('names the default target Cloud on a Hub', () => {
    expect(sessionForwardTargetLabel('cloud')).toBe('Cloud');
    expect(sessionForwardTargetLabel('cloud', false)).toBe('Cloud');
    expect(sessionForwardTargetLabel('this-computer', false)).toBe('This computer');
    expect(sessionForwardTargetText('cloud', null, null, false)).toBe('Cloud');
  });

  it("names it This computer on the desktop app's local server", () => {
    expect(sessionForwardTargetLabel('cloud', true)).toBe('This computer');
    expect(sessionForwardTargetText('cloud', null, null, true)).toBe('This computer');
  });

  it("keeps an epic card's target text on the local server", () => {
    expect(sessionForwardTargetText('cloud', 'card-7', { kind: 'local' }, true)).toBe(
      "This computer (epic's target)",
    );
    expect(sessionForwardTargetText('cloud', 'card-7', null, true)).toBe("The epic's run target");
  });
});

describe('linked desktop project (Hub and This computer)', () => {
  const HUB_DEV = 'hub~0123456789ab~dev';
  const agents = [
    { id: HUB_DEV, local: false },
    { id: 'dev', local: true },
    { id: 'hub~0123456789ab~qa', local: false },
  ];
  const none = { machineId: null, projectLinked: null, sourceMachineId: null };

  it('pairs a Hub agent with the local agent of the same id, either way round', () => {
    expect(linkedForwardAgents(HUB_DEV, agents)).toEqual({
      hubAgentId: HUB_DEV,
      localAgentId: 'dev',
    });
    expect(linkedForwardAgents('dev', agents)).toEqual({
      hubAgentId: HUB_DEV,
      localAgentId: 'dev',
    });
    expect(linkedForwardAgents('hub~0123456789ab~qa', agents)).toEqual({
      hubAgentId: 'hub~0123456789ab~qa',
      localAgentId: null,
    });
  });

  it('offers both places, starting beside the chat the card was pressed in', () => {
    const both = { hubAgentId: HUB_DEV, localAgentId: 'dev' };
    const here = { ...none, machineId: 'mac-1' };
    expect(sessionForwardTargets({ ...here, linked: { ...both, sourcePlace: 'hub' } })).toEqual({
      options: ['cloud', 'this-computer'],
      defaultTarget: 'cloud',
    });
    // A Local chat offers the Hub too, starting on this computer by default.
    expect(sessionForwardTargets({ ...here, linked: { ...both, sourcePlace: 'local' } })).toEqual({
      options: ['this-computer', 'cloud'],
      defaultTarget: 'this-computer',
    });
  });

  it('offers This computer from a Hub chat only where this machine can run it', () => {
    expect(
      sessionForwardTargets({
        ...none,
        linked: { hubAgentId: HUB_DEV, localAgentId: 'dev', sourcePlace: 'hub' },
      }),
    ).toEqual({ options: ['cloud'], defaultTarget: 'cloud' });
  });

  it("starts each place through the chat's own server", () => {
    const fromHub = { hubAgentId: HUB_DEV, localAgentId: 'dev', sourcePlace: 'hub' as const };
    const fromLocal = { ...fromHub, sourcePlace: 'local' as const };
    // A Hub chat: the Hub starts both, This computer as a Hub session this machine runs.
    expect(linkedForwardStart(fromHub, 'cloud', 'mac-1')).toEqual({ agentId: HUB_DEV });
    expect(linkedForwardStart(fromHub, 'this-computer', 'mac-1')).toEqual({
      agentId: HUB_DEV,
      runner: { kind: 'desktop', machineId: 'mac-1' },
    });
    // A Local chat: the local agent here, the Hub agent on the Hub.
    expect(linkedForwardStart(fromLocal, 'this-computer', 'mac-1')).toEqual({ agentId: 'dev' });
    expect(linkedForwardStart(fromLocal, 'cloud', 'mac-1')).toEqual({ agentId: HUB_DEV });
    expect(linkedForwardStart({ ...fromLocal, hubAgentId: null }, 'cloud', 'mac-1')).toBeNull();
    expect(linkedForwardStart(fromHub, 'this-computer', null)).toBeNull();
  });

  it('pairs a Hub dev with a differently named local dev, as the sidebar does', () => {
    const HUB = 'hub~0123456789ab~agent-hub-dev';
    const older = [
      { id: HUB, local: false, role: 'dev' },
      { id: 'my-folder-dev', local: true, role: 'dev' },
    ];
    expect(linkedForwardAgents(HUB, older)).toEqual({
      hubAgentId: HUB,
      localAgentId: 'my-folder-dev',
    });
    expect(linkedForwardAgents('my-folder-dev', older)).toEqual({
      hubAgentId: HUB,
      localAgentId: 'my-folder-dev',
    });
    // A Local chat's card for that Hub agent starts the paired local dev here.
    const linked = { ...linkedForwardAgents(HUB, older), sourcePlace: 'local' as const };
    expect(sessionForwardTargets({ ...none, machineId: 'mac-1', linked })).toEqual({
      options: ['this-computer', 'cloud'],
      defaultTarget: 'this-computer',
    });
    expect(linkedForwardStart(linked, 'this-computer', 'mac-1')).toEqual({
      agentId: 'my-folder-dev',
    });
  });

  it("offers no place, with a reason, when the card's agent can start nowhere", () => {
    // A Local chat's card for a Hub agent with no local pair (the Hub QA agent) starts on the Hub.
    const choice = sessionForwardTargets({
      ...none,
      machineId: 'mac-1',
      linked: { hubAgentId: 'hub~0123456789ab~qa', localAgentId: null, sourcePlace: 'local' },
    });
    expect(choice).toEqual({ options: ['cloud'], defaultTarget: 'cloud' });
    const nowhere = sessionForwardTargets({
      ...none,
      machineId: 'mac-1',
      linked: { hubAgentId: null, localAgentId: null, sourcePlace: 'local' },
    });
    expect(nowhere.options).toEqual([]);
    expect(nowhere.unavailable).toBeTruthy();
    // A Hub chat whose card names no Hub agent.
    const fromHub = sessionForwardTargets({
      ...none,
      machineId: 'mac-1',
      linked: { hubAgentId: null, localAgentId: 'dev', sourcePlace: 'hub' },
    });
    expect(fromHub.options).toEqual([]);
    expect(fromHub.unavailable).toBeTruthy();
  });

  it('offers only the place that has the agent', () => {
    expect(
      sessionForwardTargets({
        ...none,
        machineId: 'mac-1',
        linked: { hubAgentId: null, localAgentId: 'dev', sourcePlace: 'local' },
      }),
    ).toEqual({ options: ['this-computer'], defaultTarget: 'this-computer' });
  });

  it("leaves an epic card's worker to the epic's target", () => {
    expect(
      sessionForwardTargets({
        ...none,
        cardId: 'card-7',
        linked: { hubAgentId: HUB_DEV, localAgentId: 'dev', sourcePlace: 'local' },
      }),
    ).toEqual({ options: ['cloud'], defaultTarget: 'cloud' });
  });

  it('names the places as the sidebar does', () => {
    expect(sessionForwardTargetLabel('cloud', true, true)).toBe('Hub');
    expect(sessionForwardTargetLabel('this-computer', true, true)).toBe('This computer');
    expect(sessionForwardTargetText('cloud', null, null, true, true)).toBe('Hub');
  });
});
