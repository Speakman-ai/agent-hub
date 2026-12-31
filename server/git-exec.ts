/**
 * Runs `git` without starting it from the Hub's own process.
 *
 * Starting a child blocks the main thread until the child has exec'd, however
 * asynchronous the call looks, and the wait grows with the size of the process
 * that forks. For a Hub of a few GB that is tens of milliseconds per git
 * command, so a page that runs a hundred of them freezes every session. A
 * small helper process starts them instead.
 *
 * The helper is off until `enableGitHelper()` (the server's boot). While it is
 * off, starting up or recently crashed, git is started directly, so callers
 * never depend on it.
 */
import { execFile, fork, type ChildProcess } from 'child_process';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

const HELPER_PATH = fileURLToPath(new URL('./git-exec-helper.mjs', import.meta.url));
const RESTART_DELAY_MS = 10_000;

export interface GitExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals;
  signal?: AbortSignal;
  windowsHide?: boolean;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

interface RawResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
}

type RawOptions = GitExecOptions & { encoding?: 'buffer' };

interface HelperReply {
  id: number;
  stdout: string | Buffer;
  stderr: string | Buffer;
  error: ({ message: string } & Record<string, unknown>) | null;
}

interface Waiting {
  resolve: (result: RawResult) => void;
  reject: (err: Error) => void;
}

let enabled = false;
let helper: ChildProcess | null = null;
let ready = false;
let lastStart = -Infinity;
let nextId = 1;
const waiting = new Map<number, Waiting>();
const counts = { viaHelper: 0, direct: 0, helperStarts: 0 };

export function enableGitHelper(): void {
  enabled = true;
  startHelper();
}

/** Stops the helper; git is started directly from then on. */
export function disableGitHelper(): void {
  enabled = false;
  lastStart = -Infinity;
  helper?.kill();
}

export function gitExecStats(): typeof counts & { helperReady: boolean } {
  return { ...counts, helperReady: ready };
}

/** Pid of the running helper, for tests. */
export function gitHelperPid(): number | undefined {
  return ready ? helper?.pid : undefined;
}

function startHelper(): void {
  if (helper || Date.now() - lastStart < RESTART_DELAY_MS) return;
  lastStart = Date.now();
  let child: ChildProcess;
  try {
    child = fork(HELPER_PATH, [], {
      // The Hub's own flags load the TypeScript loader, which it does not need.
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
  } catch (err) {
    console.warn(`[git-exec] helper did not start: ${(err as Error).message}`);
    return;
  }
  helper = child;
  counts.helperStarts += 1;
  // An idle helper must not keep a finished process alive.
  child.unref();
  child.channel?.unref();

  const gone = (reason: string): void => {
    if (helper !== child) return;
    helper = null;
    ready = false;
    const lost = [...waiting.values()];
    waiting.clear();
    if (enabled) console.warn(`[git-exec] helper stopped (${reason}), ${lost.length} running`);
    // Not run again: the command may have finished, and some of them write.
    for (const w of lost) {
      w.reject(
        Object.assign(new Error('The git helper stopped before git finished'), {
          code: 'GIT_HELPER_STOPPED',
        }),
      );
    }
  };
  child.on('error', (err) => gone(err.message));
  child.on('exit', (code, signal) => gone(signal ?? `exit ${code}`));
  child.on('message', (message: HelperReply | { ready: true }) => {
    if ('ready' in message) {
      if (helper === child) ready = true;
      return;
    }
    const w = waiting.get(message.id);
    if (!w) return;
    finishWaiting(message.id);
    const { stdout, stderr, error } = message;
    if (error) w.reject(Object.assign(new Error(error.message), error, { stdout, stderr }));
    else w.resolve({ stdout, stderr });
  });
}

function finishWaiting(id: number): void {
  waiting.delete(id);
  if (waiting.size === 0) helper?.channel?.unref();
}

function direct(args: string[], options: RawOptions): Promise<RawResult> {
  counts.direct += 1;
  // Not at module load: many tests replace child_process with only what they use.
  return promisify(execFile)('git', args, options);
}

/** `git <args>`, with the results and errors of a promisified `execFile`. */
export function execGit(args: string[], options: GitExecOptions = {}): Promise<GitExecResult> {
  return run(args, options) as Promise<GitExecResult>;
}

/**
 * The first `maxBytes` of what `git <args>` prints, as raw bytes. Git is killed
 * once it prints more, so a huge file is never held in memory.
 */
export async function execGitBounded(
  args: string[],
  options: Omit<GitExecOptions, 'maxBuffer' | 'killSignal'> & { maxBytes: number },
): Promise<{ buffer: Buffer; truncated: boolean }> {
  const { maxBytes, ...rest } = options;
  try {
    const { stdout } = await run(args, {
      ...rest,
      encoding: 'buffer',
      maxBuffer: maxBytes,
      killSignal: 'SIGKILL',
    });
    return { buffer: stdout as Buffer, truncated: false };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: Buffer };
    if (e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || !e.stdout?.length) throw err;
    return { buffer: e.stdout, truncated: true };
  }
}

function run(args: string[], options: RawOptions): Promise<RawResult> {
  if (enabled && !helper) startHelper();
  const child = helper;
  if (!enabled || !ready || !child?.connected) return direct(args, options);
  const { signal, ...sendable } = options;
  if (signal?.aborted) return direct(args, options);
  const id = nextId++;
  return new Promise<RawResult>((resolve, reject) => {
    const onAbort = (): void => {
      child.send({ cancel: id }, () => {});
    };
    const settled = (): void => signal?.removeEventListener('abort', onAbort);
    waiting.set(id, {
      resolve: (result) => {
        settled();
        resolve(result);
      },
      reject: (err) => {
        settled();
        // Git was killed for it, and execFile reports that as an abort.
        const aborted = { name: 'AbortError', code: 'ABORT_ERR', cause: signal?.reason };
        reject(signal?.aborted ? Object.assign(err, aborted) : err);
      },
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    child.channel?.ref();
    counts.viaHelper += 1;
    // The helper's own environment is a copy from when it started.
    const sent = { ...sendable, env: { ...(options.env ?? process.env) } };
    child.send({ id, args, options: sent }, (err) => {
      // Never delivered, so nothing ran yet.
      if (!err || !waiting.has(id)) return;
      finishWaiting(id);
      settled();
      counts.viaHelper -= 1;
      direct(args, options).then(resolve, reject);
    });
  });
}
