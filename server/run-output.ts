/**
 * Reads the output of a CLI run that is not a session turn: one-shot prompts,
 * turn summaries and Slack replies. With a project to record for, the CLI is
 * asked for its usage (`usageOutputArgs`), the caller still gets the plain-mode
 * text (`one-shot-output.ts`) and the run gets a row in the spend ledger
 * (`project-run-spend.ts`).
 */
import { StringDecoder } from 'string_decoder';
import { getDb } from './db.js';
import type { SupportedEngine } from './engine-availability.js';
import { createPlainOutput } from './one-shot-output.js';
import { dropStderrNoise } from './process-error-message.js';
import { createRunMeter, recordRunSpend, type RunSpendTarget } from './project-run-spend.js';

/**
 * The flags that make a CLI report its usage. Codex reports it with the
 * `--json` its callers choose themselves.
 */
export function usageOutputArgs(engine: SupportedEngine): string[] {
  if (engine === 'claude-code') return ['--output-format', 'json'];
  // Not `json`: its text also holds what was said before the last tool call.
  if (engine === 'cursor-agent') return ['--output-format', 'stream-json'];
  if (engine === 'grok-cli') return ['--output-format', 'streaming-json'];
  return [];
}

export interface RunOutput {
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
  /** Call when the CLI has exited, before reading what it printed. */
  end(): void;
  /** What plain mode printed. Codex records stay as they are. */
  stdout(): string;
  stderr(): string;
  /**
   * Writes the ledger row, if there is a project to record for. Never throws.
   * Call it once, after the caller has its answer.
   */
  record(answered: boolean): void;
}

export function createRunOutput(run: {
  /** The CLI that was started. */
  engine: SupportedEngine;
  model: string | null;
  spend?: RunSpendTarget;
  /** False when the CLI was not asked for its usage: the row is then unpriced. */
  reportsUsage?: boolean;
}): RunOutput {
  const { engine, model, spend } = run;
  const metered = spend !== undefined && run.reportsUsage !== false;
  const plain = metered ? createPlainOutput(engine) : null;
  const meter = metered && (plain || engine === 'codex-cli') ? createRunMeter(engine) : null;
  const spendDb = spend && getDb();
  const decoder = new StringDecoder('utf8');
  let partialLine = '';
  let stdout = '';
  let stderr = '';

  const read = (text: string) => {
    meter?.feed(text);
    if (!plain) return;
    const lines = (partialLine + text).split('\n');
    partialLine = lines.pop() ?? '';
    for (const line of lines) plain.line(line);
  };

  return {
    onStdout(chunk) {
      if (!plain) stdout += chunk.toString();
      if (meter) read(decoder.write(chunk));
    },
    onStderr(chunk) {
      stderr += chunk.toString();
    },
    end() {
      if (!meter) return;
      const tail = decoder.end();
      if (partialLine || tail) read(`${tail}\n`);
    },
    stdout: () => plain?.stdout() ?? stdout,
    stderr: () => dropStderrNoise((plain?.stderr() ?? '') + stderr),
    record(answered) {
      if (!spend || !spendDb) return;
      const usage = meter?.end() ?? { events: [], worked: false };
      recordRunSpend(spendDb, spend, { engine, model }, usage, answered);
    },
  };
}
