import './test/setup.js';
import { describe, expect, it, vi } from 'vitest';
import { pickQaRetryEngine } from './qa-run-retry-engine.js';
import { recordExhaustedEngine, serializeExhaustedEngines } from './session-failover-memory.js';
import type { AppConfig } from './types.js';

vi.mock('./engine-availability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine-availability.js')>();
  return {
    ...actual,
    probeAllEngineAvailability: async () =>
      Object.fromEntries(
        actual.ALL_SUPPORTED_ENGINES.map((engine) => [engine, { engine, available: true }]),
      ),
  };
});

const config = { engineDefaultModels: {}, engineValidModels: {} } as unknown as AppConfig;
const pick = (error: string, exhausted: string | null = null) =>
  pickQaRetryEngine({
    ...{ config, ownerUserId: null, lastRetry: false, error },
    agent: { id: 'qa', model: undefined },
    failed: { engine: 'claude-code', model: 'm', failover_exhausted_engines: exhausted },
  }).then((picked) => picked.engine);

describe('pickQaRetryEngine', () => {
  it('leaves an engine at its API spend limit at once, and stays after an unknown error', async () => {
    const spendLimit =
      'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.';
    expect(await pick(spendLimit)).toBe('codex-cli');
    expect(await pick('claude-code exited with code 1')).toBe('claude-code');
  });

  it('passes over an engine until its named date', async () => {
    const weekAgo = Date.now() - 7 * 24 * 3600_000;
    const marks = recordExhaustedEngine({}, 'codex-cli', weekAgo, Date.now() + 3600_000);
    expect(await pick('usage limit reached', serializeExhaustedEngines(marks))).toBe('grok-cli');
  });
});
