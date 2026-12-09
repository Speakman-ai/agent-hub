import { isHubRoute } from '@shared/utils/hub';
import { projectIdForAgent } from './gatewayProject';

export interface ShownProjectInput {
  currentView: string;
  projects: ReadonlyArray<{ id: string; agents?: ReadonlyArray<{ id: string }> }>;
  /** Project the settings route shows, used only on settings views. */
  settingsProjectId: string | null;
  /** Project named by the current view's route (`kanban:<id>`, ...). */
  routedProjectId: string | null;
  workflowProjectId: string | null;
  routeProjectId: string | null;
  activeAgentId: string | null | undefined;
  /** The project shown before this view. */
  lastShownProjectId: string | null;
}

/**
 * The project the window shows. Hub pages (reminders, the inbox, Hub chat,
 * the Server Agent) name no project and follow the one shown before them, so
 * opening one never jumps to the active agent's project or the first one: the
 * agent can belong to another project than the board the person last picked.
 */
export function resolveShownProjectId(input: ShownProjectInput): string | null {
  const { projects, currentView } = input;
  const exists = (id: string | null): id is string => !!id && projects.some((p) => p.id === id);
  if (currentView.startsWith('settings') && exists(input.settingsProjectId)) {
    return input.settingsProjectId;
  }
  if (input.routedProjectId) return input.routedProjectId;
  if (input.workflowProjectId) return input.workflowProjectId;
  if (input.routeProjectId) return input.routeProjectId;
  if (isHubRoute(currentView) && exists(input.lastShownProjectId)) {
    return input.lastShownProjectId;
  }
  const byAgent = projectIdForAgent(projects, input.activeAgentId);
  if (byAgent) return byAgent;
  // An agent in no project (the Server Agent) keeps the project shown last.
  if (exists(input.lastShownProjectId)) return input.lastShownProjectId;
  return projects[0]?.id || null;
}
