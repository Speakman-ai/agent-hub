import { ACTIVE_PROJECT_FRAME, HUB_LEVEL_CLIENT_URL_RE } from '@shared/utils/hubLevelSurfaces';

/**
 * The project the UI is showing, sent as `X-Agent-Hub-Project` on session,
 * agent and message calls and on Hub-level surfaces (reminders, the inbox,
 * Google, Hub chat, the Server Agent). On the desktop server a session, agent
 * or message id has no project in its path, and a Hub-level page belongs to
 * whichever Hub serves the shown project; this header tells the Hub gateway
 * which linked project (and so which Hub) to use. Other servers ignore it.
 */
export const GATEWAY_PROJECT_HEADER = 'X-Agent-Hub-Project';

// Matches the API-relative paths `fetchJSON` takes (`/sessions/s1`) and full
// URLs built on the API base (`http://host/api/sessions/s1`).
const ID_ROUTE_RE = /(?:^|\/api)\/(?:sessions|agents|messages)\/[^/?#]+/;
// A chat attachment upload for a named session, routed like the session.
const SESSION_UPLOAD_RE = /(?:^|\/api)\/upload(?:\/file)?\?(?:[^#]*&)?sessionId=/;
// PR actions keyed by URL (merge, close, status). An Agent Hub-hosted PR's
// URL names the Hub's project id; the header picks which linked Hub owns it.
const PR_ACTION_RE = /(?:^|\/api)\/pr\/[^/?#]+(?:[?#]|$)/;

let currentProjectId: string | null = null;
let currentHubScope = 'local';
const listeners = new Set<(projectId: string | null) => void>();

/**
 * Set the shown project and the Hub scope it implies (`gatewayHubScope` of the
 * project). Both change together, so every Hub-level request and cache reads
 * one answer to "which server is shown" (`getGatewayHubScope`).
 */
export function setGatewayProjectHint(projectId: string | null, hubScope = 'local'): void {
  const next = projectId || null;
  if (next === currentProjectId && hubScope === currentHubScope) return;
  currentProjectId = next;
  currentHubScope = hubScope;
  for (const fn of listeners) fn(next);
}

export function getGatewayProjectHint(): string | null {
  return currentProjectId;
}

/** Which server's Hub-level data is shown: a Hub's URL (`gatewayHubScope`) or `local`. */
export function getGatewayHubScope(): string {
  return currentHubScope;
}

/** Called with the new project whenever the shown project or its Hub changes. */
export function onGatewayProjectHintChange(fn: (projectId: string | null) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The WebSocket frame telling the local server which project this window shows. */
export function activeProjectFrame(projectId: string | null = currentProjectId): string {
  return JSON.stringify({ type: ACTIVE_PROJECT_FRAME, projectId });
}

/** The header for `url` (a path under the API base, or a full API URL), or none. */
export function gatewayProjectHeaders(url: string): Record<string, string> {
  if (!currentProjectId) return {};
  if (
    !ID_ROUTE_RE.test(url) &&
    !HUB_LEVEL_CLIENT_URL_RE.test(url) &&
    !SESSION_UPLOAD_RE.test(url) &&
    !PR_ACTION_RE.test(url)
  ) {
    return {};
  }
  return { [GATEWAY_PROJECT_HEADER]: currentProjectId };
}

/**
 * Which server's Hub-level data a project shows: its Hub's (lower-cased URL)
 * when the project is served through the gateway, else `local`. Pages holding
 * that data are keyed by it so moving to another Hub's project reloads them.
 */
export function gatewayHubScope(
  project:
    | { remoteLink?: { hubUrl?: string | null; gateway?: boolean | null } | null }
    | null
    | undefined,
): string {
  const link = project?.remoteLink;
  if (!link?.gateway || !link.hubUrl) return 'local';
  return link.hubUrl.replace(/\/+$/, '').toLowerCase();
}

/**
 * Key for per-user caches of Hub-level data kept in this browser (Google Chat
 * read state, unread spaces). Another Hub is another account's data, so it
 * gets its own key; the local server keeps the plain user id.
 */
export function hubScopedUserKey(userId: string | null, scope: string): string | null {
  if (scope === 'local') return userId;
  // The desktop's local mode can have no signed-in user; a Hub still gets its own key.
  return `${userId ?? ''}@${scope}`;
}

/**
 * Update state kept for one Hub scope. State from another scope is dropped
 * first, so a count gathered on one Hub never carries into the next.
 */
export function updateForHubScope<T>(
  entry: HubScoped<T> | null,
  scope: string,
  empty: T,
  update: (value: T) => T,
): HubScoped<T> {
  const current = entry && entry.scope === scope ? entry.value : empty;
  return { scope, value: update(current) };
}

/**
 * Wait for a Hub-level request and apply its answer only while `scope` is
 * still the shown Hub (`currentScope()`). Resolves false, without applying,
 * once the person has moved to another Hub or to the local server; a failure
 * then is dropped too, since it belongs to a server no longer shown.
 */
export async function applyIfHubScopeCurrent<T>(
  scope: string,
  currentScope: () => string,
  request: Promise<T>,
  apply: (value: T) => void,
): Promise<boolean> {
  let value: T;
  try {
    value = await request;
  } catch (err) {
    if (currentScope() !== scope) return false;
    throw err;
  }
  if (currentScope() !== scope) return false;
  apply(value);
  return true;
}

/** A value fetched from the server answering one Hub scope (`gatewayHubScope`). */
export interface HubScoped<T> {
  scope: string;
  value: T;
}

/**
 * The value when it came from the server answering `scope`, else null. State
 * such as the Server Agent session reads as missing under another Hub until
 * that Hub's answer arrives, so nothing is sent to the earlier Hub meanwhile.
 */
export function valueForHubScope<T>(entry: HubScoped<T> | null, scope: string): T | null {
  return entry && entry.scope === scope ? entry.value : null;
}

/**
 * The project owning an agent. Agents of a project linked to a Hub arrive with
 * ids unique on this machine (`hub~<hub key>~<agent>`), so two Hubs' agents
 * named alike resolve to their own projects.
 */
export function projectIdForAgent(
  projects: ReadonlyArray<{ id: string; agents?: ReadonlyArray<{ id: string }> }>,
  agentId: string | null | undefined,
): string | null {
  if (!agentId) return null;
  return projects.find((p) => p.agents?.some((a) => a.id === agentId))?.id ?? null;
}
