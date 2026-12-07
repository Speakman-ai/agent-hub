/**
 * List snapshots in the desktop app come from more than one source: the local
 * server's own (no `gatewayHub`) and, for Hub-linked projects, each Hub's,
 * relayed with `gatewayHub` naming the Hub. Each replaces only the sessions of
 * its own source, so one Hub's answer never wipes out another's sessions or
 * the local ones. Relayed live events carry the same `gatewayHub`, which is how
 * a session learned from a live event is known to belong to its Hub.
 */
export type SessionHubScopes = Map<string, string>;

/** The session ids of a snapshot's entries. */
function entrySessionIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((e) => (e && typeof e === 'object' ? (e as { sessionId?: unknown }).sessionId : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

const SNAPSHOT_LISTS: Record<string, string> = {
  'active-tasks-snapshot': 'tasks',
  'awaiting-input-snapshot': 'items',
  'session-needs-input-snapshot': 'items',
  'background-shells-snapshot': 'sessions',
};

/** The Hub a WebSocket event came from, or null for the local server. */
export function eventHubScope(data: { gatewayHub?: unknown } | null | undefined): string | null {
  return typeof data?.gatewayHub === 'string' && data.gatewayHub ? data.gatewayHub : null;
}

/** Remember which Hub the sessions named by a relayed event belong to. */
export function noteHubScope(scopes: SessionHubScopes, data: Record<string, unknown>): void {
  const scope = eventHubScope(data);
  if (!scope) return;
  const ids = new Set<string>();
  const session = data.session as { id?: unknown } | undefined;
  for (const v of [data.sessionId, data.session_id, session?.id]) {
    if (typeof v === 'string' && v) ids.add(v);
  }
  // A carried row (a `message`, a background `shell`) names its session too.
  for (const value of Object.values(data)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const nested = value as { session_id?: unknown; sessionId?: unknown };
    const id = nested.session_id ?? nested.sessionId;
    if (typeof id === 'string' && id) ids.add(id);
  }
  const listKey = typeof data.type === 'string' ? SNAPSHOT_LISTS[data.type] : undefined;
  if (listKey) for (const id of entrySessionIds(data[listKey])) ids.add(id);
  for (const id of ids) scopes.set(id, scope);
}

/**
 * The map after a snapshot from `scope`: entries of other sources kept from
 * `prev`, entries of this source taken from `next`.
 */
export function mergeScopedSnapshot<T>(
  prev: Readonly<Record<string, T>>,
  next: Readonly<Record<string, T>>,
  scope: string | null,
  scopes: SessionHubScopes,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [sessionId, value] of Object.entries(prev)) {
    if ((scopes.get(sessionId) ?? null) !== scope) out[sessionId] = value;
  }
  for (const [sessionId, value] of Object.entries(next)) {
    if ((scopes.get(sessionId) ?? null) === scope) out[sessionId] = value;
  }
  return out;
}

/** Whether a snapshot from `scope` speaks for this session. */
export function snapshotCoversSession(
  sessionId: string | null | undefined,
  scope: string | null,
  scopes: SessionHubScopes,
): boolean {
  return !!sessionId && (scopes.get(sessionId) ?? null) === scope;
}
