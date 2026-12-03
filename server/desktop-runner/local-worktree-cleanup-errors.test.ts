/**
 * A worktree removal must never turn an error into a final answer: the Hub
 * deletes its cleanup entry on `missing`, `refused` or `kept-*`, so a lookup
 * that failed (permissions, I/O) has to throw and be reported as `failed`.
 */
import { vi } from 'vitest';
import path from 'node:path';

const failing = vi.hoisted(() => ({ path: '', code: 'EACCES' }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((p: string, ...rest: unknown[]) => {
    if (failing.path && p === failing.path) {
      const err = new Error(`${failing.code}: lstat '${p}'`) as NodeJS.ErrnoException;
      err.code = failing.code;
      throw err;
    }
    return (real.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, lstatSync }, lstatSync };
});

const { localSessionWorktreePath, removeLocalSessionWorktree } =
  await import('./local-worktree.js');

const SESSION = '1234abcd-0000-4000-8000-000000000000';
const ROOT = path.join('/tmp', 'no-such-runner-root');

describe('removeLocalSessionWorktree on a failed lookup', () => {
  afterEach(() => {
    failing.path = '';
  });

  for (const code of ['EACCES', 'EIO', 'EPERM']) {
    it(`throws on ${code} instead of answering missing`, async () => {
      failing.code = code;
      failing.path = localSessionWorktreePath(ROOT, 'proj', SESSION);
      await expect(
        removeLocalSessionWorktree({
          rootDir: ROOT,
          projectId: 'proj',
          sessionId: SESSION,
          worktreeName: 'session-1234abcd',
        }),
      ).rejects.toMatchObject({ code });
    });
  }

  it('answers missing only when nothing is there', async () => {
    await expect(
      removeLocalSessionWorktree({
        rootDir: ROOT,
        projectId: 'proj',
        sessionId: SESSION,
        worktreeName: 'session-1234abcd',
      }),
    ).resolves.toEqual({ outcome: 'missing' });
  });
});
