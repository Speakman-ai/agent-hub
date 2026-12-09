import { describe, it, expect } from 'vitest';
import { compileGoRegex } from './goRegexLite';
import { allowlistEntryError, validateSecretsAllowlist } from './secretsAllowlist';

const re = (p: string) => {
  const c = compileGoRegex(p);
  if (!c.ok) throw new Error(c.error);
  return c.re;
};

describe('compileGoRegex', () => {
  it('uses Go semantics for anchors', () => {
    expect(re('\\Aab').test('abc')).toBe(true);
    expect(re('\\Aab').test('xab')).toBe(false);
    expect(re('ab\\z').test('xab')).toBe(true);
    expect(re('ab\\z').test('ab\n')).toBe(false);
    // Without (?m), $ is end of text, not before a final newline.
    expect(re('ab$').test('ab\n')).toBe(false);
    expect(re('(?m)ab$').test('ab\nc')).toBe(true);
    expect(re('^b').test('a\nb')).toBe(false);
    expect(re('(?m)^b').test('a\nb')).toBe(true);
    expect(re('\\bkey\\b').test('a key here')).toBe(true);
    expect(re('\\bkey\\b').test('akeys')).toBe(false);
  });

  it('matches classes, alternation, repeats and flags', () => {
    expect(re('^[a-c]{2,3}$').test('abc')).toBe(true);
    expect(re('^[a-c]{2,3}$').test('abcd')).toBe(false);
    expect(re('[^0-9]').test('123')).toBe(false);
    expect(re('[\\d_]+x').test('9_x')).toBe(true);
    expect(re('(?i)akia').test('AKIA')).toBe(true);
    expect(re('(?i:a)B').test('Ab')).toBe(false);
    expect(re('(?P<n>foo|bar)\\.ts$').test('src/bar.ts')).toBe(true);
    expect(re('a.c').test('a\nc')).toBe(false);
    expect(re('(?s)a.c').test('a\nc')).toBe(true);
    expect(re('\\x41\\x{42}').test('AB')).toBe(true);
    expect(re('a{,2}').test('a{,2}')).toBe(true);
  });

  it('refuses syntax outside the subset or invalid in Go', () => {
    for (const p of [
      '(?=a)',
      '(a)\\1',
      '\\pL',
      '[[:alpha:]]',
      '\\Qa\\E',
      'a**',
      '*a',
      'a{1001}',
      '(a',
      'a)',
      '[a',
      '\\',
    ]) {
      expect(compileGoRegex(p).ok).toBe(false);
    }
  });

  it('runs a catastrophic-backtracking pattern in linear time', () => {
    const start = Date.now();
    expect(re('^(.*){100}!$').test('x'.repeat(40))).toBe(false);
    expect(re('(a+)+$').test('a'.repeat(5000) + 'b')).toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('repeated assertions and hex class ranges', () => {
  it('keeps the repeat on an assertion, as Go does', () => {
    expect(re('^\\B?$').test('')).toBe(true);
    expect(re('a\\B{0}b').test('ab')).toBe(true);
    expect(re('a\\B?b').test('ab')).toBe(true);
    expect(re('a\\b*b').test('ab')).toBe(true);
    expect(re('a\\b+b').test('ab')).toBe(false);
  });

  it('reads hex escapes in a class as code points, so ranges work', () => {
    expect(re('^[\\x00-\\x{10FFFF}]$').test('é')).toBe(true);
    expect(re('[\\x41-\\x43]').test('B')).toBe(true);
    expect(re('[\\x41-\\x43]').test('D')).toBe(false);
    expect(compileGoRegex('[\\d-z]').ok).toBe(false);
    expect(compileGoRegex('\\x{110000}').ok).toBe(false);
  });

  it('refuses these forms when they would match everything', () => {
    for (const p of ['\\B?', '\\B{0}', '\\b*', '[\\x00-\\x{10FFFF}]', '[\\x{20}-\\x{7e}]']) {
      expect(allowlistEntryError('path', p)).toMatch(/every file/);
      expect(allowlistEntryError('regex', p)).toMatch(/every secret/);
    }
  });
});

describe('nested repeat limit', () => {
  it('refuses nested counts whose product passes 1000, as Go does', () => {
    for (const p of ['(a{40}){40}', '(a{2}){501}', '((a{10}){10}){11}', '(a{0,2}){501}']) {
      expect(compileGoRegex(p).ok).toBe(false);
    }
    for (const p of [
      '(a{30}){30}',
      '(a{2}){500}',
      '((a{10}){10}){10}',
      '(a*){1000}',
      '(a{2,}){500}',
    ]) {
      expect(compileGoRegex(p).ok).toBe(true);
    }
    expect(validateSecretsAllowlist({ regexes: ['(a{40}){40}'] }).ok).toBe(false);
  });
});

describe('allowlistEntryError with Go anchors', () => {
  it('refuses patterns that match everything through Go-only syntax', () => {
    expect(allowlistEntryError('path', '\\A')).toMatch(/every file/);
    expect(allowlistEntryError('regex', '\\z')).toMatch(/every secret/);
    expect(allowlistEntryError('path', '(?s)\\A.*')).toMatch(/every file/);
  });

  it('returns quickly for a pattern that backtracks in JavaScript', () => {
    const start = Date.now();
    allowlistEntryError('regex', '^AKIA|^(.*){100}!$');
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
