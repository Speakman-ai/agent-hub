import { describe, expect, it } from 'vitest';
import { findChatRule, isSameRule, normalizeRule } from './chat-rules.js';

describe('findChatRule', () => {
  it.each([
    ['Never use moment here.', 'Never use moment here.'],
    ['Looks good. But please don’t push to main!', "But please don't push to main!"],
    ['We use pnpm, not npm', 'We use pnpm, not npm'],
    ['no, always run the linter first', 'no, always run the linter first'],
    ['You keep adding comments to every line.', 'You keep adding comments to every line.'],
    ['I told you not to touch the lockfile', 'I told you not to touch the lockfile'],
    ['You should not edit generated files', 'You should not edit generated files'],
  ])('finds the rule in %j', (message, sentence) => {
    expect(findChatRule(message)).toEqual({ sentence, asksForRule: false });
  });

  it.each([
    'Can you add a settings page?',
    'The page never loads and it always crashes.',
    'Should we never use moment?',
    'Stop the preview',
    'You can not log in with the test account.',
    '> Never use moment\nWhat does this mean?',
    '```\nNever use moment\n```',
    `Never use moment. ${'This is a long brief. '.repeat(80)}`,
  ])('finds none in %j', (message) => {
    expect(findChatRule(message)).toBeNull();
  });

  it.each([
    ['Never push to main. Make this a rule.', 'Never push to main.'],
    ['Add a rule: never push to main', 'never push to main'],
    ['Make it a rule that we never push to main', 'we never push to main'],
  ])('sees that %j asks for a rule', (message, sentence) => {
    expect(findChatRule(message)).toEqual({ sentence, asksForRule: true });
  });

  it('keeps one sentence, without secrets and cut', () => {
    const found = findChatRule(
      `My name is Ana. Never print api_key=sk-ant-REDACTED in logs. Thanks`,
    );
    expect(found?.sentence).toMatch(/^Never print/);
    expect(found?.sentence).not.toMatch(/Ana|sk-ant|Thanks/);
    expect(findChatRule(`Never ${'x'.repeat(900)}`)?.sentence.length).toBe(300);
  });
});

describe('isSameRule', () => {
  const same = (a: string, b: string) => isSameRule(normalizeRule(a), normalizeRule(b));
  it('compares the words that matter', () => {
    expect(same('Never use moment here', 'please stop using moment')).toBe(true);
    expect(same('We use date-fns, not moment', "Don't use moment, use date-fns")).toBe(true);
    expect(same('Never push to main', 'Do not push to the main branch')).toBe(true);
    expect(same('Never use moment', 'Always use moment')).toBe(false);
    expect(same('We use pnpm, not npm', 'We use npm, not pnpm')).toBe(false);
    expect(same('Never use moment', 'Never push to main')).toBe(false);
  });
});
