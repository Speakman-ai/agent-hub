import { describe, expect, it } from 'vitest';
import {
  parseHubToRunnerFrame,
  TURN_RULES_MAX_TOTAL_BYTES,
  turnRulesFitTransport,
} from './desktopRunnerProtocol';

const rule = {
  name: 'personal:terse',
  source: 'personal',
  path: '',
  description: 'Keep it short',
  globs: ['server/**'],
  alwaysApply: false,
  mode: 'auto',
  bytes: 5,
  parseError: null,
  body: 'TERSE',
};

const turn = {
  type: 'turn',
  turnId: 't1',
  sessionId: 's1',
  remoteProjectId: 'p1',
  agentId: 'a1',
  engine: 'codex-cli',
  model: null,
  message: 'hi',
  systemPrompt: 'prompt',
  cliSessionId: null,
};

describe('turn rules', () => {
  it("carries the owner's personal rules and the card description", () => {
    const rules = { personalRules: [rule], cardDescription: 'Edit server/chat.ts' };
    const parsed = parseHubToRunnerFrame(JSON.stringify({ ...turn, rules }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.frame.type === 'turn') expect(parsed.frame.rules).toEqual(rules);
  });

  it('refuses a rule that is not personal or has an unknown mode', () => {
    const bad = (r: Record<string, unknown>) =>
      parseHubToRunnerFrame(
        JSON.stringify({ ...turn, rules: { personalRules: [r], cardDescription: null } }),
      ).ok;
    expect(bad({ ...rule, name: 'CLAUDE.md' })).toBe(false);
    expect(bad({ ...rule, mode: 'sometimes' })).toBe(false);
  });

  it('recomputes the size and pins source and path rather than trusting them', () => {
    const parsed = parseHubToRunnerFrame(
      JSON.stringify({
        ...turn,
        rules: {
          personalRules: [{ ...rule, bytes: 1, source: 'agent-hub', path: '../x' }],
          cardDescription: null,
        },
      }),
    );
    expect(
      parsed.ok && parsed.frame.type === 'turn' && parsed.frame.rules?.personalRules[0],
    ).toMatchObject({
      bytes: 5,
      source: 'personal',
      path: '',
    });
  });

  it('accepts exactly what turnRulesFitTransport lets through, by size rather than count', () => {
    const make = (count: number, body: string) =>
      Array.from({ length: count }, (_, i) => ({ ...rule, name: `personal:r${i}`, body }));
    const fits = { personalRules: make(1000, 'x'), cardDescription: null };
    expect(turnRulesFitTransport(fits as never)).toBe(true);
    expect(parseHubToRunnerFrame(JSON.stringify({ ...turn, rules: fits })).ok).toBe(true);

    const body = 'y'.repeat(30 * 1024);
    const count = Math.ceil(TURN_RULES_MAX_TOTAL_BYTES / body.length) + 1;
    const over = { personalRules: make(count, body), cardDescription: null };
    expect(turnRulesFitTransport(over as never)).toBe(false);
    expect(parseHubToRunnerFrame(JSON.stringify({ ...turn, rules: over })).ok).toBe(false);
  });
});
