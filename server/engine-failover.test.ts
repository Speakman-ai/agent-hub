import './test/setup.js';
import { describe, it, expect } from 'vitest';
import {
  classifyEngineFailure,
  failoverChainFor,
  planEngineFailover,
  buildEngineFailoverNotice,
  buildNoFailoverEngineNotice,
  parseUsageResetAtMs,
  cleanUsageErrorText,
  formatUsageResetHint,
  ENGINE_FAILOVER_CHAINS,
  FAILOVER_ELIGIBLE_ENGINES,
} from './engine-failover.js';
import { TRANSIENT_TURN_ERROR_MAX_RETRIES } from './turn-error.js';
import type { EngineAvailability, SupportedEngine } from './engine-availability.js';

function availability(
  overrides: Partial<Record<SupportedEngine, boolean>>,
): Record<SupportedEngine, EngineAvailability> {
  const engines: SupportedEngine[] = [
    'claude-code',
    'cursor-agent',
    'codex-cli',
    'gemini-cli',
    'grok-cli',
  ];
  const out = {} as Record<SupportedEngine, EngineAvailability>;
  for (const engine of engines) {
    const available = overrides[engine] ?? false;
    out[engine] = available
      ? { engine, available: true }
      : { engine, available: false, reason: 'no-credentials', detail: 'no creds' };
  }
  return out;
}

describe('failover chains', () => {
  it('orders each engine chain as specified by the product decision', () => {
    expect(failoverChainFor('claude-code')).toEqual([
      'claude-code',
      'codex-cli',
      'grok-cli',
      'cursor-agent',
    ]);
    expect(failoverChainFor('codex-cli')).toEqual([
      'codex-cli',
      'claude-code',
      'grok-cli',
      'cursor-agent',
    ]);
    expect(failoverChainFor('grok-cli')).toEqual([
      'grok-cli',
      'claude-code',
      'codex-cli',
      'cursor-agent',
    ]);
    expect(failoverChainFor('cursor-agent')).toEqual([
      'cursor-agent',
      'claude-code',
      'codex-cli',
      'grok-cli',
    ]);
  });

  it('never offers the RAG-only gemini engine, even as the current engine', () => {
    for (const chain of Object.values(ENGINE_FAILOVER_CHAINS)) {
      expect(chain).not.toContain('gemini-cli');
    }
    expect(failoverChainFor('gemini-cli')).not.toContain('gemini-cli');
    expect(FAILOVER_ELIGIBLE_ENGINES).not.toContain('gemini-cli');
  });

  it('falls back to the claude-first chain for unknown or blank engines', () => {
    expect(failoverChainFor('not-an-engine')).toEqual(failoverChainFor('claude-code'));
    expect(failoverChainFor(null)).toEqual(failoverChainFor('claude-code'));
    expect(failoverChainFor('  ')).toEqual(failoverChainFor('claude-code'));
  });

  it('covers every selectable engine in every chain', () => {
    for (const engine of FAILOVER_ELIGIBLE_ENGINES) {
      const chain = failoverChainFor(engine);
      expect(chain[0]).toBe(engine);
      expect([...chain].sort()).toEqual([...FAILOVER_ELIGIBLE_ENGINES].sort());
    }
  });

  it('lets muse-code fail over to every target but never be picked as a fallback', () => {
    expect(failoverChainFor('muse-code')).toEqual([
      'muse-code',
      'claude-code',
      'codex-cli',
      'grok-cli',
      'cursor-agent',
    ]);
    for (const engine of FAILOVER_ELIGIBLE_ENGINES) {
      expect(failoverChainFor(engine)).not.toContain('muse-code');
    }
  });
});

describe('classifyEngineFailure', () => {
  it('classifies provider usage exhaustion', () => {
    const usage = [
      'Claude AI usage limit reached|1751500000',
      '5-hour limit reached — resets at 3pm',
      "You've reached your weekly limit for gpt-5-codex",
      'TerminalQuotaError: You have exhausted your daily quota on this model',
      'Quota exceeded for quota metric',
      'limit: 0',
      'Your credit balance is too low to access the API',
      'insufficient credits remaining',
      'Please upgrade to a paid plan to continue',
    ];
    for (const text of usage) {
      expect(classifyEngineFailure(text), text).toBe('usage-exhausted');
    }
  });

  it('classifies engine auth failures', () => {
    const auth = [
      'invalid x-api-key',
      'authentication_error: invalid bearer token',
      'HTTP 401 Unauthorized',
      '403 Forbidden',
      'Not logged in. Please run /login to continue.',
      'API key missing',
    ];
    for (const text of auth) {
      expect(classifyEngineFailure(text), text).toBe('engine-auth');
    }
  });

  it('classifies transient upstream blips as transient, not exhaustion', () => {
    const transient = [
      'API Error: The socket connection was closed unexpectedly',
      '529 overloaded_error',
      '429 Too Many Requests',
      'rate limit exceeded, please retry',
      'ETIMEDOUT',
      '503 Service Unavailable',
      // Our own one-shot harness wording when we kill a wedged CLI.
      'Timed out after 15 minutes',
    ];
    for (const text of transient) {
      expect(classifyEngineFailure(text), text).toBe('transient');
    }
  });

  it('classifies failures another engine cannot fix as permanent', () => {
    const permanent = [
      'prompt is too long: 250000 tokens > 200000 maximum',
      'Reached max turns (30)',
      'Response blocked by content policy',
      'HTTP 422 Unprocessable Entity',
    ];
    for (const text of permanent) {
      expect(classifyEngineFailure(text), text).toBe('permanent');
    }
  });

  it('treats unrecognized and empty errors as unknown', () => {
    expect(classifyEngineFailure('claude-code exited with code 1')).toBe('unknown');
    expect(classifyEngineFailure('')).toBe('unknown');
    expect(classifyEngineFailure(null)).toBe('unknown');
  });

  it('does not read a filesystem EACCES as a provider auth failure', () => {
    // Guards against failing over (and burning a second engine's quota) on a
    // chmod problem inside the run.
    expect(classifyEngineFailure('EACCES: permission denied, open /etc/hosts')).toBe('unknown');
  });

  it('prefers permanent over usage when both appear', () => {
    expect(classifyEngineFailure('usage limit reached: prompt is too long')).toBe('permanent');
  });
});

describe('planEngineFailover', () => {
  it('switches immediately on usage exhaustion, following the chain order', () => {
    const plan = planEngineFailover({
      errorText: 'Claude AI usage limit reached',
      currentEngine: 'claude-code',
      availability: availability({ 'codex-cli': true, 'cursor-agent': true, 'grok-cli': true }),
    });
    expect(plan).toMatchObject({
      failover: true,
      trigger: 'usage-exhausted',
      fromEngine: 'claude-code',
      toEngine: 'codex-cli',
    });
  });

  it('skips unavailable engines and picks the next one down the chain', () => {
    const plan = planEngineFailover({
      errorText: 'usage limit reached',
      currentEngine: 'claude-code',
      availability: availability({ 'cursor-agent': true }),
    });
    expect(plan).toMatchObject({ failover: true, toEngine: 'cursor-agent' });
  });

  it('honours the codex-first chain when codex is the failing engine', () => {
    const plan = planEngineFailover({
      errorText: "You've reached your weekly limit",
      currentEngine: 'codex-cli',
      availability: availability({ 'claude-code': true, 'grok-cli': true, 'cursor-agent': true }),
    });
    expect(plan).toMatchObject({ failover: true, toEngine: 'claude-code' });
  });

  it('honours the grok-first chain', () => {
    const plan = planEngineFailover({
      errorText: 'insufficient credits',
      currentEngine: 'grok-cli',
      availability: availability({ 'codex-cli': true, 'cursor-agent': true }),
    });
    expect(plan).toMatchObject({ failover: true, toEngine: 'codex-cli' });
  });

  it('honours the cursor-first chain', () => {
    const plan = planEngineFailover({
      errorText: '401 Unauthorized',
      currentEngine: 'cursor-agent',
      availability: availability({ 'grok-cli': true, 'claude-code': true }),
    });
    expect(plan).toMatchObject({ failover: true, trigger: 'engine-auth', toEngine: 'claude-code' });
  });

  it('retries the same engine first on a transient blip', () => {
    const plan = planEngineFailover({
      errorText: 'API Error: The socket connection was closed unexpectedly',
      currentEngine: 'claude-code',
      transientRetries: 0,
      availability: availability({ 'codex-cli': true }),
    });
    expect(plan).toEqual({ failover: false, reason: 'retry-first', kind: 'transient' });
  });

  it('switches engines once the same-engine transient retries are spent', () => {
    const plan = planEngineFailover({
      errorText: 'API Error: The socket connection was closed unexpectedly',
      currentEngine: 'claude-code',
      transientRetries: TRANSIENT_TURN_ERROR_MAX_RETRIES,
      availability: availability({ 'codex-cli': true }),
    });
    expect(plan).toMatchObject({
      failover: true,
      trigger: 'transient-exhausted',
      toEngine: 'codex-cli',
    });
  });

  it('never switches on permanent or unknown failures', () => {
    for (const errorText of ['prompt is too long', 'claude-code exited with code 1']) {
      expect(
        planEngineFailover({
          errorText,
          currentEngine: 'claude-code',
          availability: availability({ 'codex-cli': true, 'grok-cli': true }),
        }),
      ).toMatchObject({ failover: false, reason: 'not-failoverable' });
    }
  });

  it('does not ping-pong back to an engine already tried in this chain', () => {
    const plan = planEngineFailover({
      errorText: 'usage limit reached',
      currentEngine: 'codex-cli',
      triedEngines: ['claude-code'],
      availability: availability({ 'claude-code': true, 'grok-cli': true }),
    });
    expect(plan).toMatchObject({ failover: true, toEngine: 'grok-cli' });
    if (plan.failover) expect(plan.tried.sort()).toEqual(['claude-code', 'codex-cli']);
  });

  it('reports no-engine-available when every candidate is tried or unavailable', () => {
    const plan = planEngineFailover({
      errorText: 'usage limit reached',
      currentEngine: 'claude-code',
      triedEngines: ['codex-cli'],
      availability: availability({ 'codex-cli': true }),
    });
    expect(plan).toEqual({
      failover: false,
      reason: 'no-engine-available',
      kind: 'usage-exhausted',
      trigger: 'usage-exhausted',
    });
  });

  it('does not select the engine that just failed even if it probes available', () => {
    const plan = planEngineFailover({
      errorText: 'usage limit reached',
      currentEngine: 'claude-code',
      availability: availability({ 'claude-code': true }),
    });
    expect(plan).toMatchObject({ failover: false, reason: 'no-engine-available' });
  });
});

describe('notices', () => {
  it('names the failed engine, the error, and the substitute engine + model', () => {
    const notice = buildEngineFailoverNotice({
      trigger: 'usage-exhausted',
      fromEngine: 'claude-code',
      fromModel: 'claude-sonnet-4-6',
      toEngine: 'codex-cli',
      toModel: 'gpt-5-codex',
      errorText: 'Claude AI usage limit reached',
    });
    expect(notice).toContain('Claude Code');
    expect(notice).toContain('claude-sonnet-4-6');
    expect(notice).toContain('Codex');
    expect(notice).toContain('gpt-5-codex');
    expect(notice).toContain('ran out of usage quota');
    expect(notice).toContain('Claude AI usage limit reached');
  });

  it('explains why nothing could take over', () => {
    const notice = buildNoFailoverEngineNotice(
      'usage-exhausted',
      'claude-code',
      availability({ 'claude-code': true }),
    );
    expect(notice).toContain('no fallback engine is available');
    expect(notice).toContain('Codex');
    expect(notice).toContain('Grok');
    expect(notice).toContain('Cursor Agent');
    expect(notice).not.toContain('Gemini');
  });
});

describe('subscription usage-limit reset parsing', () => {
  it('parses the `|<epoch-seconds>` reset marker Claude emits into ms', () => {
    expect(parseUsageResetAtMs('Claude AI usage limit reached|1751500000')).toBe(1751500000_000);
  });

  it('treats a 13-digit marker as already-milliseconds', () => {
    expect(parseUsageResetAtMs('usage limit reached|1751500000000')).toBe(1751500000000);
  });

  it('returns null when there is no marker or it is junk', () => {
    expect(parseUsageResetAtMs('Claude AI usage limit reached')).toBeNull();
    expect(parseUsageResetAtMs('boom|notanumber')).toBeNull();
    expect(parseUsageResetAtMs('')).toBeNull();
    expect(parseUsageResetAtMs(null)).toBeNull();
  });

  it('strips the epoch marker from display text but leaves other errors alone', () => {
    expect(cleanUsageErrorText('Claude AI usage limit reached|1751500000')).toBe(
      'Claude AI usage limit reached',
    );
    expect(cleanUsageErrorText('API Error: socket closed')).toBe('API Error: socket closed');
  });

  it('formats a coarse, timezone-independent reset hint', () => {
    const now = 1751500000_000;
    expect(formatUsageResetHint(now + 2 * 3600_000 + 10 * 60_000, now)).toBe(
      'resets in about 2h 10m',
    );
    expect(formatUsageResetHint(now + 45 * 60_000, now)).toBe('resets in about 45m');
    expect(formatUsageResetHint(now + 26 * 3600_000, now)).toBe(
      'resets in about 1d 2h, on 2025-07-04 01:46 UTC',
    );
    expect(formatUsageResetHint(now - 5000, now)).toContain('may already have reset');
    expect(formatUsageResetHint(null, now)).toBeNull();
  });
});

describe('subscription-limit notices are humanized', () => {
  const RAW = 'Claude AI usage limit reached|1751500000';
  const now = 1751500000_000 - 3 * 3600_000; // 3h before the reset epoch

  it('failover notice hides the raw epoch and shows when the limit resets', () => {
    const notice = buildEngineFailoverNotice({
      trigger: 'usage-exhausted',
      fromEngine: 'claude-code',
      toEngine: 'codex-cli',
      errorText: RAW,
      nowMs: now,
    });
    expect(notice).toContain('Claude AI usage limit reached');
    expect(notice).not.toContain('1751500000');
    expect(notice).toContain('resets in about 3h');
  });

  it('does not add a reset hint for non-usage triggers', () => {
    const notice = buildEngineFailoverNotice({
      trigger: 'engine-auth',
      fromEngine: 'claude-code',
      toEngine: 'codex-cli',
      errorText: 'unauthorized',
      nowMs: now,
    });
    expect(notice).not.toContain('resets in about');
  });

  it('no-fallback notice leads with the reset window when the account is fully out', () => {
    const notice = buildNoFailoverEngineNotice(
      'usage-exhausted',
      'claude-code',
      availability({ 'claude-code': true }),
      { errorText: RAW, nowMs: now },
    );
    expect(notice).toContain('Claude Code usage resets in about 3h');
    expect(notice).not.toContain('1751500000');
  });
});

/** What Claude Code answers from the moment an API spend limit is reached. */
const SPEND_LIMIT =
  'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.';

describe('the API spend limit, which arrives as a 400', () => {
  it('is out of quota, and fails over', () => {
    expect(classifyEngineFailure(SPEND_LIMIT)).toBe('usage-exhausted');
    expect(
      planEngineFailover({
        errorText: SPEND_LIMIT,
        currentEngine: 'claude-code',
        availability: availability({ 'codex-cli': true }),
      }),
    ).toMatchObject({ failover: true, trigger: 'usage-exhausted', toEngine: 'codex-cli' });
  });

  it('is out of quota when a 400 reports a spent credit balance', () => {
    expect(
      classifyEngineFailure(
        'API Error: 400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.',
      ),
    ).toBe('usage-exhausted');
  });

  it.each([
    'API Error: 400 prompt is too long: 250000 tokens > 200000 maximum',
    'API Error: 400 You have reached your specified API usage limits. Also, prompt is too long.',
    'usage limit: input exceeds the context window',
    'API Error: 400 Output blocked by content filtering policy',
    'API Error: 400 messages.3.content: Input should be a valid list',
    'API Error: 404 model not found. Upgrade your plan to use it.',
    'API Error: 422 unknown field "billing"',
    'API Error: 413 request_too_large',
  ])('stays permanent: %s', (text) => {
    expect(classifyEngineFailure(text)).toBe('permanent');
  });

  it('reads when access returns', () => {
    expect(parseUsageResetAtMs(SPEND_LIMIT)).toBe(Date.UTC(2027, 1, 1));
    expect(parseUsageResetAtMs('You will regain access on 2027-02-01 at 13:30 UTC.')).toBe(
      Date.UTC(2027, 1, 1, 13, 30),
    );
    expect(parseUsageResetAtMs('You will regain access on 2027-02-31 at 00:00 UTC.')).toBeNull();
    expect(parseUsageResetAtMs('You will regain access on 2027-02-01 at 25:00 UTC.')).toBeNull();
    expect(parseUsageResetAtMs('The release of 2027-02-01 at 00:00 UTC failed')).toBeNull();
  });

  it('says so in both notices', () => {
    const nowMs = Date.UTC(2027, 0, 1, 22, 18);
    const notice = buildEngineFailoverNotice({
      trigger: 'usage-exhausted',
      fromEngine: 'claude-code',
      toEngine: 'codex-cli',
      errorText: SPEND_LIMIT,
      nowMs,
    });
    expect(notice).toContain(SPEND_LIMIT);
    expect(notice).toContain('resets in about 30d 1h, on 2027-02-01 00:00 UTC');

    const stopped = buildNoFailoverEngineNotice(
      'usage-exhausted',
      'claude-code',
      availability({ 'codex-cli': true }),
      { errorText: SPEND_LIMIT, nowMs },
    );
    expect(stopped).toContain('2027-02-01 00:00 UTC');
    // Signed in, so it can only have been passed over for an earlier failure.
    expect(stopped).toContain('Codex: already ran out or failed in this session');
  });
});
