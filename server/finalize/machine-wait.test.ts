/**
 * The waiting-for-machine detail on a Finalize run: written on the run row,
 * re-sent on `finalize_run_phase_changed`, replayed to a client that connects
 * mid-wait, and carried in the editor's ship state.
 */
import '../test/setup.js';
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import type { BroadcastFn, FinalizeRunRow } from '../types.js';
import {
  finalizeRunIdOfTurnSource,
  heldFinalizeTurnPhaseDetail,
  reportLandingTurnWait,
  setFinalizeRunPhaseDetail,
  waitingForMachine,
} from './machine-wait.js';
import { buildFinalizeSnapshotEvents } from './finalize-snapshot.js';
import { buildFinalizeShipState } from './ship-state.js';

const stmts = getStmts();

function seedRun(status = 'dispatching', phase: string | null = 'review') {
  const sessionId = uuidv4();
  stmts.createSession.run(sessionId, 'agent-dev', 'Laptop work', 'claude-code', 'sonnet', 0, 0, 1);
  const runId = `run-${uuidv4()}`;
  stmts.insertFinalizeRun.run(
    runId,
    'card-1',
    sessionId,
    'proj-wait',
    'feat/x',
    'a'.repeat(40),
    `key-${runId}`,
    status,
    phase,
    'ui_button',
    'desktop:m1',
    'owner',
    'owner',
    'owner@local',
    null,
    Date.now(),
    'review',
  );
  return { runId, sessionId };
}

const row = (runId: string) => stmts.getFinalizeRun.get(runId) as FinalizeRunRow;

function deps() {
  const broadcast = vi.fn();
  return { deps: { stmts, broadcast: broadcast as unknown as BroadcastFn }, broadcast };
}

describe('a held Finalize fix turn', () => {
  const source = (runId: string) => ({ kind: 'finalize-automation' as const, ref: runId });

  it('marks the run waiting while held and clears it on delivery', () => {
    const { runId, sessionId } = seedRun();
    const { deps: d, broadcast } = deps();
    const hooks = heldFinalizeTurnPhaseDetail(d);
    hooks.held(source(runId), 'Ryans-MBP', '2026-12-04T14:00:00.000Z');
    expect(broadcast).toHaveBeenLastCalledWith({
      type: 'finalize_run_phase_changed',
      run_id: runId,
      session_id: sessionId,
      phase: 'review',
      status: 'dispatching',
      phase_detail: expect.objectContaining({
        kind: 'waiting_for_machine',
        machine: 'Ryans-MBP',
        expiresAt: '2026-12-04T14:00:00.000Z',
      }),
    });
    hooks.delivered(source(runId));
    expect(broadcast).toHaveBeenLastCalledWith(
      expect.objectContaining({ run_id: runId, status: 'dispatching', phase_detail: null }),
    );
    expect(row(runId).phase_detail).toBeNull();
  });

  it('shows the expiry reason when the hold runs out', () => {
    const { runId } = seedRun();
    const hooks = heldFinalizeTurnPhaseDetail(deps().deps);
    hooks.held(source(runId), 'Ryans-MBP', '2026-12-04T14:00:00.000Z');
    hooks.expired(source(runId), 'Ryans-MBP');
    expect(JSON.parse(row(runId).phase_detail!)).toEqual({
      kind: 'machine_hold_expired',
      machine: 'Ryans-MBP',
    });
  });

  it('shows the switch-off reason when the machine refuses automated turns', () => {
    const { runId } = seedRun();
    heldFinalizeTurnPhaseDetail(deps().deps).automationOff(source(runId), 'Ryans-MBP');
    expect(JSON.parse(row(runId).phase_detail!)).toEqual({
      kind: 'machine_automation_off',
      machine: 'Ryans-MBP',
    });
  });

  it('ignores automation that is not Finalize', () => {
    const { runId } = seedRun();
    const { deps: d, broadcast } = deps();
    heldFinalizeTurnPhaseDetail(d).held({ kind: 'poller', ref: runId }, 'M', 'x');
    expect(broadcast).not.toHaveBeenCalled();
    expect(row(runId).phase_detail).toBeNull();
    expect(finalizeRunIdOfTurnSource({ kind: 'reviewer', ref: runId })).toBe(runId);
    expect(finalizeRunIdOfTurnSource({ kind: 'finalize-automation', ref: null })).toBeNull();
  });
});

describe('setFinalizeRunPhaseDetail on a run that ended', () => {
  it('does not start a wait, but keeps the reason without a live event', () => {
    const { runId } = seedRun('failed');
    const { deps: d, broadcast } = deps();
    setFinalizeRunPhaseDetail(d, runId, waitingForMachine('M', null));
    expect(row(runId).phase_detail).toBeNull();
    setFinalizeRunPhaseDetail(d, runId, { kind: 'machine_hold_expired', machine: 'M' });
    expect(JSON.parse(row(runId).phase_detail!)).toMatchObject({ kind: 'machine_hold_expired' });
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('a client that connects mid-wait', () => {
  it('gets the detail in the connect snapshot', () => {
    const { runId } = seedRun('reviewing');
    setFinalizeRunPhaseDetail(deps().deps, runId, waitingForMachine('Ryans-MBP', null));
    const event = buildFinalizeSnapshotEvents(stmts).find((e) => e.run_id === runId);
    expect(event).toMatchObject({
      phase: 'review',
      status: 'reviewing',
      phase_detail: { kind: 'waiting_for_machine', machine: 'Ryans-MBP' },
    });
  });

  it('reads it in the editor ship state', () => {
    const { runId, sessionId } = seedRun('reviewing');
    expect(buildFinalizeShipState(getDb(), stmts, sessionId).run?.phaseDetail).toBeNull();
    setFinalizeRunPhaseDetail(deps().deps, runId, waitingForMachine('Ryans-MBP', null));
    expect(buildFinalizeShipState(getDb(), stmts, sessionId).run?.phaseDetail).toBe(
      'Waiting for Ryans-MBP to reconnect',
    );
  });
});

describe('a run waiting for its landing turn', () => {
  it('sends each new count and keeps the time the wait started', () => {
    const { runId } = seedRun('running', 'tasks');
    const { deps: d, broadcast } = deps();
    vi.useFakeTimers({ now: new Date('2026-12-28T10:00:00Z') });
    try {
      reportLandingTurnWait(d, runId, 2);
      vi.setSystemTime(new Date('2026-12-28T10:20:00Z'));
      reportLandingTurnWait(d, runId, 1);
    } finally {
      vi.useRealTimers();
    }
    const since = '2026-12-28T10:00:00.000Z';
    expect(broadcast.mock.calls.map(([event]) => event.phase_detail)).toEqual([
      { kind: 'waiting_for_landing_turn', runsAhead: 2, since },
      { kind: 'waiting_for_landing_turn', runsAhead: 1, since },
    ]);
    reportLandingTurnWait(d, runId, 0);
    expect(row(runId).phase_detail).toBeNull();
  });
});
