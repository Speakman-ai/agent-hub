import { describe, expect, it } from 'vitest';
import { WorktreeGitError } from './session-env/worktree-io.js';
import { execGit } from './finalize/branch-facts.js';
import { isTransientLocalError } from './transient-local-error.js';

const gitError = (stderr: string) =>
  new WorktreeGitError(['status', '--porcelain'], { stdout: '', stderr, exitCode: 128 });

describe('isTransientLocalError', () => {
  it.each([
    'fatal: unable to create threaded lstat: Resource temporarily unavailable',
    'error: cannot fork() for child: Resource temporarily unavailable',
    'git: 1: Cannot fork',
    "fatal: Unable to create '/wt/.git/index.lock': File exists.",
    'error: could not lock config file .git/config: File exists',
    'fatal: open /dev/null failed: Too many open files',
  ])('git printed: %s', (stderr) => {
    expect(isTransientLocalError(gitError(stderr))).toBe(true);
  });

  it.each(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'])('spawn failed with %s', (code) => {
    const err = Object.assign(new Error(`spawn git ${code}`), { code });
    expect(isTransientLocalError(err)).toBe(true);
    expect(isTransientLocalError(new Error('git push failed', { cause: err }))).toBe(true);
  });

  it.each([
    '! [rejected] feat -> feat (stale info)',
    'fatal: Authentication failed',
    "fatal: Unable to create '/wt/.git/index.lock': Permission denied",
  ])('not for: %s', (stderr) => {
    expect(isTransientLocalError(gitError(stderr))).toBe(false);
  });

  it('ignores the command line, which can carry a PR title', async () => {
    const err = await execGit(
      process.execPath,
      ['-e', 'console.error("denied"); process.exit(1)', 'Fix out of memory, Cannot fork'],
      {},
    ).catch((e: unknown) => e);
    expect(String(err)).toContain('Cannot fork');
    expect(isTransientLocalError(err)).toBe(false);
  });

  it('is false for nothing useful', () => {
    expect(isTransientLocalError(null)).toBe(false);
    expect(isTransientLocalError('EAGAIN')).toBe(false);
  });
});
