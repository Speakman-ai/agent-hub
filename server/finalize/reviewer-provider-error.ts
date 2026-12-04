/**
 * Reviewer turn failures caused by the model provider, not by the review.
 *
 * A reviewer CLI can die because its provider is at capacity, overloaded,
 * rate limiting or returning 5xx. That passes on its own and says nothing
 * about the change, so Finalize, on-demand and machine reviews retry it in
 * place with backoff (see in-session-reviewer.ts) instead of failing the run.
 * Everything here is pure except {@link sleepUnlessCancelled}.
 *
 * Classification reads structured signals first: fields on the thrown error
 * (`status`, `statusCode`, `code`, `errorType`, `retryAfterMs`), then the JSON
 * error bodies the CLIs pass through (Anthropic `{"type":"error","error":
 * {"type":"overloaded_error"}}`, OpenAI `{"error":{"code":"rate_limit_exceeded"}}`,
 * Gemini `{"error":{"code":503,"status":"UNAVAILABLE"}}`), then an HTTP status
 * in the text (`API Error: 529`, `status 503`). Plain text matching comes last
 * and is narrow. The chat path's transient list (`turn-error.ts`) is the
 * network/5xx fallback so both paths agree on those.
 */
import type { AppConfig } from '../types.js';
import { classifyEngineFailure } from '../engine-failover.js';
import { isTransientTurnError } from '../turn-error.js';
import type { ReviewerTransientCause } from '../../shared/utils/finalizePhaseDetail.js';

export type ReviewerProviderErrorClass =
  | { kind: 'transient'; cause: ReviewerTransientCause; retryAfterMs: number | null }
  /** Credentials missing or rejected. */
  | { kind: 'auth' }
  /** The model does not exist or this account may not use it. */
  | { kind: 'model_access' }
  /** Plan, quota or spend limit used up; waiting minutes will not help. */
  | { kind: 'usage_exhausted' }
  /** The request itself is too large for the model. */
  | { kind: 'context_too_long' }
  /** Anything else: handled as before (failover planning or review_failed). */
  | { kind: 'other' };

export interface ReviewerErrorContext {
  /** The failed attempt streamed reviewer text before it died. */
  producedOutput?: boolean;
}

/** Signals pulled from a thrown reviewer error. */
export interface ReviewerErrorSignals {
  text: string;
  httpStatus: number | null;
  /** Provider error type or code, lower-cased (`overloaded_error`, `unavailable`). */
  errorType: string | null;
  retryAfterMs: number | null;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err) ?? '';
  } catch {
    return String(err);
  }
}

function asStatus(v: unknown): number | null {
  const n = typeof v === 'string' ? Number.parseInt(v, 10) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

const RETRY_AFTER_CAP_MS = 60 * 60_000;

/** "1.5s", "20ms", "1m30s", "36s", "2" (seconds). Returns ms or null. */
export function parseRetryDuration(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const re = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)/g;
  let total = 0;
  let matched = false;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2];
    if (unit.startsWith('ms') || unit.startsWith('milli')) total += n;
    else if (unit.startsWith('h')) total += n * 3_600_000;
    else if (unit.startsWith('m')) total += n * 60_000;
    else total += n * 1000;
  }
  return matched ? Math.round(total) : null;
}

function retryAfterFromText(text: string): number | null {
  const patterns = [
    /retry[-_ ]after["':\s]+([\d.]+\s*(?:ms|s|seconds?)?)/i,
    /"retryDelay"\s*:\s*"([^"]+)"/i,
    /(?:please )?try again in\s+((?:[\d.]+\s*(?:ms|s|m|h|seconds?|minutes?)\s*)+)/i,
  ];
  for (const p of patterns) {
    const m = p.exec(text);
    if (m) {
      const ms = parseRetryDuration(m[1]);
      if (ms !== null && ms > 0) return Math.min(ms, RETRY_AFTER_CAP_MS);
    }
  }
  return null;
}

/** Pull the structured signals out of whatever the reviewer turn threw. */
export function readReviewerErrorSignals(err: unknown): ReviewerErrorSignals {
  const text = errorText(err).trim();
  const obj = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};

  let httpStatus = asStatus(obj.status) ?? asStatus(obj.statusCode) ?? asStatus(obj.httpStatus);
  let errorType =
    (typeof obj.errorType === 'string' && obj.errorType) ||
    // A string `code` on a Node error is an errno (ECONNRESET), which the
    // text fallback handles; only take provider-looking codes here.
    (typeof obj.code === 'string' && /^[a-z_]+$/.test(obj.code) ? obj.code : null) ||
    null;
  let retryAfterMs =
    typeof obj.retryAfterMs === 'number' && obj.retryAfterMs > 0
      ? Math.min(obj.retryAfterMs, RETRY_AFTER_CAP_MS)
      : null;

  if (!errorType) {
    // Anthropic `"type":"overloaded_error"`, OpenAI `"code":"rate_limit_exceeded"`,
    // Gemini `"status":"UNAVAILABLE"`.
    const typed =
      /"type"\s*:\s*"([a-z_]+_error)"/.exec(text) ??
      /"code"\s*:\s*"([a-z_]+)"/.exec(text) ??
      /"status"\s*:\s*"([A-Z_]{6,})"/.exec(text);
    if (typed) errorType = typed[1];
  }
  if (httpStatus === null) {
    const status =
      /"code"\s*:\s*(\d{3})\b/.exec(text) ??
      /\bAPI Error:?\s*(\d{3})\b/i.exec(text) ??
      /\b(?:status|status code|http)[:= ]+(\d{3})\b/i.exec(text) ??
      /\b(\d{3})\s+(?:Too Many Requests|Service Unavailable|Internal Server Error|Bad Gateway|Gateway Timeout)\b/i.exec(
        text,
      );
    if (status) httpStatus = asStatus(status[1]);
  }
  if (retryAfterMs === null) retryAfterMs = retryAfterFromText(text);
  return { text, httpStatus, errorType: errorType ? errorType.toLowerCase() : null, retryAfterMs };
}

const MODEL_ACCESS_TEXT: RegExp[] = [
  /model[_ ]not[_ ]found/i,
  /\bmodel\b[^.\n]{0,80}\b(does not exist|not found|is not supported|not available to|is not available for your|unknown)\b/i,
  /(do(es)? not|don't) have access to (the )?model/i,
  /\b(unknown|invalid|unsupported) model\b/i,
  /no access to (the )?model/i,
];

const AUTH_TEXT: RegExp[] = [
  /invalid (x-)?api.?key/i,
  /authentication(_error)?|unauthorized|unauthenticated/i,
  /not (logged in|authenticated)|login required|please (run )?.*login/i,
  /(api.?key|credential|token).{0,20}(missing|not (set|found)|expired|revoked)/i,
];

const CAPACITY_TEXT = /\bat capacity\b|\bno capacity\b|capacity (is )?(exceeded|constrained)/i;
const OVERLOADED_TEXT =
  /overloaded|server[_ ]is[_ ]overloaded|temporarily unavailable|service unavailable|server (is )?(busy|unavailable)|slow[_ ]down/i;
const RATE_LIMIT_TEXT = /rate[ _-]?limit|too many requests/i;
const SERVER_ERROR_TEXT =
  /internal server error|bad gateway|gateway timeout|upstream (error|connect)/i;
const HARNESS_TIMEOUT_TEXT = /timed ?out/i;

function transient(
  cause: ReviewerTransientCause,
  retryAfterMs: number | null,
): ReviewerProviderErrorClass {
  return { kind: 'transient', cause, retryAfterMs };
}

function fromErrorType(type: string, s: ReviewerErrorSignals): ReviewerProviderErrorClass | null {
  switch (type) {
    case 'authentication_error':
    case 'invalid_api_key':
    case 'unauthenticated':
      return { kind: 'auth' };
    case 'permission_error':
    case 'permission_denied':
    case 'not_found_error':
    case 'model_not_found':
    case 'not_found':
      return { kind: 'model_access' };
    case 'insufficient_quota':
    case 'billing_error':
      return { kind: 'usage_exhausted' };
    case 'request_too_large':
    case 'context_length_exceeded':
      return { kind: 'context_too_long' };
    case 'rate_limit_error':
    case 'rate_limit_exceeded':
    case 'resource_exhausted':
      return transient('rate_limited', s.retryAfterMs);
    case 'overloaded_error':
    case 'server_is_overloaded':
    case 'unavailable':
    case 'slow_down':
      return transient('overloaded', s.retryAfterMs);
    case 'api_error':
    case 'server_error':
    case 'internal':
    case 'deadline_exceeded':
      return transient('server_error', s.retryAfterMs);
    default:
      return null;
  }
}

function fromStatus(status: number, s: ReviewerErrorSignals): ReviewerProviderErrorClass | null {
  if (status === 401) return { kind: 'auth' };
  if (status === 403 || status === 404) return { kind: 'model_access' };
  if (status === 413) return { kind: 'context_too_long' };
  if (status === 429) return transient('rate_limited', s.retryAfterMs);
  if (status === 529 || status === 503) {
    return transient(CAPACITY_TEXT.test(s.text) ? 'capacity' : 'overloaded', s.retryAfterMs);
  }
  if (status >= 500) return transient('server_error', s.retryAfterMs);
  return null;
}

/**
 * Classify a failed reviewer attempt. Usage limits win over a 429 (a spent
 * plan answers 429 too, and waiting minutes will not help), and nothing that
 * is about the request itself is ever called transient.
 */
export function classifyReviewerProviderError(
  err: unknown,
  ctx: ReviewerErrorContext = {},
): ReviewerProviderErrorClass {
  if (err instanceof Error && err.message === 'cancelled') return { kind: 'other' };
  const s = readReviewerErrorSignals(err);
  if (!s.text && s.httpStatus === null && !s.errorType) return { kind: 'other' };

  const engineKind = classifyEngineFailure(s.text);
  if (engineKind === 'usage-exhausted') return { kind: 'usage_exhausted' };
  if (
    /prompt is too long|context (length|window)|input is too long|too many tokens/i.test(s.text)
  ) {
    return { kind: 'context_too_long' };
  }

  const typed = s.errorType ? fromErrorType(s.errorType, s) : null;
  if (typed) return typed;
  const byStatus = s.httpStatus !== null ? fromStatus(s.httpStatus, s) : null;
  if (byStatus) return byStatus;

  if (MODEL_ACCESS_TEXT.some((p) => p.test(s.text))) return { kind: 'model_access' };
  if (AUTH_TEXT.some((p) => p.test(s.text))) return { kind: 'auth' };

  if (CAPACITY_TEXT.test(s.text)) return transient('capacity', s.retryAfterMs);
  if (RATE_LIMIT_TEXT.test(s.text)) return transient('rate_limited', s.retryAfterMs);
  if (OVERLOADED_TEXT.test(s.text)) return transient('overloaded', s.retryAfterMs);
  if (SERVER_ERROR_TEXT.test(s.text)) return transient('server_error', s.retryAfterMs);

  // A turn that never wrote a word before the clock ran out looks like a
  // wedged provider. One that was answering and ran long is the review's own
  // problem and keeps the older handling.
  if (HARNESS_TIMEOUT_TEXT.test(s.text)) {
    return ctx.producedOutput ? { kind: 'other' } : transient('timeout_no_output', null);
  }
  if (!ctx.producedOutput && isTransientTurnError(s.text)) {
    return transient('network', s.retryAfterMs);
  }
  return { kind: 'other' };
}

// Retry policy

export interface ReviewerRetryPolicy {
  /** Attempts on a transient provider error, first one included. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Longest provider retry-after honoured; longer ones are cut to this. */
  maxRetryAfterMs: number;
  /** Failed attempts before a configured fallback model takes over. */
  fallbackAfter: number;
}

export const REVIEWER_RETRY_DEFAULTS: ReviewerRetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 20_000,
  maxDelayMs: 120_000,
  maxRetryAfterMs: 300_000,
  fallbackAfter: 2,
};

/** A person is waiting on an on-demand review, so it gives up sooner. */
export const ON_DEMAND_REVIEWER_RETRY_DEFAULTS: ReviewerRetryPolicy = {
  maxAttempts: 2,
  baseDelayMs: 5_000,
  maxDelayMs: 15_000,
  maxRetryAfterMs: 30_000,
  fallbackAfter: 1,
};

type RetryConfig = Pick<
  AppConfig,
  | 'reviewerRetryMaxAttempts'
  | 'reviewerRetryBaseDelayMs'
  | 'reviewerRetryMaxDelayMs'
  | 'reviewerFallbackAfterFailures'
  | 'onDemandReviewerRetryMaxAttempts'
>;

function intOr(v: unknown, dflt: number, lo: number, hi: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  return Math.min(Math.max(Math.trunc(v), lo), hi);
}

/** Finalize and machine reviews use the configured policy; on-demand a shorter one. */
export function resolveReviewerRetryPolicy(
  cfg: Partial<RetryConfig> | null | undefined,
  purpose: 'finalize' | 'on_demand',
): ReviewerRetryPolicy {
  const c = cfg ?? {};
  if (purpose === 'on_demand') {
    const d = ON_DEMAND_REVIEWER_RETRY_DEFAULTS;
    const maxAttempts = intOr(c.onDemandReviewerRetryMaxAttempts, d.maxAttempts, 1, 5);
    return { ...d, maxAttempts, fallbackAfter: Math.min(d.fallbackAfter, maxAttempts) };
  }
  const d = REVIEWER_RETRY_DEFAULTS;
  const baseDelayMs = intOr(c.reviewerRetryBaseDelayMs, d.baseDelayMs, 0, 600_000);
  return {
    maxAttempts: intOr(c.reviewerRetryMaxAttempts, d.maxAttempts, 1, 10),
    baseDelayMs,
    maxDelayMs: Math.max(baseDelayMs, intOr(c.reviewerRetryMaxDelayMs, d.maxDelayMs, 0, 1_800_000)),
    maxRetryAfterMs: d.maxRetryAfterMs,
    fallbackAfter: intOr(c.reviewerFallbackAfterFailures, d.fallbackAfter, 1, 10),
  };
}

/**
 * Wait before the retry that follows failure number `failures` (1-based):
 * exponential, capped, with "equal jitter" (half fixed, half random) so many
 * runs hitting the same outage do not retry in step. A provider retry-after
 * is a floor, cut to `maxRetryAfterMs`.
 */
export function reviewerRetryDelayMs(
  policy: ReviewerRetryPolicy,
  failures: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, failures - 1));
  const r = Math.min(1, Math.max(0, random()));
  const jittered = Math.round(exp / 2 + (exp / 2) * r);
  const floor =
    retryAfterMs && retryAfterMs > 0 ? Math.min(retryAfterMs, policy.maxRetryAfterMs) : 0;
  return Math.max(jittered, floor);
}

/** Minimal cancel signal (same shape as ReviewerCancelSignal). */
export interface SleepCancelSignal {
  readonly aborted: boolean;
  onAbort(listener: () => void): () => void;
}

/** Wait `ms`, or reject with `cancelled` the moment the signal aborts. */
export function sleepUnlessCancelled(ms: number, signal?: SleepCancelSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    let unsubscribe: (() => void) | null = null;
    const timer = setTimeout(() => {
      unsubscribe?.();
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) {
      unsubscribe = signal.onAbort(() => {
        clearTimeout(timer);
        reject(new Error('cancelled'));
      });
    }
  });
}

// Errors

/**
 * Every attempt failed on a passing provider error. Infrastructure, not the
 * change: Finalize records `reviewer_model_unavailable` (infra class), which
 * automation may retry as a new run.
 */
export class ReviewerModelUnavailableError extends Error {
  readonly engine: string;
  readonly model: string | null;
  readonly providerCause: ReviewerTransientCause;
  readonly attempts: number;
  readonly lastErrorText: string;

  constructor(args: {
    engine: string;
    model: string | null;
    cause: ReviewerTransientCause;
    attempts: number;
    lastErrorText: string;
    /** Extra sentence, e.g. why the fallback model could not take over. */
    note?: string | null;
  }) {
    const label = args.model ? `${args.model} on ${args.engine}` : args.engine;
    const last = args.lastErrorText.trim().slice(0, 300);
    super(
      `the reviewer's model was unavailable: ${label} ${phrase(args.cause)} ` +
        `after ${args.attempts} attempt${args.attempts === 1 ? '' : 's'}` +
        `${args.note ? `. ${args.note}` : ''}${last ? ` (last error: ${last})` : ''}`,
    );
    this.name = 'ReviewerModelUnavailableError';
    this.engine = args.engine;
    this.model = args.model;
    this.providerCause = args.cause;
    this.attempts = args.attempts;
    this.lastErrorText = args.lastErrorText;
  }
}

function phrase(cause: ReviewerTransientCause): string {
  switch (cause) {
    case 'capacity':
      return 'was at capacity';
    case 'overloaded':
      return 'was overloaded';
    case 'rate_limited':
      return 'was rate limited';
    case 'server_error':
      return 'kept returning server errors';
    case 'timeout_no_output':
      return 'timed out before replying';
    case 'network':
      return 'kept losing its connection';
  }
}

export function isReviewerModelUnavailableError(
  err: unknown,
): err is ReviewerModelUnavailableError {
  return err instanceof ReviewerModelUnavailableError;
}

/** The model is missing or not allowed for this account; retrying cannot help. */
export function reviewerModelAccessMessage(
  engine: string,
  model: string | null,
  text: string,
): string {
  const label = model ? `${model} on ${engine}` : engine;
  return (
    `the reviewer's model ${label} is not available to this account (not found or no access). ` +
    `Pick another reviewer model on the Reviewer page. (${text.trim().slice(0, 300)})`
  );
}
