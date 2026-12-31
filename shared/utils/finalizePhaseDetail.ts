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
  engineLabel,
  engineStartFailureMessage,
  isEngineStartFailureKind,
  isMachineReviewEngine,
  type EngineStartFailureKind,
} from './engineStartFailure.js';

/** Why a reviewer's model provider failed for a reason that passes on its own. */
export const REVIEWER_TRANSIENT_CAUSES = [
  'capacity',
  'overloaded',
  'rate_limited',
  'server_error',
  'timeout_no_output',
  'network',
] as const;
export type ReviewerTransientCause = (typeof REVIEWER_TRANSIENT_CAUSES)[number];

export function isReviewerTransientCause(v: unknown): v is ReviewerTransientCause {
  return typeof v === 'string' && (REVIEWER_TRANSIENT_CAUSES as readonly string[]).includes(v);
}

/** "is at capacity", "is rate limited": completes "<model> on <engine> ...". */
export function reviewerTransientCausePhrase(cause: ReviewerTransientCause): string {
  switch (cause) {
    case 'capacity':
      return 'is at capacity';
    case 'overloaded':
      return 'is overloaded';
    case 'rate_limited':
      return 'is rate limited';
    case 'server_error':
      return 'returned a server error';
    case 'timeout_no_output':
      return 'timed out before replying';
    case 'network':
      return 'lost its connection';
  }
}

/** "gpt-6-astra (Codex)", or just the engine when the model is unknown. */
export function reviewerModelLabel(engine: string, model: string | null | undefined): string {
  const m = model?.trim();
  return m ? `${m} (${engineLabel(engine)})` : engineLabel(engine);
}

export type FinalizePhaseDetail =
  | {
      kind: 'waiting_for_machine';
      machine: string;
      /** ISO time the wait started. */
      since: string;
      /** ISO time the wait gives up; null when unknown. */
      expiresAt: string | null;
    }
  /** Too many QA environments are live; the run's own waits for a slot. */
  | {
      kind: 'waiting_for_qa_environment';
      /** Which limit holds it up, as a sentence without its full stop. */
      reason: string;
      /** ISO time the wait started. */
      since: string;
    }
  /** Approved; approved runs whose changes collide with this one's land first. */
  | {
      kind: 'waiting_for_landing_turn';
      runsAhead: number;
      /** ISO time the wait started. */
      since: string;
    }
  /** A disk of the Hub is too full to hand the code to the checks. */
  | {
      kind: 'waiting_for_disk_space';
      /** Completes "The Hub's ...". */
      disk: string;
      /** Sizes as text, such as "36.0 MB". */
      free: string;
      needed: string;
      /** ISO time the wait started. */
      since: string;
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
    }
  /**
   * The reviewer's model provider failed for a passing reason (capacity,
   * overload, rate limit, server error); the review waits and tries again.
   */
  | {
      kind: 'review_retry_wait';
      engine: string;
      model: string | null;
      cause: ReviewerTransientCause;
      /** The attempt that runs after the wait (2 for the first retry). */
      attempt: number;
      maxAttempts: number;
      /** ISO time of the next attempt. */
      retryAt: string;
      /** Set when the next attempt uses the configured fallback model. */
      nextEngine: string | null;
      nextModel: string | null;
    }
  /** Every attempt failed the same passing way; the run can be retried later. */
  | {
      kind: 'review_model_unavailable';
      engine: string;
      model: string | null;
      cause: ReviewerTransientCause;
      attempts: number;
    };

const KINDS = new Set([
  'waiting_for_machine',
  'waiting_for_qa_environment',
  'waiting_for_landing_turn',
  'waiting_for_disk_space',
  'machine_hold_expired',
  'machine_automation_off',
  'review_engine_unavailable',
  'review_retry_wait',
  'review_model_unavailable',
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
  if (r.kind === 'review_retry_wait' || r.kind === 'review_model_unavailable') {
    return parseReviewerProviderDetail(r);
  }
  if (r.kind === 'waiting_for_qa_environment') {
    const reason = str(r.reason, 300);
    const since = str(r.since, 64);
    return reason && since ? { kind: r.kind, reason, since } : null;
  }
  if (r.kind === 'waiting_for_landing_turn') {
    const runsAhead = count(r.runsAhead);
    const since = str(r.since, 64);
    return runsAhead && since ? { kind: r.kind, runsAhead, since } : null;
  }
  if (r.kind === 'waiting_for_disk_space') {
    const disk = str(r.disk, 40);
    const free = str(r.free, 20);
    const needed = str(r.needed, 20);
    const since = str(r.since, 64);
    return disk && free && needed && since ? { kind: r.kind, disk, free, needed, since } : null;
  }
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

function engineId(v: unknown): string | null {
  const e = str(v, 40);
  return e && /^[a-z0-9-]+$/.test(e) ? e : null;
}

function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100 ? v : null;
}

function parseReviewerProviderDetail(r: Record<string, unknown>): FinalizePhaseDetail | null {
  const engine = engineId(r.engine);
  if (!engine || !isReviewerTransientCause(r.cause)) return null;
  const model = str(r.model, 120);
  if (r.kind === 'review_model_unavailable') {
    const attempts = count(r.attempts);
    if (!attempts) return null;
    return { kind: 'review_model_unavailable', engine, model, cause: r.cause, attempts };
  }
  const attempt = count(r.attempt);
  const maxAttempts = count(r.maxAttempts);
  const retryAt = str(r.retryAt, 64);
  if (!attempt || !maxAttempts || !retryAt) return null;
  const nextEngine = engineId(r.nextEngine);
  return {
    kind: 'review_retry_wait',
    engine,
    model,
    cause: r.cause,
    attempt,
    maxAttempts,
    retryAt,
    nextEngine,
    nextModel: nextEngine ? str(r.nextModel, 120) : null,
  };
}

/**
 * True while an approved run waits for others to land first. Its status and
 * phase still read as the last step it finished (checks or QA).
 */
export function isWaitingToLand(raw: unknown, status?: string | null): boolean {
  if (status && SETTLED_STATUSES.has(status)) return false;
  return parseFinalizePhaseDetail(raw)?.kind === 'waiting_for_landing_turn';
}

/**
 * True while a run waits for space on the Hub's disk to start its checks. Its
 * status and phase still read as the review it finished.
 */
export function isWaitingForDiskSpace(raw: unknown, status?: string | null): boolean {
  if (status && SETTLED_STATUSES.has(status)) return false;
  return parseFinalizePhaseDetail(raw)?.kind === 'waiting_for_disk_space';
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
    case 'waiting_for_qa_environment':
      return status && SETTLED_STATUSES.has(status) ? null : detail.reason;
    case 'waiting_for_landing_turn':
      if (status && SETTLED_STATUSES.has(status)) return null;
      return detail.runsAhead === 1
        ? 'Passed. Waiting for another run with conflicting changes to land first'
        : `Passed. Waiting for ${detail.runsAhead} other runs with conflicting changes to land first`;
    case 'waiting_for_disk_space':
      if (status && SETTLED_STATUSES.has(status)) return null;
      return `The Hub's ${detail.disk} is full. Waiting for space (${detail.free} free, ${detail.needed} needed)`;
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
    case 'review_retry_wait': {
      if (status && SETTLED_STATUSES.has(status)) return null;
      const next = detail.nextEngine
        ? ` with the fallback model ${reviewerModelLabel(detail.nextEngine, detail.nextModel)}`
        : '';
      return (
        `Reviewer model ${reviewerModelLabel(detail.engine, detail.model)} ` +
        `${reviewerTransientCausePhrase(detail.cause)}. Waiting to retry` +
        `${next} (attempt ${detail.attempt} of ${detail.maxAttempts})`
      );
    }
    case 'review_model_unavailable':
      return (
        `Reviewer model ${reviewerModelLabel(detail.engine, detail.model)} was unavailable ` +
        `(${reviewerTransientCausePhrase(detail.cause).replace(/^is /, '')}) after ` +
        `${detail.attempts} attempt${detail.attempts === 1 ? '' : 's'}. ` +
        'The change was not rejected; Finalize can run again later'
      );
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
