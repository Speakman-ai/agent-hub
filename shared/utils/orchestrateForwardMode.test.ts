import { describe, expect, it } from 'vitest';
import {
  SESSION_FORWARD_BUILD_MODES,
  SESSION_FORWARD_WORKFLOW_MODES,
} from './extractForwardBlocks';
import {
  autoStartForwardMode,
  autoStartModeLabel,
  forwardCardMode,
  orchestrateLaunchMode,
  startedForwardMode,
} from './orchestrateForwardMode';

describe('forwardCardMode', () => {
  const build = SESSION_FORWARD_BUILD_MODES;

  it("uses the Orchestrate chat's Default build over the agent's suggestion", () => {
    expect(
      forwardCardMode({
        allowed: build,
        chosen: null,
        suggested: 'manual',
        orchestrating: true,
        railMode: 'push',
      }),
    ).toBe('push');
  });

  it('keeps a choice made on the card', () => {
    expect(
      forwardCardMode({
        allowed: build,
        chosen: 'review',
        suggested: 'manual',
        orchestrating: true,
        railMode: 'push',
      }),
    ).toBe('review');
  });

  it("keeps the agent's suggestion outside Orchestrate", () => {
    expect(
      forwardCardMode({
        allowed: build,
        chosen: null,
        suggested: 'merge',
        orchestrating: false,
        railMode: 'push',
      }),
    ).toBe('merge');
  });

  it('resolves to consult for a workflow target', () => {
    expect(orchestrateLaunchMode(SESSION_FORWARD_WORKFLOW_MODES, 'push')).toBe('consult');
    expect(
      forwardCardMode({
        allowed: SESSION_FORWARD_WORKFLOW_MODES,
        chosen: null,
        suggested: 'consult',
        orchestrating: true,
        railMode: 'merge',
      }),
    ).toBe('consult');
  });
});

describe('startedForwardMode', () => {
  it("prefers the server's started mode over the requested one", () => {
    expect(startedForwardMode('manual', 'push')).toBe('manual');
  });

  it('falls back to the request only when the server sent no usable mode', () => {
    expect(startedForwardMode(undefined, 'push')).toBe('push');
    expect(startedForwardMode('autopilot', 'push')).toBe('push');
  });
});

describe('epic worker level on a forward card', () => {
  const build = SESSION_FORWARD_BUILD_MODES;

  it("takes the epic's level over Default build, and a card choice over both", () => {
    const base = { allowed: build, suggested: 'manual' as const, orchestrating: true };
    expect(forwardCardMode({ ...base, chosen: null, railMode: 'manual', epicMode: 'merge' })).toBe(
      'merge',
    );
    expect(
      forwardCardMode({ ...base, chosen: 'review', railMode: 'manual', epicMode: 'merge' }),
    ).toBe('review');
    expect(forwardCardMode({ ...base, chosen: null, railMode: 'push', epicMode: null })).toBe(
      'push',
    );
    expect(autoStartForwardMode(build, 'manual', 'merge')).toBe('merge');
    expect(autoStartForwardMode(build, 'push', null)).toBe('push');
  });

  it('labels an epic level as coming from the epic', () => {
    expect(autoStartModeLabel('Auto Merge', 'merge')).toBe('Auto Merge (from epic)');
    expect(autoStartModeLabel('Build', null)).toBe('Build');
  });
});
