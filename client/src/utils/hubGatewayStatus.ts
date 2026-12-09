/**
 * Reachability of Hub-linked projects in the desktop app, as the local server
 * reports it: seeded from `GET /api/local/hub-gateway/projects` and kept live
 * by `hub_gateway_status` WebSocket events.
 */
export type HubGatewayStatus = 'unknown' | 'ok' | 'offline' | 'signed_out';

export interface HubGatewayProjectState {
  status: HubGatewayStatus;
  /** Hub host, when the project list said it. */
  hub: string | null;
}

const STATUSES = new Set<HubGatewayStatus>(['unknown', 'ok', 'offline', 'signed_out']);
let states = new Map<string, HubGatewayProjectState>();
// Counts live events; each project remembers the count when its status last
// came from one, so a project list fetched before that event cannot undo it.
let liveVersion = 0;
const liveAt = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function subscribeHubGatewayStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hubGatewayState(
  projectId: string | null | undefined,
): HubGatewayProjectState | null {
  return projectId ? (states.get(projectId) ?? null) : null;
}

/** A `hub_gateway_status` event. Unknown shapes are ignored. */
export function applyHubGatewayStatus(projectId: unknown, status: unknown): void {
  if (typeof projectId !== 'string' || !STATUSES.has(status as HubGatewayStatus)) return;
  liveVersion += 1;
  liveAt.set(projectId, liveVersion);
  const prev = states.get(projectId);
  if (prev?.status === status) return;
  states = new Map(states);
  states.set(projectId, { status: status as HubGatewayStatus, hub: prev?.hub ?? null });
  emit();
}

/** Take before requesting the project list; pass to `seedHubGatewayStatuses`. */
export function hubGatewaySeedToken(): number {
  return liveVersion;
}

/**
 * The linked-project list from the local server, requested when `token` was
 * taken. The list says which projects are linked: one missing from it is no
 * longer linked and its status is dropped. A project with a live event since
 * the request keeps that status (and stays, as it was linked after).
 */
export function seedHubGatewayStatuses(
  projects: Array<{ projectId?: unknown; status?: unknown; hub?: unknown }>,
  token: number,
): void {
  const newer = (projectId: string) => (liveAt.get(projectId) ?? 0) > token;
  const next = new Map<string, HubGatewayProjectState>();
  for (const [projectId, state] of states) {
    if (newer(projectId)) next.set(projectId, state);
  }
  for (const p of projects) {
    if (typeof p.projectId !== 'string' || !STATUSES.has(p.status as HubGatewayStatus)) continue;
    const hub = typeof p.hub === 'string' ? p.hub : null;
    const prev = states.get(p.projectId);
    next.set(p.projectId, {
      status: newer(p.projectId) && prev ? prev.status : (p.status as HubGatewayStatus),
      hub: hub ?? prev?.hub ?? null,
    });
  }
  states = next;
  emit();
}

export function resetHubGatewayStatusesForTest(): void {
  states = new Map();
  liveAt.clear();
  liveVersion = 0;
  emit();
}

// The saved Hub sign-ins changed on the local server (`remote_hubs_updated`):
// a sign-in was added or replaced, or a Hub rejected its key.
const remoteHubsListeners = new Set<() => void>();

export function subscribeRemoteHubsUpdated(listener: () => void): () => void {
  remoteHubsListeners.add(listener);
  return () => remoteHubsListeners.delete(listener);
}

export function noteRemoteHubsUpdated(): void {
  for (const l of remoteHubsListeners) l();
}
