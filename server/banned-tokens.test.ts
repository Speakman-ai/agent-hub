import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import {
  findBannedTokens,
  MAX_TOKEN_LENGTH,
  MAX_TOKENS,
  parseBannedTokens,
  redactBannedTokens,
  rollingHash,
  type BannedToken,
} from './banned-tokens.js';

const probe: BannedToken[] = [
  {
    sha256: createHash('sha256').update('acmetracker').digest('hex'),
    length: 'acmetracker'.length,
    rolling: rollingHash('acmetracker'),
    label: 'probe',
  },
];

describe('findBannedTokens', () => {
  it('matches a banned token in any casing or separator', () => {
    for (const text of [
      'acmetracker',
      'AcmeTracker',
      'ACME_TRACKER_ENV',
      'the acme-tracker label',
      'Acme Tracker',
      'https://hub.acmetracker.io/#/chat',
    ]) {
      expect(findBannedTokens(text, probe), text).toEqual(['probe']);
    }
  });

  it('matches the token with a prefix or suffix glued on', () => {
    for (const text of [
      'AcmeTrackerDev',
      'acmetracker-dev agent',
      'ACME_TRACKER_CLIENT',
      'myacmetracker',
      'MyAcme Tracker',
      'x acmetrackers y',
      'the acme-trackerclient build',
      'Acme\n * TrackerDev',
      'one\nAcmeTrackerApp',
    ]) {
      expect(findBannedTokens(text, probe), text).toEqual(['probe']);
    }
  });

  it('finds the token at every offset of a long word', () => {
    for (let pad = 0; pad < 20; pad++) {
      const text = 'x'.repeat(pad) + 'acmetracker' + 'y'.repeat(20 - pad);
      expect(findBannedTokens(text, probe), text).toEqual(['probe']);
    }
  });

  it('does not match near misses or unrelated text', () => {
    expect(findBannedTokens('acme tracking', probe)).toEqual([]);
    expect(findBannedTokens('acme x tracker', probe)).toEqual([]);
    expect(findBannedTokens('', probe)).toEqual([]);
  });
});

describe('redactBannedTokens', () => {
  it('replaces every spelling and leaves the text around it', () => {
    const text = 'Fix AcmeTrackerDev, acme-tracker and https://hub.acmetracker.io/x now';
    const out = redactBannedTokens(text, probe);
    expect(out).toEqual({
      text: 'Fix [redacted]Dev, [redacted] and https://hub.[redacted].io/x now',
      labels: ['probe'],
    });
    expect(findBannedTokens(out.text, probe)).toEqual([]);
  });

  it('keeps line breaks inside a match, so a subject stays apart from its body', () => {
    expect(redactBannedTokens('Fix Acme\n\nTracker sync', probe).text).toBe(
      'Fix [redacted]\n\n sync',
    );
  });

  it('collapses overlapping matches', () => {
    const token = (word: string): BannedToken => ({
      sha256: createHash('sha256').update(word).digest('hex'),
      length: word.length,
      rolling: rollingHash(word),
      label: word,
    });
    expect(redactBannedTokens('x abab ab y', [token('aba')])).toEqual({
      text: 'x [redacted]b y',
      labels: ['aba'],
    });
  });

  it('keeps offsets right after characters whose lowercase form is longer', () => {
    expect(redactBannedTokens('\u0130\u0130 Acme Tracker end', probe).text).toBe(
      '\u0130\u0130 [redacted] end',
    );
  });

  it('returns clean text unchanged', () => {
    const text = 'Acme tracking\n\n- one\n- two\n';
    expect(redactBannedTokens(text, probe)).toEqual({ text, labels: [] });
    expect(redactBannedTokens('AcmeTracker', [])).toEqual({ text: 'AcmeTracker', labels: [] });
  });
});

describe('parseBannedTokens', () => {
  it('round-trips a valid list', () => {
    expect(parseBannedTokens(JSON.stringify({ tokens: probe }))).toEqual(probe);
  });

  it('rejects a list whose size would stall the synchronous matcher', () => {
    const list = (length: number, count = 1) =>
      JSON.stringify({ tokens: Array(count).fill({ ...probe[0], length }) });
    expect(parseBannedTokens(list(MAX_TOKEN_LENGTH, MAX_TOKENS))).toHaveLength(MAX_TOKENS);
    expect(() => parseBannedTokens(list(MAX_TOKEN_LENGTH + 1))).toThrow(/length/);
    expect(() => parseBannedTokens(list(1_000_000_000_000))).toThrow(/length/);
    expect(() => parseBannedTokens(list(11, MAX_TOKENS + 1))).toThrow(/more than/);
  });

  it('throws on a malformed list instead of skipping entries', () => {
    for (const raw of [
      'nope',
      'null',
      '[]',
      '{}',
      JSON.stringify({ tokens: [null] }),
      JSON.stringify({ tokens: [{ ...probe[0], sha256: 'abc' }] }),
      JSON.stringify({ tokens: [{ ...probe[0], length: 0 }] }),
      JSON.stringify({ tokens: [{ ...probe[0], rolling: -1 }] }),
      JSON.stringify({ tokens: [{ ...probe[0], label: '' }] }),
    ]) {
      expect(() => parseBannedTokens(raw), raw).toThrow();
    }
  });
});
