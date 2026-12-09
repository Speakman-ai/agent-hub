/**
 * Hub — the org/user home surface (assistant + Dashboard / Org / Todos /
 * Reminders / Calendar / Mail / Chat / Google Chat / Support).
 *
 * Constants and parsers shared by web, mobile, and the server so nav hashes,
 * the hidden Hub project, and the assistant agent id cannot drift.
 */

export const HUB_PROJECT_ID = '__hub__';
export const HUB_ASSISTANT_AGENT_ID = '__hub_assistant__';
export const HUB_ASSISTANT_ROLE = 'hub-assistant';
export const HUB_SESSION_MODE = 'hub';
export const HUB_SESSION_NAME = 'Hub';

/** Name the Server Agent (the per-user Hub assistant) uses until the user renames it. */
export const DEFAULT_SERVER_AGENT_NAME = 'Server Agent';
export const SERVER_AGENT_LIMITS = { name: 60, instructions: 8000, skills: 50 } as const;

/**
 * A skill the user added to their Server Agent. `projectId` set means a skill
 * from that project's store; unset means the global or bundled tier.
 */
export interface ServerAgentSkillRef {
  id: string;
  projectId?: string;
}

/**
 * Workspace panes inside Hub. `agent` is the Server Agent (the user's Hub
 * assistant) and `agent-settings` its name/instructions page; `today` is the
 * personal dashboard, still reachable by link but no longer in the nav.
 */
export const HUB_WORKSPACE_PANES = [
  'agent',
  'agent-settings',
  'today',
  'org',
  'todos',
  'reminders',
  'calendar',
  'mail',
  'chat',
  'google-chat',
  'support',
] as const;
export type HubWorkspacePane = (typeof HUB_WORKSPACE_PANES)[number];
export const DEFAULT_HUB_PANE: HubWorkspacePane = 'agent';

/** Retired top-level views that now live inside Hub. */
export const LEGACY_HUB_VIEWS: Record<string, HubWorkspacePane> = {
  home: 'today',
  dashboard: 'org',
  todos: 'todos',
  calendar: 'calendar',
  gmail: 'mail',
  'support-overview': 'support',
};

export function isHubProjectId(id: string | null | undefined): boolean {
  return id === HUB_PROJECT_ID;
}

export function isHubSystemProject(
  project:
    | {
        id?: string | null;
        kind?: string | null;
        workspaceKind?: string | null;
        organizationId?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!project) return false;
  return (
    project.id === HUB_PROJECT_ID ||
    (project.kind === 'system' &&
      project.workspaceKind !== 'organization' &&
      !project.organizationId)
  );
}

export function isOrganizationSystemProject(
  project: { workspaceKind?: string | null; organizationId?: string | null } | null | undefined,
): boolean {
  return Boolean(project && (project.workspaceKind === 'organization' || project.organizationId));
}

export function isHubAssistantRole(role: string | null | undefined): boolean {
  return (role ?? '').trim().toLowerCase() === HUB_ASSISTANT_ROLE;
}

const HUB_ASSISTANT_GATEWAY_ID_RE = new RegExp(`^hub~[0-9a-f]{12}~${HUB_ASSISTANT_AGENT_ID}$`);

/**
 * Whether an agent id is the Server Agent: this server's, or a Hub's as the
 * desktop gateway names it (`hub~<hub key>~__hub_assistant__`).
 */
export function isHubAssistantAgentId(id: string | null | undefined): boolean {
  if (!id) return false;
  return id === HUB_ASSISTANT_AGENT_ID || HUB_ASSISTANT_GATEWAY_ID_RE.test(id);
}

export function isHubWorkspacePane(value: unknown): value is HubWorkspacePane {
  return typeof value === 'string' && (HUB_WORKSPACE_PANES as readonly string[]).includes(value);
}

export function parseHubPane(value: unknown): HubWorkspacePane {
  return isHubWorkspacePane(value) ? value : DEFAULT_HUB_PANE;
}

/**
 * `#/hub/summary` was the Daily Summary pane. Summaries post to the user's
 * Summaries chat channel now, so links to it open that channel.
 */
export const SUMMARIES_PANE_ALIAS = 'summary';

export function isSummariesPaneAlias(value: unknown): boolean {
  return value === SUMMARIES_PANE_ALIAS;
}

export function hubPaneFromLegacyView(view: string | null | undefined): HubWorkspacePane | null {
  if (!view) return null;
  return LEGACY_HUB_VIEWS[view] ?? null;
}

/** A Hub pane is on screen: the `hub` view or a retired view that now opens one. */
export function isHubRoute(view: string | null | undefined): boolean {
  return view === 'hub' || hubPaneFromLegacyView(view) !== null;
}

/** All hidden workflow workspaces, without confusing an organization with the Hub singleton. */
export function isInternalSystemProject(
  project:
    | {
        id?: string | null;
        kind?: string | null;
        workspaceKind?: string | null;
        organizationId?: string | null;
      }
    | null
    | undefined,
): boolean {
  return Boolean(
    project &&
    (isHubSystemProject(project) ||
      project.workspaceKind === 'organization' ||
      project.organizationId),
  );
}
