import { execFileSync } from 'child_process';
import { readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { BANNED_TOKENS_PATH, findBannedTokens, parseBannedTokens } from './banned-tokens.js';

/**
 * Guard against internal-only identifiers (the private project name and org
 * handle) anywhere in the tracked tree or in this branch's commit messages.
 * The tokens live as hashes in `.agent-hub/banned-tokens.json`, so nothing here
 * names them.
 *
 * Only the branch's own commits are scanned: history already on main is
 * cleaned by `scripts/history-scrub/`, and the Hub checks the merge commits it
 * writes against the same list (`native-pr/commit-message-check.ts`). Scanning
 * main here would fail every branch for a commit none of them wrote.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = parseBannedTokens(readFileSync(join(REPO_ROOT, BANNED_TOKENS_PATH), 'utf8'));

const MAX_FILE_BYTES = 4 * 1024 * 1024;

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

describe('no internal provenance leaks', () => {
  it('has a ban list to check against', () => {
    expect(BANNED.length).toBeGreaterThan(0);
  });

  it('no tracked file contains an internal-only identifier', () => {
    const offenders: string[] = [];
    for (const rel of git(['ls-files', '-z']).split('\0').filter(Boolean)) {
      const abs = join(REPO_ROOT, rel);
      let buf: Buffer;
      try {
        if (statSync(abs).size > MAX_FILE_BYTES) continue;
        buf = readFileSync(abs);
      } catch {
        continue; // deleted in the working tree, or a submodule/dir entry
      }
      if (buf.includes(0)) continue; // binary
      const hits = findBannedTokens(rel + '\n' + buf.toString('utf8'), BANNED);
      if (hits.length) offenders.push(`${rel} [${hits.join(', ')}]`);
    }
    expect(offenders, `Internal identifiers found in:\n${offenders.join('\n')}`).toEqual([]);
    // Reads every tracked file: 4s on a fast machine, over 13s on a loaded one.
  }, 60_000);

  it('no commit message on this branch contains an internal-only identifier', () => {
    let range = ['-1', 'HEAD'];
    try {
      git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']);
      range = ['refs/remotes/origin/main..HEAD'];
    } catch {
      // No origin/main in this clone (shallow CI checkout): check HEAD only.
    }
    const log = git(['log', ...range, '--format=%H%x00%B%x00']);
    const parts = log.split('\0');
    const offenders: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const sha = parts[i].trim();
      const hits = findBannedTokens(parts[i + 1], BANNED);
      if (hits.length) offenders.push(`${sha.slice(0, 12)} [${hits.join(', ')}]`);
    }
    expect(
      offenders,
      `Internal identifiers found in commit messages:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
