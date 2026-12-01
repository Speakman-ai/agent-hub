/**
 * One-shot docker CLI invocation for preview compose stacks and their reapers.
 */
import { execFile } from 'child_process';

export interface DockerRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** One-shot docker invocation. Resolves, never rejects. */
export type DockerRunFn = (argv: string[]) => Promise<DockerRunResult>;

const RUN_TIMEOUT_MS = 120_000;

export function runDockerCommand(argv: string[]): Promise<DockerRunResult> {
  return new Promise((resolve) => {
    execFile(
      argv[0],
      argv.slice(1),
      { timeout: RUN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}
