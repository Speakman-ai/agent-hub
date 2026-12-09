import '../../test/setup.js';
import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runScannerMock } = vi.hoisted(() => ({ runScannerMock: vi.fn() }));
vi.mock('../scanner-exec.js', () => ({ runScanner: runScannerMock }));

import { PATH_PROBES, SECRET_PROBES } from '../../../shared/utils/secretsAllowlist.js';
import {
  checkAllowlistEntries,
  clearAllowlistCheckCache,
  hubAllowlistRefusal,
  type AllowlistEntry,
} from './allowlist-gitleaks.js';

const path = (pattern: string): AllowlistEntry => ({ source: 'hub', kind: 'path', pattern });

/**
 * A fake gitleaks: a template naming a pattern in `broken` fails the run;
 * otherwise each probe row gets the indexes `allow` picks for it.
 */
function fakeGitleaks(
  broken: string[],
  allow: (pattern: string, probe: 'path' | 'secret') => boolean,
) {
  runScannerMock.mockImplementation(async (opts: Record<string, unknown>) => {
    const tpl = readFileSync(opts.gitleaksReportTemplate as string, 'utf8');
    const patterns = [...tpl.matchAll(/mustRegexMatch ("(?:[^"\\]|\\.)*")/g)].map(
      (m) => JSON.parse(m[1]!) as string,
    );
    if (patterns.some((p) => broken.includes(p))) {
      return { ok: false, reason: 'failed', message: 'error parsing regexp' };
    }
    const idx = (probe: 'path' | 'secret') =>
      patterns.flatMap((p, i) => (allow(p, probe) ? [`${i},`] : [])).join('');
    return {
      ok: true,
      json: [
        ...PATH_PROBES.map(() => ({ Secret: 'path-probe-value', Allow: idx('path') })),
        ...SECRET_PROBES.map((s) => ({ Secret: s, Allow: idx('secret') })),
      ],
      exitCode: 0,
      stderr: '',
      skipped: [],
    };
  });
}

beforeEach(() => {
  runScannerMock.mockReset();
  clearAllowlistCheckCache();
});

describe('checkAllowlistEntries', () => {
  it('runs once when every entry compiles, and refuses one that matches every probe', async () => {
    fakeGitleaks([], (p) => p === 'everything');
    const out = await checkAllowlistEntries([path('^docs/'), path('everything')], { bin: 'g' });
    expect(out).toEqual({ ok: true, refused: new Map([[1, 'would match every file']]) });
    expect(runScannerMock).toHaveBeenCalledTimes(1);
    const opts = runScannerMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts.gitleaksConfigPath).toBeTruthy();
  });

  it('splits a failing run until each pattern gitleaks cannot compile stands alone', async () => {
    fakeGitleaks(['bad1', 'bad2'], () => false);
    const entries = ['a/', 'bad1', 'b/', 'c/', 'bad2'].map(path);
    const out = await checkAllowlistEntries(entries, { bin: 'g' });
    expect(out).toEqual({
      ok: true,
      refused: new Map([
        [1, 'is not a pattern gitleaks accepts'],
        [4, 'is not a pattern gitleaks accepts'],
      ]),
    });
  });

  it('reports a broken gitleaks instead of blaming the patterns', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'failed', message: 'boom' });
    const out = await checkAllowlistEntries([path('^docs/')], { bin: 'g' });
    expect(out.ok).toBe(false);
  });

  it('fails when the probe report is incomplete', async () => {
    runScannerMock.mockResolvedValue({ ok: true, json: [], exitCode: 0, stderr: '', skipped: [] });
    const out = await checkAllowlistEntries([path('^docs/')], { bin: 'g' });
    expect(out).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('passes unavailable through', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'missing' });
    expect(await checkAllowlistEntries([path('^docs/')], { bin: 'g' })).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
  });
});

describe('hubAllowlistRefusal', () => {
  it('names the first refused entry by its list and index', async () => {
    fakeGitleaks(['(a{40}){40}'], (p) => p === 'all');
    expect(
      await hubAllowlistRefusal(
        { paths: ['^docs/', 'all'], regexes: ['(a{40}){40}'] },
        { bin: 'g' },
      ),
    ).toBe('securityScan.secretsAllowlist.paths[1] would match every file');
    clearAllowlistCheckCache();
    expect(await hubAllowlistRefusal({ regexes: ['(a{40}){40}'] }, { bin: 'g' })).toBe(
      'securityScan.secretsAllowlist.regexes[0] is not a pattern gitleaks accepts',
    );
  });

  it('accepts when gitleaks cannot run here (scans check again)', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'missing' });
    expect(await hubAllowlistRefusal({ paths: ['^docs/'] }, { bin: 'g' })).toBeNull();
  });
});
