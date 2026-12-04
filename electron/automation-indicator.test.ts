import { describe, expect, it } from 'vitest';
import type { AutomatedTurn } from './automated-turns.js';
import {
  createAutomationIndicator,
  createBannerSubscribers,
  type TrayLike,
} from './automation-indicator.js';

const HUB = 'https://hub.example.com';

function turn(overrides: Partial<AutomatedTurn> = {}): AutomatedTurn {
  return {
    hubUrl: HUB,
    turnId: 't1',
    sessionId: 's1',
    sessionName: 'Fix login',
    remoteProjectId: 'proj',
    agentId: 'dev',
    source: 'poller',
    startedAt: 0,
    stopping: false,
    ...overrides,
  };
}

function setup(opts: { useBanner?: boolean; trayless?: boolean } = {}) {
  let turns: AutomatedTurn[] = [];
  const trays: Array<TrayLike & { destroyed: boolean; tooltip: string; menu: unknown }> = [];
  const timers: Array<() => void> = [];
  const cleared: unknown[] = [];
  const appMenus: unknown[] = [];
  const banners: Array<string | null> = [];
  const pushes: Array<[string, unknown]> = [];
  let open: string[] = [];
  const indicator = createAutomationIndicator({
    turns: () => turns,
    hubs: () => [{ url: HUB, localSessions: true, automatedTurns: true }],
    now: () => 60_000,
    createTray: () => {
      if (opts.trayless) return null;
      const tray = {
        destroyed: false,
        tooltip: '',
        menu: null as unknown,
        setToolTip(t: string) {
          tray.tooltip = t;
        },
        setContextMenu(m: unknown) {
          tray.menu = m;
        },
        destroy() {
          tray.destroyed = true;
        },
      };
      trays.push(tray);
      return tray;
    },
    buildMenu: (entries) => ({ entries }),
    setAppMenuEntries: (entries) => appMenus.push(entries),
    useBanner: opts.useBanner,
    showBanner: (text) => banners.push(text),
    codeModeSessions: () => open,
    pushToCodeMode: (sessionId, state) => pushes.push([sessionId, state]),
    setInterval: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearInterval: (h) => cleared.push(h),
  });
  return {
    indicator,
    trays,
    timers,
    cleared,
    appMenus,
    banners,
    pushes,
    setTurns: (t: AutomatedTurn[]) => {
      turns = t;
    },
    setOpen: (s: string[]) => {
      open = s;
    },
  };
}

describe('automation indicator', () => {
  it('shows a tray item only while automated turns run', () => {
    const t = setup();
    t.indicator.refresh();
    expect(t.trays).toHaveLength(0);
    expect(t.appMenus).toHaveLength(1);

    t.setTurns([turn()]);
    t.indicator.refresh();
    expect(t.trays).toHaveLength(1);
    expect(t.trays[0].tooltip).toBe(
      'Automated turn running on this computer: Fix login (Poller, hub.example.com)',
    );
    expect(t.timers).toHaveLength(1);

    // Several concurrent turns share one tray item.
    t.setTurns([
      turn(),
      turn({ turnId: 't2', sessionId: 's2', sessionName: null, source: 'epic-manager' }),
    ]);
    t.indicator.refresh();
    expect(t.trays).toHaveLength(1);
    expect(t.trays[0].tooltip).toBe('2 automated turns running on this computer');
    const menu = t.trays[0].menu as { entries: Array<{ label?: string }> };
    expect(menu.entries.slice(0, 2).map((e) => e.label)).toEqual([
      'Fix login (Poller)',
      'Session s2 (Epic manager)',
    ]);

    t.setTurns([]);
    t.indicator.refresh();
    expect(t.trays[0].destroyed).toBe(true);
    expect(t.cleared).toEqual([1]);
  });

  it('falls back to the banner on Linux, and copes with no tray', () => {
    const t = setup({ useBanner: true, trayless: true });
    t.setTurns([turn()]);
    t.indicator.refresh();
    t.indicator.refresh();
    expect(t.banners).toEqual([
      'Automated turn running on this computer: Fix login (Poller, hub.example.com). Stop it from the Automation menu.',
    ]);
    t.setTurns([]);
    t.indicator.refresh();
    expect(t.banners.at(-1)).toBeNull();
  });

  it('pushes changes to open Code mode windows and replays on reconnect', () => {
    const t = setup();
    t.setOpen(['s1', 's9']);
    t.setTurns([turn({ startedAt: 5 })]);
    t.indicator.refresh();
    expect(t.pushes).toEqual([['s1', { source: 'Poller', startedAt: 5, stopping: false }]]);

    t.indicator.refresh();
    expect(t.pushes).toHaveLength(1);

    t.setTurns([turn({ startedAt: 5, stopping: true })]);
    t.indicator.refresh();
    expect(t.pushes.at(-1)).toEqual(['s1', { source: 'Poller', startedAt: 5, stopping: true }]);

    t.indicator.replay('s9');
    expect(t.pushes.at(-1)).toEqual(['s9', null]);

    t.setTurns([]);
    t.indicator.refresh();
    expect(t.pushes.at(-1)).toEqual(['s1', null]);
  });
});

describe('automation banner windows', () => {
  function windowStub() {
    const got: Array<string | null> = [];
    let destroyed = false;
    return {
      got,
      destroy: () => (destroyed = true),
      isDestroyed: () => destroyed,
      send: (_channel: string, text: string | null) => got.push(text),
    };
  }

  it('clears the banner in a settings window opened during a turn when the turn ends', () => {
    let turns: AutomatedTurn[] = [];
    const windows = createBannerSubscribers('automation:banner');
    const indicator = createAutomationIndicator({
      turns: () => turns,
      hubs: () => [{ url: HUB, localSessions: true, automatedTurns: true }],
      now: () => 60_000,
      createTray: () => null,
      buildMenu: (entries) => entries,
      setAppMenuEntries: () => {},
      useBanner: true,
      showBanner: (text) => windows.broadcast(text),
      setInterval: () => 1,
      clearInterval: () => {},
    });
    // The preload's sendSync: subscribe and read the current text.
    const open = (win: ReturnType<typeof windowStub>) => {
      windows.add(win);
      return indicator.bannerText();
    };

    const main = windowStub();
    expect(open(main)).toBeNull();
    turns = [turn()];
    indicator.refresh();
    expect(main.got.at(-1)).toMatch(/Stop it from the Automation menu/);

    const settings = windowStub();
    expect(open(settings)).toMatch(/Stop it from the Automation menu/);

    turns = [];
    indicator.refresh();
    expect(main.got.at(-1)).toBeNull();
    expect(settings.got).toEqual([null]);
  });

  it('drops closed windows', () => {
    const windows = createBannerSubscribers('automation:banner');
    const a = windowStub();
    const b = windowStub();
    windows.add(a);
    windows.add(b);
    b.destroy();
    windows.broadcast('x');
    expect(a.got).toEqual(['x']);
    expect(b.got).toEqual([]);
    expect(windows.size()).toBe(1);
  });
});
