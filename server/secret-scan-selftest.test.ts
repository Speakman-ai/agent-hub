import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import config from './config.js';
import {
  fakeGithubToken,
  hasGithubChecksum,
  randomGithubToken,
} from './security-audit/github-token-samples.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

describe('secret scan of this repo', () => {
  it.each(['.agent-hub/ci.yaml', '.github/workflows/ci.yml'])(
    '%s runs the self-test before a scan that decodes',
    (file) => {
      expect(read(file)).toMatch(
        /node scripts\/secret-scan-selftest\.mjs \/tmp\/gitleaks\n\s+\/tmp\/gitleaks dir \. .*--max-decode-depth [1-9]/,
      );
    },
  );

  it('allows false positives by exact value only', () => {
    const { allowlists } = parse(read('.gitleaks.toml')) as {
      allowlists: { paths?: string[]; regexes?: string[]; targetRules?: string[] }[];
    };
    for (const list of allowlists) {
      for (const regex of list.regexes ?? [])
        expect(regex).toMatch(/^\^([^.*+?|[\](){}\\]|\\.)+\$$/);
    }
    const everyRule = allowlists.filter((l) => !l.targetRules).flatMap((l) => l.paths ?? []);
    expect(everyRule).toEqual(['(^|/)\\.git/']);
  });

  it.skipIf(!existsSync(config.gitleaksBin))('passes its self-test', () => {
    const run = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/secret-scan-selftest.mjs'), config.gitleaksBin],
      { encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});

describe('GitHub token samples', () => {
  it('gives random tokens GitHub’s checksum and fake ones a wrong one', () => {
    for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'] as const) {
      expect(hasGithubChecksum(randomGithubToken(prefix))).toBe(true);
      expect(fakeGithubToken(prefix)).toHaveLength(40);
      expect(hasGithubChecksum(fakeGithubToken(prefix))).toBe(false);
    }
  });
});
