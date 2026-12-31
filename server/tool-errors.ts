import { randomUUID } from 'node:crypto';
import type { ToolErrorRow } from './types.js';

export interface ToolErrorContext {
  id?: string;
  projectId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  reportedBy?: ToolErrorRow['reported_by'];
}

type ToolErrorSink = (row: ToolErrorRow) => void;
let sink: ToolErrorSink | undefined;

/** Kept independent of config/db: even startup credential failures use this writer. */
export function configureToolErrorSink(writer: ToolErrorSink): void {
  sink = writer;
}

const nullableString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

/** Split only the six positional fields; pipes inside the JSON tail are data. */
export function parseToolError(line: string, context: ToolErrorContext = {}): ToolErrorRow | null {
  const match =
    /^TOOL_ERROR\s*\|\s*([^|]+)\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]+?)(?:\s*\|\s*(\{.*\}))?\s*$/.exec(
      line,
    );
  if (!match || /[\r\n]/.test(line)) return null;
  const [, timestamp, tool, action, exit, summary, tail] = match;
  if (![tool, action, exit, summary].every((field) => field.trim())) return null;
  const observedAt = Date.parse(timestamp.trim());
  if (!Number.isFinite(observedAt)) return null;
  let meta: Record<string, unknown> = { v: 1 };
  if (tail) {
    try {
      meta = JSON.parse(tail);
      if (meta.v !== 2) return null;
    } catch {
      return null;
    }
  }
  const severity = meta.sev ?? 'blocked';
  const resolution = meta.resolution ?? 'unresolved';
  return {
    id: context.id ?? randomUUID(),
    project_id: context.projectId ?? null,
    observed_at: observedAt,
    tool: tool.trim(),
    action: action.trim(),
    exit: exit.trim(),
    summary: summary.trim(),
    severity:
      typeof severity === 'string' && ['blocked', 'soft', 'retry'].includes(severity)
        ? severity
        : 'unknown',
    resolution:
      typeof resolution === 'string' &&
      ['unresolved', 'recovered', 'escalated', 'duplicate', 'preexisting'].includes(resolution)
        ? resolution
        : 'unknown',
    session_id: context.sessionId ?? nullableString(meta.session),
    agent_id: context.agentId ?? nullableString(meta.agent),
    tags: JSON.stringify(
      Array.isArray(meta.tags) ? meta.tags.filter((tag) => typeof tag === 'string') : [],
    ),
    metadata: JSON.stringify(meta),
    raw_line: line,
    reported_by: context.reportedBy ?? 'hub',
  };
}

/** Non-fatal, synchronous and silent on failure: never recursively report a DB error. */
export function writeToolError(line: string, context: ToolErrorContext = {}): string | null {
  try {
    const row = parseToolError(line, context);
    if (!row || !sink) return null;
    sink(row);
    return row.id;
  } catch {
    return null;
  }
}

/** Preserve the existing console stream, with exactly one database write. */
export function logToolError(
  line: string,
  context: ToolErrorContext = {},
  level: 'error' | 'warn' = 'error',
): void {
  console[level](line);
  writeToolError(line, context);
}
