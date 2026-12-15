import { describe, expect, it } from 'vitest';
import { isCliVersionError, parseCliVersionRequirement } from './cli-version-error.js';
import { classifyEngineFailure } from './engine-failover.js';
import { classifyTurnError, isTransientTurnError, planTransientErrorRetry } from './turn-error.js';

// Verbatim from session 406f1a8f, turns #27, #30 and #33.
const OBSERVED =
  "Prompt is too long · automatic compaction failed: API Error: 400 Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";

describe('CLI version error classification', () => {
  it('parses both versions from the observed error', () => {
    expect(parseCliVersionRequirement(OBSERVED)).toEqual({
      installedVersion: '2.1.281',
      requiredVersion: '2.1.290',
    });
    expect(isCliVersionError(OBSERVED)).toBe(true);
  });

  it('classifies it as a CLI-version error, not a context-length error', () => {
    expect(classifyTurnError(OBSERVED)).toBe('cli-version');
    expect(classifyTurnError('Prompt is too long')).toBe('context-length');
  });

  it('never retries it or fails over to another engine', () => {
    expect(isTransientTurnError(OBSERVED)).toBe(false);
    expect(planTransientErrorRetry(0, OBSERVED).retry).toBe(false);
    expect(classifyEngineFailure(OBSERVED)).toBe('permanent');
  });

  it('ignores unrelated errors', () => {
    expect(parseCliVersionRequirement('API Error: 400 invalid_request_error')).toBeNull();
    expect(parseCliVersionRequirement(null)).toBeNull();
  });
});
