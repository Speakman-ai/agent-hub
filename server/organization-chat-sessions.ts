/**
 * Chats with business organization agents stay in SQLite after their hidden
 * workspace is dropped from projects.json. Every such agent id starts with the
 * reserved workspace prefix (user project ids cannot contain `_`), so the prefix
 * still identifies them once the agent no longer resolves. They stay private to
 * the user who started them and out of Server-wide views.
 */
import type { Statement } from 'better-sqlite3';
import { getDb } from './db.js';

const ORGANIZATION_AGENT_ID_PREFIX = '__organization_';

/** SQL `LIKE` pattern (with `ESCAPE '\'`) matching organization agent ids. */
export const ORGANIZATION_AGENT_ID_LIKE = '\\_\\_organization\\_%';

export function isOrganizationAgentId(agentId: string | null | undefined): boolean {
  return !!agentId && agentId.startsWith(ORGANIZATION_AGENT_ID_PREFIX);
}

let lookup: { db: ReturnType<typeof getDb>; stmt: Statement } | null = null;

/** Primary-key lookup; runs per broadcast recipient, so the statement is cached per database. */
export function isOrganizationChatSession(sessionId: string): boolean {
  const db = getDb();
  if (lookup?.db !== db)
    lookup = { db, stmt: db.prepare('SELECT agent_id FROM sessions WHERE id = ?') };
  const row = lookup.stmt.get(sessionId) as { agent_id: string } | undefined;
  return isOrganizationAgentId(row?.agent_id);
}

/** Distinct organization agent ids that still have sessions. */
export function organizationChatAgentIds(): string[] {
  return (
    getDb()
      .prepare(`SELECT DISTINCT agent_id FROM sessions WHERE agent_id LIKE ? ESCAPE '\\'`)
      .all(ORGANIZATION_AGENT_ID_LIKE) as Array<{ agent_id: string }>
  ).map((r) => r.agent_id);
}
