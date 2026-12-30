/**
 * Turns the structured output of a one-shot run back into what the same run
 * prints in plain mode, so a caller cannot tell that its cost was asked for.
 *
 * Checked against Claude Code 2.1, Cursor Agent 2026.12 and Grok 1.0. What
 * plain mode prints differs per CLI:
 *   - Claude Code: the final reply, or a fixed line when it stopped early;
 *   - Cursor: the text after the last tool call, and only when the run succeeds;
 *   - Grok: all text of the run as it streams, and an error twice on stderr.
 *
 * A line that is not one of the CLI's records is passed on as it is.
 */
import type { SupportedEngine } from './engine-availability.js';

export interface PlainOutput {
  /** One line of stdout, without its line break. */
  line(line: string): void;
  /** What plain mode has written to stdout so far. */
  stdout(): string;
  /** What only plain mode writes to stderr. It comes before the real stderr. */
  stderr(): string;
}

type JsonRecord = Record<string, unknown>;

export function parseRecord(line: string): JsonRecord | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed) as JsonRecord;
  } catch {
    return null;
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const endLine = (text: string) => (text.endsWith('\n') ? text : `${text}\n`);

/** `--output-format json` prints the result alone, or every message with `verbose` in the user's settings. */
export function claudeResult(line: string): JsonRecord | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const last: unknown = Array.isArray(parsed) ? parsed.at(-1) : parsed;
    return (last as JsonRecord | null | undefined)?.type === 'result' ? (last as JsonRecord) : null;
  } catch {
    return null;
  }
}

function claudePlainText(result: JsonRecord): string {
  if (typeof result.result === 'string') return result.result;
  const reason = Array.isArray(result.errors) ? str(result.errors[0]) : '';
  if (result.subtype === 'error_max_turns') {
    return `Error: Reached max turns (${/\((\d+)\)/.exec(reason)?.[1] ?? ''})`;
  }
  if (result.subtype === 'error_during_execution') return 'Execution error';
  return reason ? `Error: ${reason}` : 'Execution error';
}

function claudeOutput(): PlainOutput {
  let out = '';
  return {
    line(line) {
      const result = claudeResult(line);
      out += endLine(result ? claudePlainText(result) : line);
    },
    stdout: () => out,
    stderr: () => '',
  };
}

function cursorOutput(): PlainOutput {
  let out = '';
  let err = '';
  let reply = '';
  return {
    line(line) {
      const raw = parseRecord(line);
      if (!raw || typeof raw.type !== 'string') {
        out += endLine(line);
        return;
      }
      if (raw.type === 'assistant') {
        const content = (raw.message as { content?: unknown } | undefined)?.content;
        if (Array.isArray(content)) {
          for (const part of content as Array<JsonRecord | null>) reply += str(part?.text);
        }
      } else if (raw.type === 'tool_call' && raw.subtype === 'started') {
        reply = '';
      } else if (raw.type === 'retry' && raw.subtype === 'starting') {
        err += `Retry attempt ${String(raw.attempt)}...\n`;
        // The retry answers from the start again.
        if (raw.is_resume === false) reply = '';
      } else if (raw.type === 'connection' && raw.subtype === 'reconnecting') {
        const to = raw.endpoint_url === undefined ? '' : ` to ${String(raw.endpoint_url)}`;
        err += `Connection lost, reconnecting${to} (attempt ${String(raw.attempt)})...\n`;
      } else if (raw.type === 'result') {
        out += `${reply}\n`;
      }
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function grokOutput(): PlainOutput {
  let out = '';
  let err = '';
  return {
    line(line) {
      const raw = parseRecord(line);
      if (!raw) {
        out += endLine(line);
        return;
      }
      // Older builds wrap the same chunks in JSON-RPC.
      const update = (raw.params as { update?: JsonRecord } | undefined)?.update;
      if (raw.type === 'text') out += str(raw.data);
      else if (raw.type === 'error') err += endLine(str(raw.message));
      else if (update?.sessionUpdate === 'agent_message_chunk') {
        out += str((update.content as JsonRecord | undefined)?.text);
      }
    },
    stdout: () => out,
    stderr: () => err,
  };
}

/** Null: the engine's one-shot arguments are the same with and without usage. */
export function createPlainOutput(engine: SupportedEngine): PlainOutput | null {
  if (engine === 'claude-code') return claudeOutput();
  if (engine === 'cursor-agent') return cursorOutput();
  if (engine === 'grok-cli') return grokOutput();
  return null;
}
