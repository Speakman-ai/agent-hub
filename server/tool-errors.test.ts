import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureToolErrorSink,
  logToolError,
  parseToolError,
  writeToolError,
} from './tool-errors.js';
import {
  configureToolErrorProjectResolver,
  insertToolError,
  TOOL_ERRORS_SCHEMA,
} from './tool-errors-store.js';
import { logArgvCapTruncation } from './spawn-prompt-payload.js';
import type { ToolErrorRow } from './types.js';

const v1 = 'TOOL_ERROR | 2026-11-30T01:02:03Z | Bash | npm test | exit 1 | missing dependency';
const v2 = `${v1} | ${JSON.stringify({ v: 2, sev: 'retry', resolution: 'escalated', session: 's', agent: 'dev', tags: ['ci', 'a | b'], attempt: 3, card: 'c' })}`;
let db: Database.Database;
const rows = () => db.prepare('SELECT * FROM tool_errors').all() as ToolErrorRow[];
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(TOOL_ERRORS_SCHEMA);
  db.exec(
    "CREATE TABLE sessions(id TEXT, agent_id TEXT); INSERT INTO sessions VALUES ('s', 'dev')",
  );
  configureToolErrorProjectResolver((agent) => (agent === 'dev' ? 'p' : null));
  configureToolErrorSink((row) => insertToolError(db, row));
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

describe('tool error ledger', () => {
  it('persists v1 fields with defaults and session/agent/project attribution', () => {
    expect(writeToolError(v1, { sessionId: 's' })).toBeTruthy();
    expect(rows()).toEqual([
      expect.objectContaining({
        tool: 'Bash',
        action: 'npm test',
        exit: 'exit 1',
        summary: 'missing dependency',
        severity: 'blocked',
        resolution: 'unresolved',
        session_id: 's',
        agent_id: 'dev',
        project_id: 'p',
        tags: '[]',
        observed_at: Date.parse('2026-11-30T01:02:03Z'),
      }),
    ]);
  });
  it('persists v2 metadata, including pipes inside the JSON tail', () => {
    writeToolError(v2);
    expect(rows()[0]).toMatchObject({
      severity: 'retry',
      resolution: 'escalated',
      session_id: 's',
      agent_id: 'dev',
    });
    expect(JSON.parse(rows()[0].tags)).toEqual(['ci', 'a | b']);
    expect(JSON.parse(rows()[0].metadata)).toMatchObject({ attempt: 3, card: 'c' });
  });
  it('is idempotent by event id but retains distinct identical occurrences', () => {
    writeToolError(v1, { id: 'event' });
    writeToolError(v1, { id: 'event' });
    writeToolError(v1);
    expect(rows()).toHaveLength(2);
  });
  it('keeps history after a session is deleted and schema is reapplied', () => {
    writeToolError(v1, { sessionId: 's' });
    db.exec('DELETE FROM sessions; ' + TOOL_ERRORS_SCHEMA);
    expect(rows()[0]).toMatchObject({ session_id: 's', agent_id: 'dev' });
  });
  it.each([
    'not a record',
    v1.replace('2026-11-30T01:02:03Z', 'bad-date'),
    `${v1} | {broken}`,
    `${v1} | {"v":3}`,
    `${v1}\nother`,
  ])('rejects malformed lines: %s', (line) => {
    expect(parseToolError(line)).toBeNull();
    expect(writeToolError(line)).toBeNull();
    expect(rows()).toHaveLength(0);
  });
  it('normalizes unknown metadata and preserves the original JSON', () => {
    const row = parseToolError(
      `${v1} | {"v":2,"sev":"future","resolution":"future","tags":["ci",1]}`,
    )!;
    expect(row).toMatchObject({ severity: 'unknown', resolution: 'unknown', tags: '["ci"]' });
  });
  it('handles non-string metadata values without throwing on untrusted JSON', () => {
    const row = parseToolError(
      `${v1} | {"v":2,"sev":{"toString":null},"resolution":[],"tags":{},"session":12}`,
    );
    expect(row).toMatchObject({
      severity: 'unknown',
      resolution: 'unknown',
      tags: '[]',
      session_id: null,
    });
    expect(parseToolError(v1.replace('missing dependency', ' '))).toBeNull();
  });

  it('retains a row if optional attribution lookups fail', () => {
    db.exec('DROP TABLE sessions');
    configureToolErrorProjectResolver(() => {
      throw new Error('lookup failed');
    });
    writeToolError(v1, { sessionId: 's', agentId: 'dev' });
    writeToolError(v1, { sessionId: 's' });
    expect(rows()).toHaveLength(2);
  });
  it('preserves console output without recursion or throws on persistence failure', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    configureToolErrorSink(() => {
      throw new Error('disk full');
    });
    expect(() => logToolError(v1)).not.toThrow();
    expect(error).toHaveBeenCalledExactlyOnceWith(v1);
    expect(warn).not.toHaveBeenCalled();
    expect(writeToolError(v1)).toBeNull();
  });
  it('routes real server producers through the same writer exactly once', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    logArgvCapTruncation('cursor', 's', 9000, 8000);
    expect(error).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      tool: 'spawn-prompt',
      reported_by: 'hub',
      severity: 'soft',
      session_id: 's',
      agent_id: 'dev',
      project_id: 'p',
    });
  });
  it('preserves warning-level console output', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logToolError(v1, {}, 'warn');
    expect(warn).toHaveBeenCalledExactlyOnceWith(v1);
    expect(rows()).toHaveLength(1);
  });
});
