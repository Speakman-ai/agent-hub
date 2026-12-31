/**
 * Say on a Finalize run that its current local step waits for the session's
 * machine, and why it stopped waiting.
 *
 * A desktop-run session's rebase, review and review fix turns run on the
 * owner's machine. While that machine is offline each of them waits (bounded)
 * for it to reconnect, and the run's phase still reads `rebase` / `review`.
 * This writes a {@link FinalizePhaseDetail} on the run row, so a client that
 * connects mid-wait reads it with the run, and re-sends
 * `finalize_run_phase_changed` with the detail as `phase_detail`, so open
 * clients update. Phase and status are left alone: phase ordering, automation
 * and clients that do not know the field are unaffected.
 *
 * One helper for every waiting step: the reviewer (`desktop-reviewer.ts`)
 * and held fix turns (`desktop-runner/held-turns.ts`, wired in chat.ts and index.ts).
 */
import type { BroadcastFn, FinalizeRunRow } from '../types.js';
import {
  parseFinalizePhaseDetail,
  type FinalizePhaseDetail,
} from '../../shared/utils/finalizePhaseDetail.js';
import type { DesktopTurnSource } from '../desktop-runner/turn-policy.js';
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';

export interface FinalizeMachineWaitDeps {
  stmts: {
    getFinalizeRun: { get(id: string): unknown };
    updateFinalizeRunPhaseDetail: { run(...args: unknown[]): unknown };
  };
  broadcast: BroadcastFn;
}

/** Report a detail (or clear it with null) on a run. Never throws. */
export type ReportFinalizePhaseDetail = (runId: string, detail: FinalizePhaseDetail | null) => void;

export function waitingForMachine(
  machine: string,
  expiresAt: Date | string | null,
  now: Date = new Date(),
): FinalizePhaseDetail {
  const expires = expiresAt === null ? null : new Date(expiresAt);
  return {
    kind: 'waiting_for_machine',
    machine,
    since: now.toISOString(),
    expiresAt: expires && !Number.isNaN(expires.getTime()) ? expires.toISOString() : null,
  };
}

export function setFinalizeRunPhaseDetail(
  deps: FinalizeMachineWaitDeps,
  runId: string,
  detail: FinalizePhaseDetail | null,
): void {
  try {
    const run = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
    if (!run) return;
    const settled = FINALIZE_SETTLED_STATUSES.includes(run.status);
    // A run that ended has nothing left to wait for; its end reason still lands.
    const waits =
      detail?.kind === 'waiting_for_machine' ||
      detail?.kind === 'waiting_for_qa_environment' ||
      detail?.kind === 'waiting_for_landing_turn' ||
      detail?.kind === 'waiting_for_disk_space';
    if (waits && settled) return;
    if (!detail && !run.phase_detail) return;
    deps.stmts.updateFinalizeRunPhaseDetail.run(detail ? JSON.stringify(detail) : null, runId);
    // Clients refetch a settled run on its terminal event, which follows.
    if (settled || !run.session_id) return;
    deps.broadcast({
      type: 'finalize_run_phase_changed',
      run_id: runId,
      session_id: run.session_id,
      phase: run.phase ?? null,
      status: run.status,
      phase_detail: detail,
    });
  } catch (err) {
    console.warn(
      `[finalize-machine-wait] run=${runId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Show on a run that its QA environment waits for a slot, or with null that it
 * no longer does. Clearing leaves a detail some other step wrote alone.
 */
export function reportQaEnvironmentWait(
  deps: FinalizeMachineWaitDeps,
  runId: string,
  wait: { reason: string; since: number } | null,
): void {
  if (wait) {
    setFinalizeRunPhaseDetail(deps, runId, {
      kind: 'waiting_for_qa_environment',
      reason: wait.reason.replace(/\.$/, ''),
      since: new Date(wait.since).toISOString(),
    });
    return;
  }
  const run = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  if (parseFinalizePhaseDetail(run?.phase_detail)?.kind !== 'waiting_for_qa_environment') return;
  setFinalizeRunPhaseDetail(deps, runId, null);
}

/**
 * Show on an approved run that it waits for `runsAhead` other runs to land, or
 * with 0 that it no longer does. A new count keeps the time the wait started. A no-op for callers with partial `stmts`.
 */
export function reportLandingTurnWait(
  deps: {
    stmts: Partial<FinalizeMachineWaitDeps['stmts']>;
    broadcast: BroadcastFn;
  },
  runId: string,
  runsAhead: number,
): void {
  const { getFinalizeRun, updateFinalizeRunPhaseDetail } = deps.stmts;
  if (!getFinalizeRun || !updateFinalizeRunPhaseDetail) return;
  const run = getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  const current = parseFinalizePhaseDetail(run?.phase_detail);
  const since =
    current?.kind === 'waiting_for_landing_turn' ? current.since : new Date().toISOString();
  setFinalizeRunPhaseDetail(
    { stmts: { getFinalizeRun, updateFinalizeRunPhaseDetail }, broadcast: deps.broadcast },
    runId,
    runsAhead > 0 ? { kind: 'waiting_for_landing_turn', runsAhead, since } : null,
  );
}

export function createFinalizePhaseDetailReporter(
  deps: FinalizeMachineWaitDeps,
): ReportFinalizePhaseDetail {
  return (runId, detail) => setFinalizeRunPhaseDetail(deps, runId, detail);
}

/** The Finalize run a held automated turn belongs to, or null for other automation. */
export function finalizeRunIdOfTurnSource(
  source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined,
): string | null {
  if (!source || (source.kind !== 'finalize-automation' && source.kind !== 'reviewer')) {
    return null;
  }
  return typeof source.ref === 'string' && source.ref ? source.ref : null;
}

/**
 * The run-side of a held Finalize fix turn: waiting while it is held, cleared
 * when it is delivered, and the reason when it expires or is refused.
 */
export function heldFinalizeTurnPhaseDetail(deps: FinalizeMachineWaitDeps) {
  const report = (
    source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined,
    detail: () => FinalizePhaseDetail | null,
  ): void => {
    const runId = finalizeRunIdOfTurnSource(source);
    if (runId) setFinalizeRunPhaseDetail(deps, runId, detail());
  };
  return {
    held: (
      source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined,
      machine: string,
      expiresAt: string,
    ) => report(source, () => waitingForMachine(machine, expiresAt)),
    delivered: (source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined) =>
      report(source, () => null),
    expired: (
      source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined,
      machine: string,
    ) => report(source, () => ({ kind: 'machine_hold_expired', machine })),
    automationOff: (
      source: Pick<DesktopTurnSource, 'kind' | 'ref'> | null | undefined,
      machine: string,
    ) => report(source, () => ({ kind: 'machine_automation_off', machine })),
  };
}
