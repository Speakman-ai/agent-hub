// Pick the best error body to surface when a CLI process exits non-zero.
//
// Context (see chat.ts close handler):
//   * stderr is usually authoritative, but Codex writes the harmless line
//     "Reading additional input from stdin..." to stderr on every invocation,
//     even when stdin=ignore. Without filtering, users saw THAT as the error.
//   * Codex emits the real upstream error (e.g. HTTP 400 "model not supported
//     when using Codex with a ChatGPT account") as a JSONL `turn.failed` event
//     on STDOUT, which the stream parser turns into result{isError:true,text}.
//     chat.ts accumulates that text into streamErrorMessage.
//
// Precedence (most specific → most generic):
//   1. stderr with the informational stdin notice stripped
//   2. streamErrorMessage (real upstream error captured from stdout)
//   3. generic "<engine> exited with code <code>"
//
// No child process or full chat pipeline needed to exercise the precedence.

/** Stored as the reply of a turn that ended without one. */
export const EMPTY_REPLY = '(empty response)';

export interface ProcessErrorInputs {
  stderr: string;
  streamErrorMessage: string;
  engine: string;
  exitCode: number | null;
}

/**
 * Known informational/noise lines written to stderr by CLI processes that
 * should NEVER be used as the surfaced error body. Extend as we discover new
 * ones. Matched per-line (trailing newline optional).
 */
const STDERR_NOISE_PATTERNS: RegExp[] = [
  // Codex prints this on every invocation even when stdin is /dev/null.
  /^Reading additional input from stdin\.\.\.\s*$/,
  // Claude Code's telemetry, e.g. `[claude-code:unrecognized_model] {"model":…}`:
  // printed once per run for a model its own list lacks, and the run goes on.
  /^\[claude-code:[\w-]+\]\s*\{.*\}\s*$/,
];

/** The buffer without the known noise lines, everything else as it was. */
export function dropStderrNoise(stderr: string): string {
  return stderr
    .split('\n')
    .filter((line) => !STDERR_NOISE_PATTERNS.some((re) => re.test(line)))
    .join('\n');
}

/** What a stderr buffer says apart from the known noise lines, trimmed. */
export function stripStderrNoise(stderr: string): string {
  return dropStderrNoise(stderr).trim();
}

/** The error of a run that exited cleanly without a reply or its final result. */
export function describeCutOffTurn(engine: string, stderr: string): string {
  const detail = stripStderrNoise(stderr);
  return `${engine} stopped before it finished the turn.${detail ? `\n${detail}` : ''}`;
}

/**
 * Compose the final error message surfaced to the user + stored on the
 * assistant message. See module docstring for precedence.
 */
export function pickProcessErrorMessage(inputs: ProcessErrorInputs): string {
  const cleanStderr = stripStderrNoise(inputs.stderr);
  if (cleanStderr) return cleanStderr;
  const streamError = inputs.streamErrorMessage.trim();
  if (streamError) return streamError;
  return `${inputs.engine} exited with code ${inputs.exitCode}`;
}
