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

/**
 * Which source (null for the local server, else a Hub) last reported each
 * session's entries of machine-owned data. Background shells are kept by
 * whichever server runs them: a Hub session this computer runs keeps its
 * shells on the local server even though the session itself is the Hub's.
 */
export type SnapshotSources = Map<string, string | null>;

function sourceOf(sessionId: string, sources: SnapshotSources, scopes: SessionHubScopes) {
  return sources.has(sessionId)
    ? (sources.get(sessionId) ?? null)
    : (scopes.get(sessionId) ?? null);
}

/**
 * The map after a snapshot of machine-owned data from `scope`. `prev` is split
 * by source: `reconcile` sees only the entries `scope` supplied and returns
 * their replacement, and every other source's entries are kept whole. A
 * session the snapshot reports moves to `scope`. Entries with no recorded
 * source fall back to the session's scope. Needs no session row, so a
 * snapshot that arrives before the session lists load is merged correctly.
 */
export function mergeSourcedSnapshot<T>(
  prev: Readonly<Record<string, T>>,
  scope: string | null,
  sources: SnapshotSources,
  scopes: SessionHubScopes,
  reconcile: (owned: Record<string, T>) => Record<string, T>,
): Record<string, T> {
  const owned: Record<string, T> = {};
  const others: Record<string, T> = {};
  for (const [sessionId, value] of Object.entries(prev)) {
    if (sourceOf(sessionId, sources, scopes) === scope) owned[sessionId] = value;
    else others[sessionId] = value;
  }
  return { ...others, ...reconcile(owned) };
}

/**
 * Record that `scope` reported the sessions of `next`. A session keeps its
 * last source after its entries finish, so its leftovers stay with it.
 */
export function noteSnapshotSources(
  sources: SnapshotSources,
  next: Readonly<Record<string, unknown>>,
  scope: string | null,
): void {
  for (const sessionId of Object.keys(next)) sources.set(sessionId, scope);
}

/** Whether a snapshot from `scope` speaks for this session. */
export function snapshotCoversSession(
  sessionId: string | null | undefined,
  scope: string | null,
  scopes: SessionHubScopes,
): boolean {
  return !!sessionId && (scopes.get(sessionId) ?? null) === scope;
}
