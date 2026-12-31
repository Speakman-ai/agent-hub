import type Database from 'better-sqlite3';
import type { ToolErrorRow } from './types.js';

// Attribution is a snapshot, without cascading FKs: deleting a session must
// not erase the failure history. Global startup errors can have no project.
export const TOOL_ERRORS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS tool_errors (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    observed_at INTEGER NOT NULL,
    tool TEXT NOT NULL,
    action TEXT NOT NULL,
    exit TEXT NOT NULL,
    summary TEXT NOT NULL,
    severity TEXT NOT NULL,
    resolution TEXT NOT NULL,
    session_id TEXT,
    agent_id TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    metadata TEXT NOT NULL DEFAULT '{}',
    raw_line TEXT NOT NULL,
    reported_by TEXT NOT NULL DEFAULT 'hub'
  );
  CREATE INDEX IF NOT EXISTS tool_errors_project_time ON tool_errors(project_id, observed_at);
  CREATE INDEX IF NOT EXISTS tool_errors_tool_time ON tool_errors(tool, observed_at);
  CREATE INDEX IF NOT EXISTS tool_errors_severity_time ON tool_errors(severity, observed_at);
  CREATE INDEX IF NOT EXISTS tool_errors_session_time ON tool_errors(session_id, observed_at);
  CREATE INDEX IF NOT EXISTS tool_errors_agent_time ON tool_errors(agent_id, observed_at);
`;

let resolveProject: (agentId: string) => string | null = () => null;
export function configureToolErrorProjectResolver(resolver: typeof resolveProject): void {
  resolveProject = resolver;
}

export function insertToolError(db: Database.Database, row: ToolErrorRow): void {
  let agentId = row.agent_id;
  // Best-effort attribution must not discard an otherwise valid event.
  try {
    if (!agentId && row.session_id) {
      agentId =
        (
          db.prepare('SELECT agent_id FROM sessions WHERE id = ?').get(row.session_id) as
            | { agent_id: string }
            | undefined
        )?.agent_id ?? null;
    }
  } catch {
    /* retain explicit attribution */
  }
  let projectId = row.project_id;
  try {
    if (!projectId && agentId) projectId = resolveProject(agentId);
  } catch {
    /* a failed project lookup must not lose the error */
  }
  db.prepare(
    `INSERT INTO tool_errors
    (id, project_id, observed_at, tool, action, exit, summary, severity, resolution, session_id, agent_id, tags, metadata, raw_line, reported_by)
    VALUES (@id, @project_id, @observed_at, @tool, @action, @exit, @summary, @severity, @resolution, @session_id, @agent_id, @tags, @metadata, @raw_line, @reported_by)
    ON CONFLICT(id) DO NOTHING`,
  ).run({ ...row, project_id: projectId, agent_id: agentId });
}
