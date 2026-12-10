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
  /**
   * For `signed_out`: ids of the saved sign-ins whose key the Hub refused,
   * when the local server knew them. A new sign-in gets a new id.
   */
  rejectedSignIns?: string[];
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

function idsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function stateOf(
  status: HubGatewayStatus,
  hub: string | null,
  rejectedSignIns: unknown,
): HubGatewayProjectState {
  const ids = status === 'signed_out' ? idsOf(rejectedSignIns) : [];
  return ids.length ? { status, hub, rejectedSignIns: ids } : { status, hub };
}

const sameIds = (a: string[] | undefined, b: string[] | undefined) =>
  (a ?? []).join(',') === (b ?? []).join(',');

/** A `hub_gateway_status` event. Unknown shapes are ignored. */
export function applyHubGatewayStatus(
  projectId: unknown,
  status: unknown,
  rejectedSignIns?: unknown,
): void {
  if (typeof projectId !== 'string' || !STATUSES.has(status as HubGatewayStatus)) return;
  liveVersion += 1;
  liveAt.set(projectId, liveVersion);
  const prev = states.get(projectId);
  const next = stateOf(status as HubGatewayStatus, prev?.hub ?? null, rejectedSignIns);
  if (prev?.status === next.status && sameIds(prev.rejectedSignIns, next.rejectedSignIns)) return;
  states = new Map(states);
  states.set(projectId, next);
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
  projects: Array<{
    projectId?: unknown;
    status?: unknown;
    hub?: unknown;
    rejectedSignIns?: unknown;
  }>,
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
    if (newer(p.projectId) && prev) {
      next.set(p.projectId, { ...prev, hub: hub ?? prev.hub });
      continue;
    }
    next.set(
      p.projectId,
      stateOf(p.status as HubGatewayStatus, hub ?? prev?.hub ?? null, p.rejectedSignIns),
    );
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

/**
 * A sign-in to the Hub at `host` succeeded: projects marked signed out there
 * go back to unknown until the gateway reports again, so no project of that
 * Hub keeps its needs-login marker meanwhile.
 */
export function clearHubSignedOut(host: string | null | undefined): void {
  if (!host) return;
  const want = host.toLowerCase();
  let changed = false;
  const next = new Map(states);
  for (const [projectId, state] of states) {
    if (state.status !== 'signed_out' || state.hub?.toLowerCase() !== want) continue;
    next.set(projectId, { status: 'unknown', hub: state.hub });
    changed = true;
  }
  if (!changed) return;
  states = next;
  emit();
}

/** A gateway request answered `hub_auth`: the Hub has no sign-in or rejected the key. */
export interface HubAuthFailure {
  projectId: string | null;
  /** Hub host from the error body. */
  hub: string | null;
}

const hubAuthListeners = new Set<(failure: HubAuthFailure) => void>();

export function subscribeHubAuthFailures(listener: (failure: HubAuthFailure) => void): () => void {
  hubAuthListeners.add(listener);
  return () => hubAuthListeners.delete(listener);
}

export function noteHubAuthFailure(body: unknown): void {
  const b = (body ?? {}) as { projectId?: unknown; hub?: unknown };
  const failure: HubAuthFailure = {
    projectId: typeof b.projectId === 'string' ? b.projectId : null,
    hub: typeof b.hub === 'string' ? b.hub : null,
  };
  for (const l of hubAuthListeners) l(failure);
}
