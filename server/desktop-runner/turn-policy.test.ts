import { describe, expect, it } from 'vitest';
import {
  DESKTOP_TURN_SOURCE_KINDS,
  decideDesktopTurn,
  epicAutomationStartedBy,
  epicManagerActingFor,
  finalizeAutomationActingFor,
  finalizeLevelSetBy,
  modeActingFor,
  queuedDesktopTurnSource,
  type DesktopRunnerState,
  type DesktopTurnActor,
} from './turn-policy.js';

const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Alice Mac' };
const up: DesktopRunnerState = { online: true, automatedTurnsAllowed: true };
const decide = (actor: DesktopTurnActor, runner = up, ownerUserId: string | null = 'alice') =>
  decideDesktopTurn({ target, ownerUserId, actor, runner });

describe('decideDesktopTurn', () => {
  it('allows the owner typing on the owning machine', () => {
    expect(decide({ kind: 'person', userId: 'alice', machineId: 'mac-1' })).toEqual({
      action: 'allow',
    });
  });

  it('allows the owner typing on another machine, or on web or mobile (no machine id)', () => {
    expect(decide({ kind: 'person', userId: 'alice', machineId: 'mac-2' })).toEqual({
      action: 'allow',
    });
    expect(decide({ kind: 'person', userId: 'alice', machineId: null })).toEqual({
      action: 'allow',
    });
  });

  it("queues the owner's message while the machine is offline, from any device", () => {
    const down: DesktopRunnerState = { online: false, automatedTurnsAllowed: true };
    for (const machineId of ['mac-1', 'mac-2', null]) {
      expect(decide({ kind: 'person', userId: 'alice', machineId }, down)).toEqual({
        action: 'queue',
        message: 'Alice Mac is offline. Your message will be sent when it reconnects.',
      });
    }
  });

  it('refuses rather than queues when the owner turned local sessions off there', () => {
    const off: DesktopRunnerState = {
      online: false,
      automatedTurnsAllowed: true,
      localSessionsOff: true,
    };
    const d = decide({ kind: 'person', userId: 'alice', machineId: null }, off);
    expect(d).toMatchObject({ action: 'refuse', code: 'local_sessions_off' });
    expect(d.action === 'refuse' && d.message).toMatch(
      /local sessions for this Hub are turned off/,
    );
  });

  it('refuses another org member, and any person when the session has no owner', () => {
    expect(decide({ kind: 'person', userId: 'bob', machineId: 'mac-1' })).toMatchObject({
      action: 'refuse',
      code: 'not_owner',
    });
    // The machine id is client-claimed: naming the session's machine changes nothing.
    expect(
      decide(
        { kind: 'person', userId: 'bob', machineId: 'mac-1' },
        {
          online: false,
          automatedTurnsAllowed: true,
        },
      ),
    ).toMatchObject({ action: 'refuse', code: 'not_owner' });
    expect(decide({ kind: 'person', userId: 'alice', machineId: 'mac-1' }, up, null)).toMatchObject(
      { action: 'refuse', code: 'not_owner' },
    );
  });

  it.each(DESKTOP_TURN_SOURCE_KINDS)('allows %s automation the owner set up', (kind) => {
    expect(decide({ kind: 'automation', source: { kind, actingForUserId: 'alice' } })).toEqual({
      action: 'allow',
    });
  });

  it.each(DESKTOP_TURN_SOURCE_KINDS)('refuses %s automation someone else set up', (kind) => {
    const d = decide({ kind: 'automation', source: { kind, actingForUserId: 'bob' } });
    expect(d).toMatchObject({ action: 'refuse', code: 'not_owners_automation' });
    expect(d.action === 'refuse' && d.message).toMatch(/someone other than its owner set it up/);
  });

  it('refuses automation the Hub cannot attribute, naming it', () => {
    expect(
      decide({ kind: 'automation', source: { kind: 'poller', actingForUserId: null } }),
    ).toEqual({
      action: 'refuse',
      code: 'unattributed',
      message:
        'A session poller cannot start a turn on this session: it runs on Alice Mac, and the Hub cannot tell that its owner set it up.',
    });
  });

  it('refuses an unattributed server sender by name', () => {
    expect(decide({ kind: 'unattributed', what: 'Crash resume' })).toMatchObject({
      action: 'refuse',
      code: 'unattributed',
      message: expect.stringMatching(/^Crash resume cannot start a turn/),
    });
  });

  it("holds the owner's automation while the machine is offline", () => {
    expect(
      decide(
        { kind: 'automation', source: { kind: 'epic-manager', actingForUserId: 'alice' } },
        { online: false, automatedTurnsAllowed: true },
      ),
    ).toEqual({
      action: 'hold',
      message: 'Waiting for Alice Mac: the epic manager will run when it reconnects.',
    });
  });

  it('refuses rather than holds when the machine turned automated turns off', () => {
    expect(
      decide(
        { kind: 'automation', source: { kind: 'poller', actingForUserId: 'alice' } },
        { online: true, automatedTurnsAllowed: false },
      ),
    ).toEqual({
      action: 'refuse',
      code: 'automation_off',
      message:
        'A session poller did not run: automated turns are turned off in the desktop app on Alice Mac.',
    });
  });

  it('does not let the switch stop the owner typing', () => {
    expect(
      decide(
        { kind: 'person', userId: 'alice', machineId: 'mac-1' },
        { online: true, automatedTurnsAllowed: false },
      ),
    ).toEqual({ action: 'allow' });
  });
});

describe('epicAutomationStartedBy', () => {
  const stmts = {
    getKanbanEpic: { get: (id: string) => (id === 'e1' ? { autonomous_enabled_by: 'alice' } : {}) },
    getKanbanPhase: {
      get: (id: string) => (id === 'p1' ? { autonomous_enabled_by: 'bob' } : undefined),
    },
  };

  it('prefers who started the phase, then who started the epic', () => {
    expect(epicAutomationStartedBy(stmts, { epicId: 'e1', phaseId: 'p1' })).toBe('bob');
    expect(epicAutomationStartedBy(stmts, { epicId: 'e1', phaseId: 'p2' })).toBe('alice');
    expect(epicAutomationStartedBy(stmts, { epicId: 'e2' })).toBeNull();
    expect(epicAutomationStartedBy(stmts, {})).toBeNull();
  });
});

describe('epicManagerActingFor', () => {
  const stmtsWith = (epicBy: string | null, phases: Array<Record<string, unknown>>) => ({
    getKanbanEpic: { get: () => ({ autonomous_enabled_by: epicBy }) },
    getKanbanPhasesByEpic: { all: () => phases },
  });

  it('acts for whoever started the running phase (Start the epic records it there)', () => {
    const stmts = stmtsWith(null, [
      { autonomous_enabled_by: 'bob', autonomous_running: 0 },
      { autonomous_enabled_by: 'alice', autonomous_running: 1 },
    ]);
    expect(epicManagerActingFor(stmts, 'e1')).toBe('alice');
  });

  it('falls back to who started the epic, then the last phase someone started', () => {
    expect(epicManagerActingFor(stmtsWith('carol', [{ autonomous_enabled_by: 'bob' }]), 'e1')).toBe(
      'carol',
    );
    expect(
      epicManagerActingFor(
        stmtsWith(null, [{ autonomous_enabled_by: 'bob' }, { autonomous_enabled_by: 'dan' }]),
        'e1',
      ),
    ).toBe('dan');
    expect(epicManagerActingFor(stmtsWith(null, []), 'e1')).toBeNull();
  });
});

describe('finalizeAutomationActingFor / modeActingFor', () => {
  it('prefers who started the run, then who set the level', () => {
    expect(finalizeAutomationActingFor({}, { triggered_by_user_id: 'alice' })).toBe('alice');
    expect(
      finalizeAutomationActingFor(
        { finalize_automation_set_by: 'bob' },
        { triggered_by_user_id: 'automation' },
      ),
    ).toBe('bob');
    expect(finalizeAutomationActingFor({ finalize_automation_set_by: 'bob' }, undefined)).toBe(
      'bob',
    );
    expect(finalizeAutomationActingFor({}, { triggered_by_user_id: 'automation' })).toBeNull();
  });

  it('reads who chose the mode', () => {
    expect(modeActingFor({ session_mode_set_by: 'alice' })).toBe('alice');
    expect(modeActingFor({})).toBeNull();
  });
});

describe('queuedDesktopTurnSource', () => {
  it('reads a stored source back and ignores anything else', () => {
    expect(
      queuedDesktopTurnSource('{"kind":"poller","actingForUserId":"alice","ref":"p1"}'),
    ).toEqual({ _desktopTurnSource: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' } });
    expect(queuedDesktopTurnSource(null)).toEqual({});
    expect(queuedDesktopTurnSource('{"kind":"cron"}')).toEqual({});
    expect(queuedDesktopTurnSource('not json')).toEqual({});
  });
});

describe('finalizeLevelSetBy', () => {
  const stmts = (
    enabledBy: string | null,
    card?: { epic_id: string; phase_id: string | null },
  ) => ({
    getKanbanEpic: { get: () => ({ autonomous_enabled_by: enabledBy }) },
    getKanbanPhase: { get: () => ({ autonomous_enabled_by: 'phase-starter' }) },
    getKanbanCardBySession: { get: () => card },
  });

  it('uses who set the level through the session', () => {
    expect(
      finalizeLevelSetBy(stmts('bob'), {
        id: 's',
        finalize_automation_set_by: 'alice',
        linked_epic_id: 'e1',
      }),
    ).toBe('alice');
  });

  it("counts a worker's default level as the epic's starter, or the running phase's", () => {
    expect(finalizeLevelSetBy(stmts('bob'), { id: 's', linked_epic_id: 'e1' })).toBe('bob');
    expect(
      finalizeLevelSetBy(stmts('bob', { epic_id: 'e1', phase_id: 'p1' }), {
        id: 's',
        linked_epic_id: 'e1',
      }),
    ).toBe('phase-starter');
  });

  it('is null when nothing is recorded', () => {
    expect(finalizeLevelSetBy(stmts(null), { id: 's' })).toBeNull();
    expect(finalizeLevelSetBy(stmts(null), { id: 's', linked_epic_id: 'e1' })).toBeNull();
  });
});
