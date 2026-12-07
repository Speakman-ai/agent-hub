/**
 * The project the UI is showing, sent as `X-Agent-Hub-Project` on session,
 * agent and message calls. On the desktop server a session, agent or message
 * id has no project in its path; this header tells the Hub gateway which
 * linked project (and so which Hub) it belongs to. Other servers ignore it.
 */
export const GATEWAY_PROJECT_HEADER = 'X-Agent-Hub-Project';

// Matches the API-relative paths `fetchJSON` takes (`/sessions/s1`) and full
// URLs built on the API base (`http://host/api/sessions/s1`).
const ID_ROUTE_RE = /(?:^|\/api)\/(?:sessions|agents|messages)\/[^/?#]+/;

let currentProjectId: string | null = null;

export function setGatewayProjectHint(projectId: string | null): void {
  currentProjectId = projectId || null;
}

/** The header for `url` (a path under the API base, or a full API URL), or none. */
export function gatewayProjectHeaders(url: string): Record<string, string> {
  if (!currentProjectId || !ID_ROUTE_RE.test(url)) return {};
  return { [GATEWAY_PROJECT_HEADER]: currentProjectId };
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
