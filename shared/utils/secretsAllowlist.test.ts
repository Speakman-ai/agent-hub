import { describe, it, expect } from 'vitest';
import {
  allowlistDraftErrors,
  allowlistEntryError,
  allowlistFromDraft,
  allowlistSuppressedCounts,
  hubAllowlistReason,
  repoAllowlistSuppressedCount,
  validateSecretsAllowlist,
} from './secretsAllowlist';

describe('allowlistEntryError', () => {
  it('accepts ordinary Go patterns, inline flags and named groups', () => {
    for (const p of ['^docs/', '(?i)example$', 'test/fixtures/.*\\.json$', '(?P<x>abc)\\d{3}']) {
      expect(allowlistEntryError('path', p)).toBeNull();
    }
    expect(allowlistEntryError('stopword', 'placeholder')).toBeNull();
  });

  it('rejects patterns that match everything', () => {
    for (const p of ['.*', '.', '.+', '^.*$', '\\S', '(?s).*', '[\\s\\S]', 'x?']) {
      expect(allowlistEntryError('path', p)).toMatch(/every file/);
    }
    expect(allowlistEntryError('regex', '[A-Za-z0-9]')).toMatch(/every secret/);
  });

  it('rejects empty, oversized, control and non-RE2 patterns', () => {
    expect(allowlistEntryError('path', '')).toBe('is empty');
    expect(allowlistEntryError('path', '   ')).toBe('is empty');
    expect(allowlistEntryError('path', 'a'.repeat(201))).toMatch(/longer than/);
    expect(allowlistEntryError('path', 'a\nb')).toMatch(/control/);
    expect(allowlistEntryError('regex', '(?=a)b')).toMatch(/lookaround/);
    expect(allowlistEntryError('regex', '(a)\\1')).toMatch(/does not support/);
    expect(allowlistEntryError('regex', '\\u0041')).toMatch(/does not support/);
    expect(allowlistEntryError('regex', 'a{1001}')).toMatch(/over 1000/);
    expect(allowlistEntryError('regex', '(a')).toMatch(/unclosed/);
    expect(allowlistEntryError('path', '**')).toMatch(/nothing to repeat/);
    expect(allowlistEntryError('stopword', 'abc')).toMatch(/at least 4/);
    expect(allowlistEntryError('path', 7)).toBe('must be a string');
  });
});

describe('validateSecretsAllowlist', () => {
  it('normalizes and de-duplicates', () => {
    expect(
      validateSecretsAllowlist({ useRepoAllowlist: false, paths: ['^a/', '^a/'], regexes: [] }),
    ).toEqual({ ok: true, value: { useRepoAllowlist: false, paths: ['^a/'] } });
  });

  it('names the bad entry', () => {
    const out = validateSecretsAllowlist({ paths: ['^ok/', '.*'] });
    expect(out).toEqual({
      ok: false,
      error: 'securityScan.secretsAllowlist.paths[1] would match every file',
    });
    expect(validateSecretsAllowlist({ extend: {} }).ok).toBe(false);
    expect(validateSecretsAllowlist([]).ok).toBe(false);
  });
});

describe('editor draft', () => {
  it('reports errors by line and builds the PATCH value', () => {
    expect(allowlistDraftErrors('path', '^docs/\n\n.*')).toEqual([
      'Line 3: would match every file',
    ]);
    expect(
      allowlistFromDraft({
        useRepoAllowlist: false,
        paths: '^docs/\n^docs/\n',
        regexes: '',
        stopwords: ' \n',
      }),
    ).toEqual({ paths: ['^docs/'] });
    expect(
      allowlistFromDraft({ useRepoAllowlist: false, paths: '', regexes: '', stopwords: '' }),
    ).toBeNull();
  });

  it("counts allowlist dismissals per reason, ignoring a person's", () => {
    const counts = allowlistSuppressedCounts([
      {
        status: 'dismissed',
        dismissed_by: 'allowlist',
        dismiss_reason: hubAllowlistReason('path', '^docs/'),
      },
      {
        status: 'dismissed',
        dismissed_by: 'allowlist',
        dismiss_reason: hubAllowlistReason('path', '^docs/'),
      },
      {
        status: 'dismissed',
        dismissed_by: 'allowlist',
        dismiss_reason: 'allowlisted: repo .gitleaks.toml path 0123456789',
      },
      {
        status: 'dismissed',
        dismissed_by: 'u1',
        dismiss_reason: hubAllowlistReason('path', '^docs/'),
      },
    ]);
    expect(counts.get('allowlisted: path ^docs/')).toBe(2);
    expect(repoAllowlistSuppressedCount(counts)).toBe(1);
  });
});
