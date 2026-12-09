/**
 * The allowlist gate against the real gitleaks: Go's regexp decides what is
 * refused, so patterns the TypeScript pre-check reads differently are still
 * caught. Skipped where gitleaks is not installed.
 */
import '../../test/setup.js';
import { existsSync } from 'fs';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import { checkAllowlistEntries, type AllowlistEntry } from './allowlist-gitleaks.js';

const path = (pattern: string): AllowlistEntry => ({ source: 'repo', kind: 'path', pattern });
const secret = (pattern: string): AllowlistEntry => ({
  source: 'repo',
  kind: 'regex',
  pattern,
  target: 'secret',
});

describe.skipIf(!existsSync(config.gitleaksBin))('checkAllowlistEntries (real gitleaks)', () => {
  it('keeps specific patterns and refuses ones that match everything or do not compile', async () => {
    const entries = [
      path('^docs/'),
      secret('(?i)example$'),
      { source: 'repo', kind: 'stopword', pattern: 'placeholder' } as AllowlistEntry,
      path('\\B?'),
      path('\\B{0}'),
      path('[\\x00-\\x{10FFFF}]'),
      path('\\A'),
      secret('\\z'),
      secret('(a{40}){40}'),
      secret('(?=a)'),
      path('^AKIA|^(.*){100}!$'),
    ];
    const check = await checkAllowlistEntries(entries, { bin: config.gitleaksBin });
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(Object.fromEntries(check.refused)).toEqual({
      3: 'would match every file',
      4: 'would match every file',
      5: 'would match every file',
      6: 'would match every file',
      7: 'would match every secret',
      8: 'is not a pattern gitleaks accepts',
      9: 'is not a pattern gitleaks accepts',
    });
  }, 60_000);
});
