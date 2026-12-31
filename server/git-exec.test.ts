import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  disableGitHelper,
  enableGitHelper,
  execGit,
  execGitBounded,
  gitExecStats,
  gitHelperPid,
} from './git-exec.js';

let repo: string;

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'git-exec-'));
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo]);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));
afterEach(async () => {
  disableGitHelper();
  await vi.waitFor(() => expect(gitHelperPid()).toBeUndefined());
});

async function startedHelper(): Promise<number> {
  enableGitHelper();
  await vi.waitFor(() => expect(gitHelperPid()).toBeDefined(), { timeout: 10_000 });
  return gitHelperPid()!;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (err) => err as NodeJS.ErrnoException & Record<string, unknown>,
  );

describe('execGit', () => {
  it('answers the same through the helper as when git is started directly', async () => {
    const calls: Array<[string[], Parameters<typeof execGit>[1]]> = [
      [['symbolic-ref', 'HEAD'], { cwd: repo }],
      [['var', 'GIT_AUTHOR_IDENT'], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'Zoë' } }],
      [['rev-parse', '--verify', 'refs/heads/gone'], { cwd: repo }],
      [['help', '-a'], { cwd: repo, maxBuffer: 10 }],
      [['status'], { cwd: path.join(repo, 'missing') }],
    ];
    const observe = async () => {
      const seen = [];
      for (const [args, options] of calls) {
        const result = await execGit(args, options).catch((err) => ({
          code: err.code,
          killed: err.killed,
          signal: err.signal,
          message: err.message,
          stdout: err.stdout,
          stderr: err.stderr,
        }));
        // The identity ends in the current time.
        seen.push(JSON.parse(JSON.stringify(result).replace(/\d{10} [+-]\d{4}/g, 'TIME')));
      }
      return seen;
    };
    const direct = await observe();
    await startedHelper();
    const before = gitExecStats();
    expect(await observe()).toEqual(direct);
    expect(gitExecStats().viaHelper).toBe(before.viaHelper + calls.length);
    expect(gitExecStats().direct).toBe(before.direct);
  });

  it('stops a command that takes too long', async () => {
    await startedHelper();
    const err = await failure(
      execGit(['-c', 'alias.wait=!sleep 5', 'wait'], { cwd: repo, timeout: 100 }),
    );
    expect(err).toMatchObject({ killed: true, signal: 'SIGTERM' });
  });

  it('stops git when the caller aborts', async () => {
    await startedHelper();
    const abort = new AbortController();
    const started = Date.now();
    const running = failure(
      execGit(['-c', 'alias.wait=!exec sleep 20', 'wait'], { cwd: repo, signal: abort.signal }),
    );
    setTimeout(() => abort.abort(), 100);
    expect(await running).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await failure(execGit(['status'], { cwd: repo, signal: abort.signal }))).toMatchObject({
      name: 'AbortError',
    });
  });

  it('fails the running command and starts later ones directly when the helper dies', async () => {
    const pid = await startedHelper();
    const running = failure(execGit(['-c', 'alias.wait=!sleep 2', 'wait'], { cwd: repo }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.kill(pid, 'SIGKILL');
    expect(await running).toMatchObject({ code: 'GIT_HELPER_STOPPED' });
    const { direct } = gitExecStats();
    expect((await execGit(['symbolic-ref', 'HEAD'], { cwd: repo })).stdout).toBe(
      'refs/heads/main\n',
    );
    expect(gitExecStats().direct).toBe(direct + 1);
  });

  it('reads bytes up to a limit, the same through the helper as directly', async () => {
    const bytes = Buffer.from([0xff, 0x00, 0xc3, 0x28, 0x0a, 0x80]);
    writeFileSync(path.join(repo, 'blob.bin'), bytes);
    const sha = execFileSync('git', ['hash-object', '-w', 'blob.bin'], { cwd: repo })
      .toString()
      .trim();
    const read = (maxBytes: number) =>
      execGitBounded(['cat-file', 'blob', sha], { cwd: repo, maxBytes });
    const check = async () => {
      expect(await read(bytes.length)).toEqual({ buffer: bytes, truncated: false });
      expect(await read(4)).toEqual({ buffer: bytes.subarray(0, 4), truncated: true });
      await expect(
        execGitBounded(['cat-file', 'blob', 'gone'], { cwd: repo, maxBytes: 4_096 }),
      ).rejects.toMatchObject({ code: 128 });
    };
    await check();
    await startedHelper();
    const { direct } = gitExecStats();
    await check();
    expect(gitExecStats().direct).toBe(direct);
  });

  it('stops git once the limit is passed', async () => {
    await startedHelper();
    const started = Date.now();
    const { buffer, truncated } = await execGitBounded(['-c', 'alias.flood=!exec yes', 'flood'], {
      cwd: repo,
      maxBytes: 100_000,
      timeout: 20_000,
    });
    expect(truncated).toBe(true);
    expect(buffer).toHaveLength(100_000);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
