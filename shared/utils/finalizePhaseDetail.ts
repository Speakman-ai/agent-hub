/**
 * Detail on a Finalize run's current phase that the phase and status alone do
 * not say. A desktop-run session's local steps (rebase, review, review fixes)
 * wait while its machine is offline; the run still reads `review` /
 * `reviewing` then, so this names the machine it waits for, and why it gave up.
 *
 * Stored as JSON in `finalize_runs.phase_detail`, sent parsed as
 * `phase_detail` on `finalize_run_phase_changed`, and formatted here so web,
 * mobile and the editor word it the same way.
 */
import {
  engineStartFailureMessage,
  isEngineStartFailureKind,
  isMachineReviewEngine,
  type EngineStartFailureKind,
} from './engineStartFailure.js';

export type FinalizePhaseDetail =
  | {
      kind: 'waiting_for_machine';
      machine: string;
      /** ISO time the wait started. */
      since: string;
      /** ISO time the wait gives up; null when unknown. */
      expiresAt: string | null;
    }
  /** The machine did not reconnect before the hold ran out. */
  | { kind: 'machine_hold_expired'; machine: string }
  /** Automated turns are switched off in the desktop app on the machine. */
  | { kind: 'machine_automation_off'; machine: string }
  /**
   * The review's engine could not start on the machine. Kept on the failed
   * run so every client can offer Review with another engine from it.
   */
  | {
      kind: 'review_engine_unavailable';
      machine: string;
      /** The engine that could not start. */
      engine: string;
      failure: EngineStartFailureKind;
      /** Engines that passed the start check on the machine; may be empty. */
      usableEngines: string[];
      /** Reference to the detail in the machine's desktop app log. */
      ref: string | null;
    };

const KINDS = new Set([
  'waiting_for_machine',
  'machine_hold_expired',
  'machine_automation_off',
  'review_engine_unavailable',
]);

/** Run statuses after which the run no longer waits for anything. */
const SETTLED_STATUSES = new Set([
  'pushed',
  'succeeded',
  'failed',
  'timed_out',
  'infra_error',
  'cancelled',
  'stalled_no_response',
  'disputed',
  'ready_to_push',
]);

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

/**
 * Read a detail from the stored JSON text or an already parsed object.
 * Anything unrecognised reads as null, so a newer Hub's kinds are ignored.
 */
export function parseFinalizePhaseDetail(raw: unknown): FinalizePhaseDetail | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) return null;
  const machine = str(r.machine, 255);
  if (!machine) return null;
  if (r.kind === 'waiting_for_machine') {
    const since = str(r.since, 64);
    if (!since) return null;
    return { kind: r.kind, machine, since, expiresAt: str(r.expiresAt, 64) };
  }
  if (r.kind === 'review_engine_unavailable') {
    const engine = str(r.engine, 40);
    if (!engine || !/^[a-z0-9-]+$/.test(engine) || !isEngineStartFailureKind(r.failure)) {
      return null;
    }
    const usable = Array.isArray(r.usableEngines)
      ? r.usableEngines.filter((e): e is string => isMachineReviewEngine(e) && e !== engine)
      : [];
    const ref = str(r.ref, 32);
    return {
      kind: r.kind,
      machine,
      engine,
      failure: r.failure,
      usableEngines: [...new Set(usable)].slice(0, 8),
      ref: ref && /^[a-f0-9]+$/.test(ref) ? ref : null,
    };
  }
  return { kind: r.kind as 'machine_hold_expired' | 'machine_automation_off', machine };
}

/**
 * One line for the run's phase row, or null when the detail says nothing for
 * this status. A wait reads only while the run is still working, so a detail
 * left behind by a run that ended another way never shows.
 */
export function describeFinalizePhaseDetail(raw: unknown, status?: string | null): string | null {
  const detail = parseFinalizePhaseDetail(raw);
  if (!detail) return null;
  switch (detail.kind) {
    case 'waiting_for_machine':
      if (status && SETTLED_STATUSES.has(status)) return null;
      return `Waiting for ${detail.machine} to reconnect`;
    case 'machine_hold_expired':
      return `${detail.machine} did not reconnect in time`;
    case 'machine_automation_off':
      return `Automated turns are turned off on ${detail.machine}`;
    case 'review_engine_unavailable':
      return engineStartFailureMessage({
        engine: detail.engine,
        kind: detail.failure,
        machine: detail.machine,
        purpose: 'finalize',
        ref: detail.ref,
      });
  }
}

/** Review with another engine, for a Finalize run whose machine review could not start its engine. */
export interface FinalizeReviewEngineOffer {
  machine: string;
  /** The engine that could not start. */
  engine: string;
  failure: EngineStartFailureKind;
  /** Engines to offer; empty when none passed the start check there. */
  engineChoices: string[];
  /** The readable reason, the same on every client. */
  message: string;
}

/**
 * The engine choice a run offers: only once it failed, and only when its
 * review stopped because the engine could not start on the machine.
 */
export function finalizeReviewEngineOffer(
  raw: unknown,
  status: string | null | undefined,
): FinalizeReviewEngineOffer | null {
  if (status !== 'failed') return null;
  const detail = parseFinalizePhaseDetail(raw);
  if (detail?.kind !== 'review_engine_unavailable') return null;
  return {
    machine: detail.machine,
    engine: detail.engine,
    failure: detail.failure,
    engineChoices: detail.usableEngines,
    message: describeFinalizePhaseDetail(detail, status) ?? '',
  };
}
