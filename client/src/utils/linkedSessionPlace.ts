import {
  defaultSessionPlace,
  hubUnavailableReason,
  linkedAgentPairs,
  type LinkedHubStatus,
  type SessionPlace,
} from '@shared/utils/sessionRunSections';

export interface NewSessionTarget {
  agentId: string;
  /** Null outside a linked desktop project. */
  place: SessionPlace | null;
  /** Set when the session cannot be created; say this instead of calling the server. */
  blocked: string | null;
}

/**
 * Which agent a new session goes to when the caller named an agent but maybe
 * not a place (the top bar's New session, shortcuts, the app menu). In a
 * linked desktop project with no place named, a Hub agent's session goes to
 * the project's matching local agent while the Hub is offline or signed out,
 * and a local agent's session goes to its Hub agent while the Hub answers.
 * A Hub session asked for while the Hub cannot take it is refused with the
 * gateway's offline message.
 */
export function resolveNewSessionTarget({
  agentId,
  agents,
  linkedDesktop,
  hubStatus,
  hub,
  place,
}: {
  agentId: string;
  agents: ReadonlyArray<{
    id: string;
    local?: boolean | null;
    role?: string | null;
    active?: boolean | null;
  }>;
  linkedDesktop: boolean;
  hubStatus: LinkedHubStatus | null | undefined;
  hub?: string | null;
  place?: SessionPlace | null;
}): NewSessionTarget {
  if (!linkedDesktop) return { agentId, place: null, blocked: null };
  const wanted = place ?? defaultSessionPlace(hubStatus);
  const agent = agents.find((a) => a.id === agentId);
  const pairs = linkedAgentPairs(agents);
  if (agent?.local) {
    // With no place named, a local agent's Hub counterpart takes the session
    // while the Hub answers; a local agent with no counterpart stays local.
    const hubAgentId =
      wanted === 'hub' && !place
        ? [...pairs].find(([, localId]) => localId === agentId)?.[0]
        : undefined;
    if (hubAgentId) return { agentId: hubAgentId, place: 'hub', blocked: null };
    return { agentId, place: 'local', blocked: null };
  }
  const localAgentId = pairs.get(agentId);
  if (wanted === 'local' && localAgentId) {
    return { agentId: localAgentId, place: 'local', blocked: null };
  }
  return { agentId, place: 'hub', blocked: hubUnavailableReason(hubStatus, hub) };
}

/**
 * Whether a Local session in this desktop project must wait for a folder: the
 * project lives on a Hub and nothing on this computer is linked to it yet. The
 * person links an existing checkout or clones it first.
 */
export function localSessionNeedsFolder(
  project: { cwd?: string | null; mode?: string | null } | null | undefined,
): boolean {
  if (!project || project.mode === 'workflow') return false;
  return !project.cwd?.trim();
}

/**
 * The retry the folder prompt makes once a folder is linked: the Local agent
 * the first attempt resolved, with the place pinned, so a Hub that comes back
 * online meanwhile cannot turn it into a Hub session.
 */
export function localFolderRetry<O extends object>(
  target: Pick<NewSessionTarget, 'agentId'>,
  opts: O,
): { agentId: string; opts: O & { place: 'local'; folderLinked: true } } {
  return { agentId: target.agentId, opts: { ...opts, place: 'local', folderLinked: true } };
}
