import { hubAgentBaseId } from '@shared/utils/sessionRunSections';
import { isDesktopLocalUi } from './codeMode';

type LinkedProject = {
  remoteLink?: { gateway?: boolean | null } | null;
  agents?: ReadonlyArray<{ id: string; local?: boolean | null }>;
};

/**
 * Whether a project offers Hub and Local sessions: the desktop app's own
 * window on a project linked to a Hub. Only then does a Hub agent row hold the
 * project's own agent of the same id; everywhere else every agent has its own
 * row.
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
  const base = hubAgentBaseId(agentId);
  if (!base) return null;
  const project = linkedProjectOf(projects, agentId);
  return project?.agents?.some((a) => a.local && a.id === base) ? base : null;
}

/** The Hub agent whose row shows this local agent, or null when it has its own row. */
export function hubRowForLocalAgent(
  projects: readonly LinkedProject[],
  agentId: string,
): string | null {
  const project = linkedProjectOf(projects, agentId);
  if (!project?.agents?.some((a) => a.id === agentId && a.local)) return null;
  return project.agents.find((a) => !a.local && hubAgentBaseId(a.id) === agentId)?.id ?? null;
}
