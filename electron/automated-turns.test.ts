import { describe, expect, it, vi } from 'vitest';
import { DESKTOP_TURN_SOURCE_KINDS } from '../shared/utils/desktopRunnerProtocol.js';
import {
  automatedTurnSourceLabel,
  automationMenuModel,
  automationSummary,
  createAutomatedTurnTracker,
  formatElapsed,
  hubSessionUrl,
  type AutomatedTurn,
} from './automated-turns.js';

const HUB = 'https://hub.example.com';

function turn(overrides: Partial<AutomatedTurn> = {}): AutomatedTurn {
  return {
    hubUrl: HUB,
    turnId: 't1',
    sessionId: 'session-abcdef12',
    sessionName: 'Fix login',
    remoteProjectId: 'proj',
    agentId: 'dev',
    source: 'poller',
    startedAt: 0,
    stopping: false,
    ...overrides,
  };
}

describe('automatedTurnSourceLabel', () => {
  it('names every source in plain words', () => {
    expect(DESKTOP_TURN_SOURCE_KINDS.map(automatedTurnSourceLabel)).toEqual([
      'Session mode',
      'Poller',
      'Epic manager',
      'Epic phase',
      'Finalize fix',
      'Review',
      'Hub assistant',
      'Approval answer',
    ]);
    expect(automatedTurnSourceLabel('something-new')).toBe('Automation');
  });
});

describe('automated turn tracker', () => {
  it('tracks start, stop, end and Hub close, oldest first', () => {
    let now = 10;
    const onChange = vi.fn();
    const tracker = createAutomatedTurnTracker({ now: () => now, onChange });
    tracker.start({ ...turn({ turnId: 'a', sessionId: 's1' }) });
    now = 20;
    tracker.start({ ...turn({ turnId: 'b', sessionId: 's2', hubUrl: 'https://other.example' }) });
    now = 30;
    tracker.start({ ...turn({ turnId: 'c', sessionId: 's1' }) });
    expect(tracker.list().map((t) => [t.turnId, t.startedAt])).toEqual([
      ['a', 10],
      ['b', 20],
      ['c', 30],
    ]);
    expect(tracker.forSession('s1')?.turnId).toBe('a');

    expect(tracker.setStopping(HUB, 'a', true)).toMatchObject({ stopping: true });
    expect(tracker.get(HUB, 'a')?.stopping).toBe(true);
    expect(tracker.setStopping(HUB, 'missing', true)).toBeNull();
    expect(tracker.setStopping(HUB, 'c', false)).toMatchObject({ stopping: false });

    expect(tracker.end(HUB, 'a')).toBe(true);
    expect(tracker.end(HUB, 'a')).toBe(false);
    tracker.hubClosed(HUB);
    expect(tracker.list().map((t) => t.turnId)).toEqual(['b']);
    // start x3, stopping, end, hub close
    expect(onChange).toHaveBeenCalledTimes(6);
  });
});

describe('formatting', () => {
  it('formats elapsed time', () => {
    expect(formatElapsed(10_000)).toBe('less than a minute');
    expect(formatElapsed(5 * 60_000)).toBe('5 min');
    expect(formatElapsed(80 * 60_000)).toBe('1 h 20 min');
    expect(formatElapsed(120 * 60_000)).toBe('2 h');
  });

  it('links to the session chat on its Hub', () => {
    expect(hubSessionUrl(turn({ hubUrl: 'https://hub.example.com/base/' }))).toBe(
      'https://hub.example.com/base/#/chat?project=proj&session=session-abcdef12&agent=dev',
    );
  });

  it('summarizes one or several turns', () => {
    expect(automationSummary([])).toBeNull();
    expect(automationSummary([turn()])).toBe(
      'Automated turn running on this computer: Fix login (Poller, hub.example.com)',
    );
    expect(automationSummary([turn(), turn({ turnId: 't2', sessionName: null })])).toBe(
      '2 automated turns running on this computer',
    );
  });
});

describe('automationMenuModel', () => {
  const hubs = [
    { url: HUB, localSessions: true, automatedTurns: true },
    { url: 'https://quiet.example.com', localSessions: false, automatedTurns: true },
  ];

  it('lists each turn with what started it, elapsed time, Open session and Stop', () => {
    const menu = automationMenuModel({
      turns: [
        turn({ startedAt: 0 }),
        turn({ turnId: 't2', sessionName: null, source: 'reviewer' }),
      ],
      hubs,
      now: 3 * 60_000,
    });
    expect(menu[0]).toEqual({
      label: 'Fix login (Poller)',
      submenu: [
        { label: 'Poller on hub.example.com, running 3 min', enabled: false },
        { label: 'Open session', action: { kind: 'open', hubUrl: HUB, turnId: 't1' } },
        { label: 'Stop', action: { kind: 'stop', hubUrl: HUB, turnId: 't1' } },
      ],
    });
    expect(menu[1].label).toBe('Session session- (Review)');
    // Only Hubs that may run local sessions get a switch.
    expect(menu.filter((e) => e.action?.kind === 'set-automated')).toEqual([
      {
        label: 'Turn off automated turns for hub.example.com',
        action: { kind: 'set-automated', hubUrl: HUB, allowed: false },
      },
    ]);
    expect(menu.at(-1)).toEqual({
      label: 'Remote Hubs settings',
      action: { kind: 'open-settings' },
    });
  });

  it('shows Stopping instead of Stop once pressed', () => {
    const [entry] = automationMenuModel({ turns: [turn({ stopping: true })], hubs, now: 0 });
    expect(entry.submenu?.[2]).toEqual({ label: 'Stopping', enabled: false });
  });

  it('says a running turn finishes when its Hub was switched off', () => {
    const menu = automationMenuModel({
      turns: [turn()],
      hubs: [{ url: HUB, localSessions: true, automatedTurns: false }],
      now: 0,
    });
    expect(menu.map((e) => e.label)).toContain('Turn on automated turns for hub.example.com');
    expect(menu.map((e) => e.label)).toContain(
      'Automated turns are off for hub.example.com. Running turns finish unless you stop them.',
    );
  });

  it('says nothing runs when the list is empty', () => {
    const menu = automationMenuModel({ turns: [], hubs: [], now: 0 });
    expect(menu[0]).toEqual({ label: 'No automated turns running', enabled: false });
  });
});
