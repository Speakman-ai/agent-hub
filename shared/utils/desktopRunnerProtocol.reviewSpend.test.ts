import { describe, expect, it } from 'vitest';
import {
  MAX_REVIEW_SPEND_RESULTS,
  parseHubToRunnerFrame,
  parseReviewSpend,
} from './desktopRunnerProtocol';

const turn = {
  type: 'turn',
  turnId: 't1',
  sessionId: 's1',
  remoteProjectId: 'p1',
  agentId: 'rev',
  engine: 'claude-code',
  model: 'opus',
  message: 'PROMPT',
  systemPrompt: 'SYS',
  cliSessionId: null,
  review: { userPrompt: 'PROMPT', reviewCorpus: null, tailReminder: 'TAIL' },
};
const tokens = {
  inputTokens: 100,
  cachedInputTokens: 2000,
  cacheWriteTokens: null,
  outputTokens: 50,
};

describe('review spend', () => {
  it('keeps reportSpend on a review turn, and leaves it off when not sent', () => {
    const asked = parseHubToRunnerFrame({ ...turn, review: { ...turn.review, reportSpend: true } });
    expect(asked.ok && asked.frame).toMatchObject({ review: { reportSpend: true } });
    const plain = parseHubToRunnerFrame(turn);
    expect(plain.ok && plain.frame.type === 'turn' && plain.frame.review).not.toHaveProperty(
      'reportSpend',
    );
  });

  it('parses the figures and drops anything else in them', () => {
    const spend = { threadId: 'th', results: [{ costUsd: 0.42, ...tokens, spendTokens: tokens }] };
    expect(
      parseReviewSpend({ ...spend, results: [{ ...spend.results[0], text: 'no', type: 'x' }] }),
    ).toEqual(spend);
  });

  it('reads an app that sends none as nothing reported', () => {
    for (const raw of [undefined, null, {}, [], { threadId: null, results: [] }]) {
      expect(parseReviewSpend(raw)).toBeNull();
    }
  });

  it.each([
    ['negative cost', { costUsd: -1 }],
    ['absurd cost', { costUsd: 1e9 }],
    ['NaN cost', { costUsd: NaN }],
    ['infinite cost', { costUsd: Infinity }],
    ['text cost', { costUsd: '0.42' }],
    ['negative tokens', { costUsd: 1, inputTokens: -5 }],
    ['fractional tokens', { costUsd: 1, outputTokens: 1.5 }],
    ['absurd tokens', { costUsd: 1, outputTokens: 1e15 }],
    ['bad ledger counts', { costUsd: null, spendTokens: { ...tokens, cachedInputTokens: -1 } }],
    ['ledger counts of the wrong type', { costUsd: 1, spendTokens: 7 }],
  ])('rejects the whole report on a %s', (_what, bad) => {
    expect(parseReviewSpend({ threadId: null, results: [{ costUsd: 1 }, bad] })).toBeNull();
  });

  it('rejects a bad thread id and too many results', () => {
    expect(parseReviewSpend({ threadId: 7, results: [{ costUsd: 1 }] })).toBeNull();
    const results = Array.from({ length: MAX_REVIEW_SPEND_RESULTS + 1 }, () => ({ costUsd: 1 }));
    expect(parseReviewSpend({ threadId: null, results })).toBeNull();
  });
});
