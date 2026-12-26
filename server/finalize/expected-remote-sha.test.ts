import { chmodSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveExpectedRemoteSha } from './push-and-create-pr.js';

/** A `git` on PATH that prints `stderr` and exits 128. */
function failingGit(stderr: string): { cwd: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-lease-'));
  const bin = path.join(dir, 'git');
  writeFileSync(bin, `#!/bin/sh\necho "${stderr}" >&2\nexit 128\n`);
  chmodSync(bin, 0o755);
  return { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` } };
}

describe('resolveExpectedRemoteSha', () => {
  it('throws when this machine could not ask the remote', async () => {
    const { cwd, env } = failingGit('error: cannot fork() for child');
    await expect(resolveExpectedRemoteSha(cwd, 'feat', env)).rejects.toThrow(/cannot fork/);
  });

  it('reads any other failure as an unknown branch', async () => {
    const { cwd, env } = failingGit('fatal: Authentication failed');
    await expect(resolveExpectedRemoteSha(cwd, 'feat', env)).resolves.toBeNull();
  });
});
