/**
 * One-shot `docker` calls whose failure is safe to show.
 *
 * Node's own error for a failed `execFile` starts with "Command failed:" and the
 * whole command line, and callers put that text in step output, chat and logs. Here
 * a failure holds the exit code and what Docker itself printed, nothing else. The
 * lint rule `agent-guardrails/no-raw-docker-exec` keeps server code on this path.
 *
 * Leaf module: the runner agent bundles it.
 */
import { execFile } from 'child_process';

const ERROR_TEXT_LIMIT = 2_000;

export class DockerCommandError extends Error {
  constructor(
    message: string,
    /** Exit code, or a system code such as `ENOENT` when docker did not start. */
    readonly code: number | string | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'DockerCommandError';
  }
}

interface ExecFailure {
  code?: number | string | null;
  signal?: string | null;
  killed?: boolean;
  stderr?: unknown;
}

function outcome({ code, signal, killed }: ExecFailure): string {
  if (typeof code === 'number') return `docker exited with code ${code}`;
  if (typeof code === 'string') return `docker could not be run (${code})`;
  if (killed) return 'docker did not finish in time';
  return signal ? `docker was stopped by ${signal}` : 'docker failed';
}

/** The failure of a docker call without its command line. */
export function dockerCommandError(err: unknown, redact = (text: string) => text): Error {
  if (err instanceof DockerCommandError) return err;
  const failure = (err ?? {}) as ExecFailure;
  const stderr = redact(String(failure.stderr ?? '').trim());
  const text = stderr.slice(-ERROR_TEXT_LIMIT);
  return new DockerCommandError(
    text ? `${outcome(failure)}: ${text}` : outcome(failure),
    failure.code ?? null,
    stderr,
  );
}

export interface ExecDockerOptions {
  timeout?: number;
  /** The whole environment of the docker client. */
  env?: NodeJS.ProcessEnv;
  /** Applied to what Docker printed before it goes into an error. */
  redact?: (text: string) => string;
}

/** Run `docker <args>`. Rejects with a {@link DockerCommandError}. */
export function execDocker(
  args: readonly string[],
  { redact, ...opts }: ExecDockerOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile('docker', [...args], opts, (err, stdout, stderr) => {
      if (err) {
        const { code, signal, killed } = err as ExecFailure;
        reject(dockerCommandError({ code, signal, killed, stderr }, redact));
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}
