/** Where a worker chat should return: the epic session that started it. */

export interface EpicSessionBackTarget {
  id: string;
  name: string;
  agentId: string;
}

interface EpicRow {
  id: string;
  name?: string | null;
  manager_session_id?: string | null;
  manager_agent_id?: string | null;
}

interface KnownSession {
  id: string;
  name?: string | null;
  agent_id?: string | null;
}

/**
 * The epic manager chat for this session, or null when this session is that
 * chat (or is not a worker of one). A dropped `spawned_from_session_id` still
 * resolves through the linked epic.
 */
export function epicSessionBackTarget(input: {
  sessionId?: string | null;
  spawnedFromSessionId?: string | null;
  linkedEpicId?: string | null;
  epics?: EpicRow[] | null;
  knownSessions?: KnownSession[] | null;
}): EpicSessionBackTarget | null {
  const sessionId = input.sessionId;
  if (!sessionId) return null;
  const epic = input.linkedEpicId
    ? input.epics?.find((row) => row.id === input.linkedEpicId)
    : undefined;
  if (epic?.manager_session_id === sessionId) return null;

  const parentId = input.spawnedFromSessionId || epic?.manager_session_id || null;
  if (!parentId || parentId === sessionId) return null;

  const known = input.knownSessions?.find((row) => row.id === parentId);
  const fromEpic = parentId === epic?.manager_session_id;
  const agentId = known?.agent_id || (fromEpic ? epic?.manager_agent_id : null);
  if (!agentId) return null;
  const name =
    known?.name || (fromEpic && epic?.name ? `Epic: ${epic.name}` : null) || 'Epic session';
  return { id: parentId, name, agentId };
}
