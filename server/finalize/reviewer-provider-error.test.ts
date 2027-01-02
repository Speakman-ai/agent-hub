import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyReviewerProviderError,
  parseRetryDuration,
  readReviewerErrorSignals,
  resolveReviewerRetryPolicy,
  REVIEWER_RETRY_DEFAULTS,
  reviewerRetryDelayMs,
  ReviewerModelUnavailableError,
  sleepUnlessCancelled,
} from './reviewer-provider-error.js';
import { isTransientTurnError } from '../turn-error.js';

const transient = (cause: string, retryAfterMs: number | null = null) => ({
  kind: 'transient',
  cause,
  retryAfterMs,
});

describe('classifyReviewerProviderError: transient, by engine', () => {
  it.each([
    // Codex (OpenAI): the string that ended run ba63f032.
    ['Selected model is at capacity. Please try a different model.', transient('capacity')],
    ['exceeded retry limit, last status: 429 Too Many Requests', transient('rate_limited')],
    [
      'Rate limit reached for gpt-6 in organization org-x on tokens per min. Please try again in 1.5s.',
      transient('rate_limited', 1500),
    ],
    [
      '{"error":{"message":"The server is overloaded","type":"server_error","code":"server_is_overloaded"}}',
      transient('server_error'),
    ],
    ['stream disconnected before completion: error sending request', transient('network')],
    // Claude Code (Anthropic).
    [
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      transient('overloaded'),
    ],
    [
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}}',
      transient('rate_limited'),
    ],
    [
      'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
      transient('server_error'),
    ],
    ['API Error: Repeated 529 Overloaded errors', transient('overloaded')],
    // Gemini.
    [
      '{"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}',
      transient('overloaded'),
    ],
    [
      '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"36s"}]}}',
      transient('rate_limited', 36_000),
    ],
    // Cursor / Grok surface plain HTTP lines.
    ['Error: 502 Bad Gateway', transient('server_error')],
    ['Request failed with status code 503', transient('overloaded')],
  ])('%s', (text, expected) => {
    expect(classifyReviewerProviderError(new Error(text))).toEqual(expected);
  });

  it('treats a harness timeout as transient only when nothing was written yet', () => {
    const err = new Error('reviewer turn timed out after 600000ms');
    expect(classifyReviewerProviderError(err)).toEqual(transient('timeout_no_output'));
    expect(classifyReviewerProviderError(err, { producedOutput: true })).toEqual({
      kind: 'other',
    });
  });

  it('reads structured fields on the error before its text', () => {
    const err = Object.assign(new Error('request failed'), { status: 529, retryAfterMs: 4000 });
    expect(classifyReviewerProviderError(err)).toEqual(transient('overloaded', 4000));
    const typed = Object.assign(new Error('boom'), { errorType: 'rate_limit_error' });
    expect(classifyReviewerProviderError(typed)).toEqual(transient('rate_limited'));
  });
});

describe('classifyReviewerProviderError: not transient', () => {
  it.each([
    [
      'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      'auth',
    ],
    ['Invalid API key · Please run /login', 'auth'],
    ['Not logged in. Please run codex login.', 'auth'],
    [
      '{"error":{"message":"The model `gpt-9` does not exist or you do not have access to it.","code":"model_not_found"}}',
      'model_access',
    ],
    [
      'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-nope"}}',
      'model_access',
    ],
    [
      '{"error":{"code":403,"message":"Permission denied on resource project","status":"PERMISSION_DENIED"}}',
      'model_access',
    ],
    [
      'You exceeded your current quota, please check your plan and billing details. (insufficient_quota)',
      'usage_exhausted',
    ],
    ['Claude AI usage limit reached|1751500000', 'usage_exhausted'],
    [
      'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.',
      'usage_exhausted',
    ],
    ['API Error: 400 prompt is too long: 250000 tokens > 200000 maximum', 'context_too_long'],
    ['reviewer turn ended without a parseable review verdict (run=r1)', 'other'],
    ['reviewer tail block was malformed (run=r1, reason=bad json)', 'other'],
    ['reviewer exited with code 1', 'other'],
    ['cancelled', 'other'],
  ])('%s → %s', (text, kind) => {
    expect(classifyReviewerProviderError(new Error(text)).kind).toBe(kind);
  });
});

describe('readReviewerErrorSignals', () => {
  it('pulls status, type and retry-after out of a passed-through body', () => {
    const s = readReviewerErrorSignals(
      new Error(
        'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"x"}} retry-after: 12',
      ),
    );
    expect(s).toMatchObject({
      httpStatus: 429,
      errorType: 'rate_limit_error',
      retryAfterMs: 12_000,
    });
  });

  it('ignores errno codes as provider types', () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    expect(readReviewerErrorSignals(err).errorType).toBeNull();
  });
});

describe('parseRetryDuration', () => {
  it.each([
    ['2', 2000],
    ['1.5s', 1500],
    ['20ms', 20],
    ['1m30s', 90_000],
    ['nonsense', null],
  ])('%s', (raw, ms) => {
    expect(parseRetryDuration(raw)).toBe(ms);
  });
});

describe('chat turns share the capacity signal', () => {
  it('auto-retries the Codex capacity error in chat too', () => {
    expect(
      isTransientTurnError('Selected model is at capacity. Please try a different model.'),
    ).toBe(true);
  });
});

describe('retry policy', () => {
  it('uses defaults, honours config and clamps silly values', () => {
    expect(resolveReviewerRetryPolicy({}, 'finalize')).toEqual(REVIEWER_RETRY_DEFAULTS);
    const p = resolveReviewerRetryPolicy(
      {
        reviewerRetryMaxAttempts: 99,
        reviewerRetryBaseDelayMs: 1000,
        reviewerFallbackAfterFailures: 1,
      },
      'finalize',
    );
    expect(p.maxAttempts).toBe(10);
    expect(p.baseDelayMs).toBe(1000);
    expect(p.fallbackAfter).toBe(1);
  });

  it('gives on-demand reviews a shorter budget', () => {
    const p = resolveReviewerRetryPolicy({}, 'on_demand');
    expect(p.maxAttempts).toBe(2);
    expect(p.maxDelayMs).toBeLessThan(REVIEWER_RETRY_DEFAULTS.baseDelayMs);
  });

  it('backs off exponentially with equal jitter, capped', () => {
    const p = REVIEWER_RETRY_DEFAULTS;
    expect(reviewerRetryDelayMs(p, 1, null, () => 0)).toBe(10_000);
    expect(reviewerRetryDelayMs(p, 1, null, () => 1)).toBe(20_000);
    expect(reviewerRetryDelayMs(p, 2, null, () => 0.5)).toBe(30_000);
    expect(reviewerRetryDelayMs(p, 10, null, () => 1)).toBe(p.maxDelayMs);
  });

  it('waits at least the provider retry-after, up to its cap', () => {
    const p = REVIEWER_RETRY_DEFAULTS;
    expect(reviewerRetryDelayMs(p, 1, 90_000, () => 0)).toBe(90_000);
    expect(reviewerRetryDelayMs(p, 1, 3_600_000, () => 0)).toBe(p.maxRetryAfterMs);
  });
});

describe('sleepUnlessCancelled', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves after the delay', async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    void sleepUnlessCancelled(5000).then(done);
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
  });

  it('rejects with cancelled the moment the signal aborts', async () => {
    vi.useFakeTimers();
    let abort: () => void = () => {};
    const signal = {
      aborted: false,
      onAbort(l: () => void) {
        abort = l;
        return () => {};
      },
    };
    const p = sleepUnlessCancelled(60_000, signal);
    abort();
    await expect(p).rejects.toThrow('cancelled');
  });

  it('rejects at once when already aborted', async () => {
    await expect(
      sleepUnlessCancelled(60_000, { aborted: true, onAbort: () => () => {} }),
    ).rejects.toThrow('cancelled');
  });
});

describe('ReviewerModelUnavailableError', () => {
  it('names the engine and model and says it was unavailable', () => {
    const err = new ReviewerModelUnavailableError({
      engine: 'codex-cli',
      model: 'gpt-6-astra',
      cause: 'capacity',
      attempts: 4,
      lastErrorText: 'Selected model is at capacity. Please try a different model.',
    });
    expect(err.message).toBe(
      "the reviewer's model was unavailable: gpt-6-astra on codex-cli was at capacity after 4 attempts (last error: Selected model is at capacity. Please try a different model.)",
    );
  });
});
