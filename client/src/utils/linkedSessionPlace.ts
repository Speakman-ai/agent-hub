import {
  defaultSessionPlace,
  hubAgentBaseId,
  hubUnavailableReason,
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
  agents: ReadonlyArray<{ id: string; local?: boolean | null }>;
  linkedDesktop: boolean;
  hubStatus: LinkedHubStatus | null | undefined;
  hub?: string | null;
  place?: SessionPlace | null;
}): NewSessionTarget {
  if (!linkedDesktop) return { agentId, place: null, blocked: null };
  const wanted = place ?? defaultSessionPlace(hubStatus);
  const agent = agents.find((a) => a.id === agentId);
  if (agent?.local) {
    // With no place named, a local agent's Hub counterpart takes the session
    // while the Hub answers; a local agent with no counterpart stays local.
    const hubAgent =
      wanted === 'hub' && !place
        ? agents.find((a) => !a.local && hubAgentBaseId(a.id) === agentId)
        : undefined;
    if (hubAgent) return { agentId: hubAgent.id, place: 'hub', blocked: null };
    return { agentId, place: 'local', blocked: null };
  }
  const base = hubAgentBaseId(agentId);
  const localAgent = base ? agents.find((a) => a.local && a.id === base) : undefined;
  if (wanted === 'local' && localAgent) {
    return { agentId: localAgent.id, place: 'local', blocked: null };
  }
  return { agentId, place: 'hub', blocked: hubUnavailableReason(hubStatus, hub) };
}
