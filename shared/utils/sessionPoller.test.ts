import { describe, expect, it } from 'vitest';
import {
  activeSessionPollers,
  mergeSessionPoller,
  EMPTY_POLLER_BANNER,
  pollerBannerReducer,
  pollerBannerSummary,
  expectedPollerRuns,
  extractPollerBlocks,
  checkPollerForm,
  isPollerReminderRun,
  isUnboundedPoller,
  parsePollerDuration,
  formatPollerMinutes,
  parsePollerEnvelope,
  parsePollerUntil,
  parsePollerAnchor,
  planPollerSchedule,
  pollerStartDurationMinutes,
  shouldReconcilePoller,
  type SessionPoller,
  pollerMachineLine,
  pollerSkipLine,
  detectPollerBlocked,
  pollerPausedLine,
} from './sessionPoller';
import { stripAssistantControlBlocks } from './stripAssistantControlBlocks';

const poller = (): SessionPoller => ({
  id: 'a',
  sessionId: 's',
  pollerId: 'p',
  task: 't',
  intervalMinutes: 30,
  durationMinutes: 120,
  notifyEachRun: false,
  notifyOnComplete: true,
  status: 'active',
  runCount: 1,
  startedAt: '2026-11-11T15:00:00.000Z',
  endsAt: '2026-11-11T17:00:00.000Z',
  nextRunAt: '2026-11-11T15:30:00.000Z',
  lastRunAt: null,
  finishedAt: null,
});

const fence = (body: string) => '```agenthub:poller\n' + body + '\n```';

describe('extractPollerBlocks', () => {
  it('pulls a poller block out of prose and keeps the rest', () => {
    const text = `Setting that up.\n\n${fence(
      JSON.stringify({
        pollerId: 'dev-tickets',
        task: 'Check dev for new tickets',
        intervalMinutes: 30,
        durationMinutes: 120,
        notifyEachRun: true,
      }),
    )}\n\nClick Start when ready.`;
    const { strippedText, pollers } = extractPollerBlocks(text);
    expect(strippedText).toBe('Setting that up.\n\nClick Start when ready.');
    expect(pollers).toEqual([
      {
        pollerId: 'dev-tickets',
        task: 'Check dev for new tickets',
        intervalMinutes: 30,
        durationMinutes: 120,
        until: null,
        notifyEachRun: true,
        notifyOnComplete: true,
      },
    ]);
  });

  it('leaves malformed blocks in place', () => {
    const text = fence('{not json');
    expect(extractPollerBlocks(text)).toEqual({ strippedText: text, pollers: [] });
    expect(extractPollerBlocks(fence('{"intervalMinutes":5}')).pollers).toEqual([]);
  });
});

describe('parsePollerEnvelope', () => {
  it('drops out-of-range minutes so the card asks instead', () => {
    const p = parsePollerEnvelope(
      JSON.stringify({ task: 't', intervalMinutes: 0, durationMinutes: -5 }),
    );
    expect(p?.intervalMinutes).toBeNull();
    expect(p?.durationMinutes).toBeNull();
  });

  it('accepts numeric strings and mints an id when missing', () => {
    const p = parsePollerEnvelope(JSON.stringify({ task: 't', intervalMinutes: '15' }));
    expect(p?.intervalMinutes).toBe(15);
    expect(p?.pollerId).toMatch(/^poller-/);
    expect(p?.notifyOnComplete).toBe(true);
    expect(p?.notifyEachRun).toBe(false);
  });

  it('ignores an until it cannot read', () => {
    expect(parsePollerEnvelope(JSON.stringify({ task: 't', until: 'soonish' }))?.until).toBeNull();
  });
});

describe('parsePollerUntil', () => {
  // 2026-11-10 14:20 local time.
  const now = new Date(2026, 10, 10, 14, 20);

  it('resolves "tomorrow 09:00" to 9am the next local day', () => {
    expect(parsePollerUntil('tomorrow 09:00', now)).toEqual(new Date(2026, 10, 11, 9, 0));
    expect(parsePollerUntil('tomorrow at 9am', now)).toEqual(new Date(2026, 10, 11, 9, 0));
  });

  it('reads a bare time as its next occurrence', () => {
    expect(parsePollerUntil('17:00', now)).toEqual(new Date(2026, 10, 10, 17, 0));
    expect(parsePollerUntil('09:00', now)).toEqual(new Date(2026, 10, 11, 9, 0));
    expect(parsePollerUntil('today 6pm', now)).toEqual(new Date(2026, 10, 10, 18, 0));
    expect(parsePollerUntil('12am', now)).toEqual(new Date(2026, 10, 11, 0, 0));
  });

  it('reads offset-less ISO as local time and offset ISO as absolute', () => {
    expect(parsePollerUntil('2026-11-11T09:00', now)).toEqual(new Date(2026, 10, 11, 9, 0));
    expect(parsePollerUntil('2026-11-11T09:00:00Z', now)?.toISOString()).toBe(
      '2026-11-11T09:00:00.000Z',
    );
  });

  it('rejects ambiguous or invalid values', () => {
    expect(parsePollerUntil('9', now)).toBeNull();
    expect(parsePollerUntil('25:00', now)).toBeNull();
    expect(parsePollerUntil('13pm', now)).toBeNull();
    expect(parsePollerUntil('next week', now)).toBeNull();
  });
});

describe('planPollerSchedule', () => {
  // Proposed Tuesday 14:20 local.
  const anchor = new Date(2026, 10, 10, 14, 20);
  const base = {
    pollerId: 'p',
    task: 't',
    intervalMinutes: 30,
    durationMinutes: 60,
    until: null,
    notifyEachRun: false,
    notifyOnComplete: true,
  };
  const tomorrow9 = { ...base, durationMinutes: null, until: 'tomorrow 09:00' };

  it('uses until over a stated duration', () => {
    const plan = planPollerSchedule(tomorrow9, { anchor, now: anchor });
    expect(plan.deadline).toEqual(new Date(2026, 10, 11, 9, 0));
    expect(plan.initialDurationMinutes).toBe(1120);
    expect(plan.deadlinePassed).toBe(false);
  });

  it('keeps "tomorrow" relative to the proposal when reopened after midnight', () => {
    // Reopened Wednesday 01:00: still Wednesday 09:00, not Thursday.
    const plan = planPollerSchedule(tomorrow9, {
      anchor,
      now: new Date(2026, 10, 11, 1, 0),
    });
    expect(plan.deadline).toEqual(new Date(2026, 10, 11, 9, 0));
    expect(plan.initialDurationMinutes).toBe(480);
  });

  it('reports a deadline already past on reopen instead of rolling it forward', () => {
    for (const until of ['tomorrow 09:00', '09:00']) {
      const plan = planPollerSchedule(
        { ...tomorrow9, until },
        { anchor, now: new Date(2026, 10, 11, 10, 0) },
      );
      expect(plan.deadline).toEqual(new Date(2026, 10, 11, 9, 0));
      expect(plan.deadlinePassed).toBe(true);
      expect(plan.initialDurationMinutes).toBeNull();
    }
  });

  it('falls back to durationMinutes without until', () => {
    expect(planPollerSchedule(base, { anchor, now: anchor })).toEqual({
      deadline: null,
      deadlinePassed: false,
      initialDurationMinutes: 60,
    });
  });
});

describe('parsePollerAnchor', () => {
  it('reads SQLite timestamps as UTC', () => {
    expect(parsePollerAnchor('2026-11-10 22:10:45')?.toISOString()).toBe(
      '2026-11-10T22:10:45.000Z',
    );
    expect(parsePollerAnchor('2026-11-10T22:10:45.123Z')?.toISOString()).toBe(
      '2026-11-10T22:10:45.123Z',
    );
  });

  it('returns null for missing or invalid values', () => {
    expect(parsePollerAnchor(undefined)).toBeNull();
    expect(parsePollerAnchor('')).toBeNull();
    expect(parsePollerAnchor('not a date')).toBeNull();
  });
});

describe('shouldReconcilePoller', () => {
  it('keeps reconciling until the poller is finished', () => {
    const poller = { status: 'active' } as SessionPoller;
    expect(shouldReconcilePoller(null)).toBe(true);
    expect(shouldReconcilePoller(poller)).toBe(true);
    expect(shouldReconcilePoller({ ...poller, status: 'completed' })).toBe(false);
    expect(shouldReconcilePoller({ ...poller, status: 'cancelled' })).toBe(false);
  });
});

describe('helpers', () => {
  it('counts expected runs including the immediate one', () => {
    expect(expectedPollerRuns(30, 60)).toBe(2);
    expect(expectedPollerRuns(30, 45)).toBe(2);
    expect(expectedPollerRuns(30, 1120)).toBe(38);
  });

  it('has no expected run count for a poller that runs until stopped', () => {
    expect(expectedPollerRuns(30, 0)).toBeNull();
  });

  it('formats minutes compactly', () => {
    expect(formatPollerMinutes(30)).toBe('30 min');
    expect(formatPollerMinutes(90)).toBe('1h 30m');
    expect(formatPollerMinutes(1440)).toBe('1d');
    expect(formatPollerMinutes(1500)).toBe('1d 1h');
  });
});

describe('pollerStartDurationMinutes', () => {
  const mounted = new Date(2026, 10, 10, 14, 20);
  const proposal = {
    pollerId: 'p',
    task: 't',
    intervalMinutes: 30,
    durationMinutes: null,
    until: 'tomorrow 09:00',
    notifyEachRun: false,
    notifyOnComplete: true,
  };
  const { deadline } = planPollerSchedule(proposal, { anchor: mounted, now: mounted });

  it('recomputes the minutes left to the named deadline at Start', () => {
    expect(deadline).toEqual(new Date(2026, 10, 11, 9, 0));
    const later = new Date(2026, 10, 10, 15, 20);
    expect(
      pollerStartDurationMinutes({
        deadline,
        durationEdited: false,
        formMinutes: 1120,
        now: later,
      }),
    ).toBe(1060);
  });

  it('uses the typed duration once edited, or when there is no deadline', () => {
    const later = new Date(2026, 10, 10, 15, 20);
    expect(
      pollerStartDurationMinutes({ deadline, durationEdited: true, formMinutes: 90, now: later }),
    ).toBe(90);
    expect(
      pollerStartDurationMinutes({
        deadline: null,
        durationEdited: false,
        formMinutes: 45,
        now: later,
      }),
    ).toBe(45);
  });

  it('returns null once the deadline has passed', () => {
    expect(
      pollerStartDurationMinutes({
        deadline,
        durationEdited: false,
        formMinutes: 1120,
        now: new Date(2026, 10, 11, 9, 1),
      }),
    ).toBeNull();
  });
});

describe('session poller banner helpers', () => {
  const base = {
    id: 'a',
    sessionId: 's',
    pollerId: 'p',
    task: 't',
    intervalMinutes: 30,
    durationMinutes: 120,
    notifyEachRun: false,
    notifyOnComplete: true,
    status: 'active',
    runCount: 1,
    startedAt: '2026-11-11T15:00:00.000Z',
    endsAt: '2026-11-11T17:00:00.000Z',
    nextRunAt: '2026-11-11T15:30:00.000Z',
    lastRunAt: null,
    finishedAt: null,
  } as SessionPoller;

  it('keeps only active and paused pollers, soonest next check first', () => {
    const later = { ...base, id: 'b', nextRunAt: '2026-11-11T16:00:00.000Z' };
    const done = { ...base, id: 'c', status: 'cancelled' as const };
    expect(activeSessionPollers([later, done, base]).map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('replaces a poller by id when an update arrives', () => {
    const merged = mergeSessionPoller([base], { ...base, status: 'completed' });
    expect(merged).toHaveLength(1);
    expect(activeSessionPollers(merged)).toEqual([]);
  });

  describe('pollerBannerReducer', () => {
    const b = { ...base, id: 'b' };
    const cancelled = { ...base, status: 'cancelled' as const };
    const ids = (st: typeof EMPTY_POLLER_BANNER) =>
      activeSessionPollers(st.pollers).map((p) => p.id);
    const run = (...actions: Parameters<typeof pollerBannerReducer>[1][]) =>
      actions.reduce(pollerBannerReducer, EMPTY_POLLER_BANNER);

    it('a list requested before a push keeps the pushed row', () => {
      const st = run(
        { type: 'write', sessionId: 's', poller: base, stamp: 2 },
        { type: 'list', sessionId: 's', pollers: [], stamp: 1 },
      );
      expect(ids(st)).toEqual(['a']);
    });

    it('a list requested before a cancel does not revive the poller', () => {
      const st = run(
        { type: 'list', sessionId: 's', pollers: [base], stamp: 1 },
        { type: 'write', sessionId: 's', poller: cancelled, stamp: 3 },
        { type: 'list', sessionId: 's', pollers: [base], stamp: 2 },
      );
      expect(ids(st)).toEqual([]);
    });

    it('a list requested after a write replaces it', () => {
      const st = run(
        { type: 'write', sessionId: 's', poller: base, stamp: 1 },
        { type: 'list', sessionId: 's', pollers: [b], stamp: 2 },
      );
      expect(ids(st)).toEqual(['b']);
    });

    it('drops a list response older than the one already applied', () => {
      const st = run(
        { type: 'list', sessionId: 's', pollers: [b], stamp: 2 },
        { type: 'list', sessionId: 's', pollers: [], stamp: 1 },
      );
      expect(ids(st)).toEqual(['b']);
    });

    it('starts over when the session changes', () => {
      const st = run(
        { type: 'write', sessionId: 's', poller: base, stamp: 1 },
        { type: 'list', sessionId: 't', pollers: [], stamp: 2 },
      );
      expect(st.sessionId).toBe('t');
      expect(ids(st)).toEqual([]);
    });
  });

  it('sorts an unbounded poller with no next run without throwing', () => {
    const open = { ...base, id: 'u', durationMinutes: 0, endsAt: null, nextRunAt: null };
    expect(activeSessionPollers([open, base]).map((p) => p.id)).toEqual(['u', 'a']);
  });

  it('says an unbounded poller runs until stopped instead of an end time', () => {
    const now = new Date('2026-11-11T15:05:00.000Z');
    const summary = pollerBannerSummary({ ...base, durationMinutes: 0, endsAt: null }, now);
    expect(summary).toMatch(/^Every 30 min · 1 run so far · next check .+ · runs until stopped$/);
    expect(summary).not.toContain('ends');
  });

  it('summarises the schedule in one line', () => {
    const now = new Date('2026-11-11T15:05:00.000Z');
    expect(pollerBannerSummary(base, now)).toMatch(
      /^Every 30 min · 1 run so far · next check .+ · ends .+$/,
    );
  });
});

describe('run-until-stopped pollers', () => {
  it('parses durationMinutes 0 from a block but still rejects intervalMinutes 0', () => {
    const p = parsePollerEnvelope(
      JSON.stringify({ task: 't', intervalMinutes: 0, durationMinutes: 0 }),
    );
    expect(p?.durationMinutes).toBe(0);
    expect(p?.intervalMinutes).toBeNull();
  });

  it('parsePollerDuration accepts 0 and in-range minutes, rejects the rest', () => {
    expect(parsePollerDuration(0)).toBe(0);
    expect(parsePollerDuration('0')).toBe(0);
    expect(parsePollerDuration(45)).toBe(45);
    expect(parsePollerDuration(-1)).toBeNull();
    expect(parsePollerDuration(7 * 24 * 60 + 1)).toBeNull();
    expect(parsePollerDuration(null)).toBeNull();
  });

  it('the form accepts a 0 duration but not a 0 interval', () => {
    const ok = checkPollerForm({ task: 't', interval: '30', duration: '0' });
    expect(ok.durationMinutes).toBe(0);
    expect(ok.errors).toEqual({});
    const bad = checkPollerForm({ task: 't', interval: '0', duration: '0' });
    expect(bad.errors.interval).toBeDefined();
    expect(bad.errors.duration).toBeUndefined();
  });

  it('flags unbounded pollers and their reminder runs', () => {
    expect(isUnboundedPoller({ durationMinutes: 0 })).toBe(true);
    expect(isUnboundedPoller({ durationMinutes: 60 })).toBe(false);
    const runs = [0, 99, 100, 101, 199, 200, 201].filter((runCount) =>
      isPollerReminderRun({ durationMinutes: 0, runCount }),
    );
    expect(runs).toEqual([100, 200]);
    expect(isPollerReminderRun({ durationMinutes: 60, runCount: 100 })).toBe(false);
  });

  it('pre-fills a 0 duration from the block', () => {
    const p = parsePollerEnvelope(
      JSON.stringify({ task: 't', intervalMinutes: 30, durationMinutes: 0 }),
    )!;
    const plan = planPollerSchedule(p, { anchor: new Date(), now: new Date() });
    expect(plan.initialDurationMinutes).toBe(0);
  });
});

describe('pollerMachineLine', () => {
  const machine = (online: boolean) => ({ name: 'Ryan MacBook', online });

  it('is null for sessions the Hub runs', () => {
    expect(pollerMachineLine({ status: 'active' })).toBeNull();
    expect(pollerMachineLine({ status: 'active', machine: null })).toBeNull();
    expect(pollerMachineLine(null)).toBeNull();
  });

  it('names the machine, and says runs are skipped while it is offline', () => {
    expect(pollerMachineLine({ status: 'active', machine: machine(true) })).toBe(
      'Runs on Ryan MacBook',
    );
    expect(pollerMachineLine({ status: 'active', machine: machine(false) })).toBe(
      'Runs on Ryan MacBook. It is offline, so runs are skipped until it reconnects.',
    );
    expect(pollerMachineLine({ status: 'completed', machine: machine(false) })).toBe(
      'Runs on Ryan MacBook',
    );
  });

  it('has no em or en dashes', () => {
    expect(pollerMachineLine({ status: 'active', machine: machine(false) })).not.toMatch(/[–—]/);
  });
});

describe('pollerSkipLine', () => {
  it('counts skipped runs with the last reason', () => {
    expect(pollerSkipLine({ skippedRuns: 0, lastSkipReason: null })).toBeNull();
    expect(pollerSkipLine({})).toBeNull();
    expect(pollerSkipLine({ skippedRuns: 1, lastSkipReason: 'Ryan MacBook is offline.' })).toBe(
      '1 run skipped. Last: Ryan MacBook is offline.',
    );
    expect(pollerSkipLine({ skippedRuns: 3, lastSkipReason: null })).toBe('3 runs skipped.');
  });
});

describe('poller-blocked control block', () => {
  it('reads the reason from the last block, JSON or plain text', () => {
    expect(
      detectPollerBlocked(
        'Can not run.\n<agenthub:poller-blocked>{"reason":"Google link revoked"}</agenthub:poller-blocked>',
      ),
    ).toEqual({ reason: 'Google link revoked' });
    expect(
      detectPollerBlocked(
        '<agenthub:poller-blocked>first</agenthub:poller-blocked> then <agenthub:poller-blocked>  second\n reason </poller-blocked>',
      ),
    ).toEqual({ reason: 'second reason' });
    expect(detectPollerBlocked('<agenthub:poller-blocked></agenthub:poller-blocked>')?.reason).toBe(
      'The check reported it cannot run.',
    );
  });

  it('is null for a normal reply or a block that never closes', () => {
    expect(detectPollerBlocked('Found 3 new tickets.')).toBeNull();
    expect(detectPollerBlocked('<agenthub:poller-blocked>{"reason":"x"}')).toBeNull();
    expect(detectPollerBlocked(null)).toBeNull();
  });

  it('is stripped from the displayed reply', () => {
    expect(
      stripAssistantControlBlocks(
        'The check cannot run.\n<agenthub:poller-blocked>{"reason":"x"}</agenthub:poller-blocked>',
      ),
    ).toBe('The check cannot run.');
  });

  it('keeps paused pollers on the banner, after running ones, with their reason', () => {
    const running = { ...poller(), id: 'a', status: 'active' as const };
    const paused = {
      ...poller(),
      id: 'b',
      status: 'paused' as const,
      nextRunAt: null,
      blockedRuns: 2,
      lastBlockedReason: 'Google link revoked',
    };
    const done = { ...poller(), id: 'c', status: 'cancelled' as const };
    expect(activeSessionPollers([paused, done, running]).map((p) => p.id)).toEqual(['a', 'b']);
    expect(pollerPausedLine(paused)).toBe('Paused after 2 blocked runs: Google link revoked');
    expect(pollerPausedLine(running)).toBeNull();
    expect(shouldReconcilePoller(paused)).toBe(true);
  });
});
