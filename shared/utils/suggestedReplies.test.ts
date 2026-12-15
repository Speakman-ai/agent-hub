import { describe, expect, it, vi } from 'vitest';
import {
  chipsVisible,
  extractSuggestedReplies,
  restoreChipsOnFailedSend,
  latestSuggestedReplies,
  parseSuggestedRepliesPayload,
  stripSuggestedReplies,
} from './suggestedReplies';

const FENCE = '```';

describe('parseSuggestedRepliesPayload', () => {
  it('reads a JSON array of strings', () => {
    expect(parseSuggestedRepliesPayload('["Yes", "No", "Not now"]')).toEqual([
      'Yes',
      'No',
      'Not now',
    ]);
  });

  it('accepts a {replies} envelope, label objects, and a trailing comma', () => {
    expect(parseSuggestedRepliesPayload('{"replies": [{"label": "Submit it"}, "Wait",]}')).toEqual([
      'Submit it',
      'Wait',
    ]);
  });

  it('drops blanks, duplicates and over-long entries and caps at four', () => {
    const long = 'x'.repeat(61);
    expect(
      parseSuggestedRepliesPayload(JSON.stringify(['a', ' ', 'A', long, 'b', 'c', 'd', 'e'])),
    ).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns null for non-lists and broken JSON', () => {
    expect(parseSuggestedRepliesPayload('{"question":"x"}')).toBeNull();
    expect(parseSuggestedRepliesPayload('["Yes"')).toBeNull();
    expect(parseSuggestedRepliesPayload('[]')).toBeNull();
  });
});

describe('extractSuggestedReplies', () => {
  it('strips a trailing fenced block and returns its replies', () => {
    const text = `Nova Credit's application is ready. Should I submit it?\n\n${FENCE}agenthub:suggest-replies\n["Yes", "No", "Not now"]\n${FENCE}`;
    expect(extractSuggestedReplies(text)).toEqual({
      strippedText: "Nova Credit's application is ready. Should I submit it?",
      replies: ['Yes', 'No', 'Not now'],
    });
  });

  it('accepts tildes and the naked XML tag', () => {
    expect(
      extractSuggestedReplies('Go?\n~~~agenthub:suggest-replies\n["Go"]\n~~~').replies,
    ).toEqual(['Go']);
    expect(
      extractSuggestedReplies(
        'Go?\n<agenthub:suggest-replies>["Go","Stop"]</agenthub:suggest-replies>',
      ),
    ).toEqual({ strippedText: 'Go?', replies: ['Go', 'Stop'] });
  });

  it('hides an unterminated block while it streams, with no chips yet', () => {
    const text = `Submit it?\n\n${FENCE}agenthub:suggest-replies\n["Yes", "N`;
    expect(extractSuggestedReplies(text)).toEqual({ strippedText: 'Submit it?', replies: [] });
  });

  it('strips a malformed block but offers no chips', () => {
    const text = `Submit?\n${FENCE}agenthub:suggest-replies\nyes or no\n${FENCE}`;
    expect(extractSuggestedReplies(text)).toEqual({ strippedText: 'Submit?', replies: [] });
  });

  it('leaves a documented example inside another fence alone', () => {
    const nested = `Use this:\n${FENCE}\`markdown\n${FENCE}agenthub:suggest-replies\n["Yes"]\n${FENCE}\n${FENCE}\``;
    expect(extractSuggestedReplies(nested)).toEqual({ strippedText: nested, replies: [] });
  });

  it('does not match a longer token', () => {
    const text = `${FENCE}agenthub:suggest-replies-preview\n["Yes"]\n${FENCE}`;
    expect(extractSuggestedReplies(text)).toEqual({ strippedText: text, replies: [] });
  });

  it('returns text unchanged when there is no block', () => {
    expect(extractSuggestedReplies('  plain  ')).toEqual({
      strippedText: '  plain  ',
      replies: [],
    });
    expect(stripSuggestedReplies(null)).toBeNull();
  });

  it('handles CRLF line endings', () => {
    const text = `Ok?\r\n${FENCE}agenthub:suggest-replies\r\n["Ok"]\r\n${FENCE}\r\n`;
    expect(extractSuggestedReplies(text).replies).toEqual(['Ok']);
  });
});

describe('latestSuggestedReplies', () => {
  const ask = {
    id: 42,
    role: 'assistant',
    content: `Submit?\n${FENCE}agenthub:suggest-replies\n["Yes","No"]\n${FENCE}`,
  };

  it('offers chips keyed by the assistant message when it is the last visible one', () => {
    expect(latestSuggestedReplies([{ role: 'user', content: 'hi' }, ask])).toEqual({
      key: '42',
      replies: ['Yes', 'No'],
    });
  });

  it('clears once the user has replied', () => {
    expect(latestSuggestedReplies([ask, { role: 'user', content: 'Yes' }])).toEqual({
      key: null,
      replies: [],
    });
  });

  it('never offers chips from an older assistant message', () => {
    expect(latestSuggestedReplies([ask, { role: 'assistant', content: 'Done.' }]).replies).toEqual(
      [],
    );
  });

  it('skips hidden rows such as relay wakes', () => {
    const wake = { role: 'user', content: '## Relay update' };
    expect(latestSuggestedReplies([ask, wake], (m) => m === wake).replies).toEqual(['Yes', 'No']);
  });
});

describe('chip consumption', () => {
  it('hides chips once their key is consumed and shows a new reply set', () => {
    expect(chipsVisible('42', null)).toBe(true);
    expect(chipsVisible('42', '42')).toBe(false);
    expect(chipsVisible('43', '42')).toBe(true);
    expect(chipsVisible(null, null)).toBe(false);
  });

  it('restores only when the send reports it did not leave the client', async () => {
    const restore = vi.fn();
    restoreChipsOnFailedSend(true, restore);
    restoreChipsOnFailedSend(undefined, restore);
    restoreChipsOnFailedSend(Promise.resolve(true), restore);
    await Promise.resolve();
    await Promise.resolve();
    expect(restore).not.toHaveBeenCalled();
    restoreChipsOnFailedSend(false, restore);
    restoreChipsOnFailedSend(Promise.resolve(false), restore);
    restoreChipsOnFailedSend(Promise.reject(new Error('upload')), restore);
    await new Promise((r) => setTimeout(r, 0));
    expect(restore).toHaveBeenCalledTimes(3);
  });
});
