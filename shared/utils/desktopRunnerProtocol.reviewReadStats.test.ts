import { describe, expect, it } from 'vitest';
import { parseHubToRunnerFrame, parseReviewReadStats } from './desktopRunnerProtocol';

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

describe('review read counts', () => {
  it('keeps reportReadStats on a review turn, and leaves it off when not sent', () => {
    const asked = parseHubToRunnerFrame({
      ...turn,
      review: { ...turn.review, reportReadStats: true },
    });
    expect(asked.ok && asked.frame).toMatchObject({ review: { reportReadStats: true } });
    const plain = parseHubToRunnerFrame(turn);
    expect(plain.ok).toBe(true);
    if (plain.ok && plain.frame.type === 'turn') {
      expect(plain.frame.review).not.toHaveProperty('reportReadStats');
    }
  });

  it('parses the counts a newer app sends', () => {
    expect(parseReviewReadStats({ readAttempts: 3, readSuccesses: 0, sandboxDenials: 3 })).toEqual({
      readAttempts: 3,
      readSuccesses: 0,
      sandboxDenials: 3,
    });
  });

  it('reads an older app with no counts as unknown', () => {
    expect(parseReviewReadStats(undefined)).toBeNull();
    expect(parseReviewReadStats(null)).toBeNull();
  });

  it('rejects malformed counts as unknown', () => {
    expect(parseReviewReadStats({ readAttempts: 1, readSuccesses: 1 })).toBeNull();
    expect(
      parseReviewReadStats({ readAttempts: -1, readSuccesses: 0, sandboxDenials: 0 }),
    ).toBeNull();
    expect(
      parseReviewReadStats({ readAttempts: 1.5, readSuccesses: 0, sandboxDenials: 0 }),
    ).toBeNull();
    expect(
      parseReviewReadStats({ readAttempts: 1, readSuccesses: 1, sandboxDenials: 1 }),
    ).toBeNull();
    expect(parseReviewReadStats([1, 0, 1])).toBeNull();
  });
});
