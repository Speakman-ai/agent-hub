import { hubAgentBaseId, linkedAgentPairs } from '@shared/utils/sessionRunSections';
import { isDesktopLocalUi } from './codeMode';

type LinkedProject = {
  remoteLink?: { gateway?: boolean | null } | null;
  agents?: ReadonlyArray<{
    id: string;
    local?: boolean | null;
    role?: string | null;
    active?: boolean | null;
  }>;
};

/**
 * Whether a project offers Hub and Local sessions: the desktop app's own
 * window on a project linked to a Hub. Only then does a Hub agent row hold the
 * project's own local agent (`linkedAgentPairs`); everywhere else every agent
 * has its own row.
 */
export function isLinkedDesktopProject(project: LinkedProject | null | undefined): boolean {
  return isDesktopLocalUi() && !!project?.remoteLink?.gateway;
}

function linkedProjectOf<P extends LinkedProject>(
  projects: readonly P[],
  agentId: string,
): P | null {
  const project = projects.find((p) => p.agents?.some((a) => a.id === agentId));
  return project && isLinkedDesktopProject(project) ? project : null;
}

/** The local agent shown in a Hub agent's row, or null when the row has none. */
export function pairedLocalAgentId(
  projects: readonly LinkedProject[],
  agentId: string,
): string | null {
  const project = linkedProjectOf(projects, agentId);
  if (!project?.agents) return null;
  return linkedAgentPairs(project.agents).get(agentId) ?? null;
}

/** The Hub agent whose row shows this local agent, or null when it has its own row. */
export function hubRowForLocalAgent(
  projects: readonly LinkedProject[],
  agentId: string,
): string | null {
  const project = linkedProjectOf(projects, agentId);
  if (!project?.agents?.some((a) => a.id === agentId && a.local)) return null;
  for (const [hubId, localId] of linkedAgentPairs(project.agents)) {
    if (localId === agentId) return hubId;
  }
  return null;
}

/**
 * Where a chat in a linked desktop project runs: a Hub session (a Hub agent's,
 * or this computer's runner row of one) or a Local session. Null outside a
 * linked desktop project.
 */
export function linkedChatPlace(
  project: LinkedProject | null | undefined,
  session: { agent_id?: string | null; hub_runner_session?: boolean | null } | null | undefined,
): 'hub' | 'local' | null {
  if (!session || !isLinkedDesktopProject(project)) return null;
  return session.hub_runner_session === true || hubAgentBaseId(session.agent_id ?? null)
    ? 'hub'
    : 'local';
}
