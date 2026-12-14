type SettingsAgent = {
  role?: string | null;
  local?: boolean | null;
  hubMirror?: boolean | null;
  hubRemoved?: boolean | null;
  foldedInto?: string | null;
  droppedOnLink?: boolean | null;
};

/**
 * Whether Agents settings lists the agent. The Reviewer has its own page. In
 * a linked project (only the gateway marks a project's own agents `local`),
 * a copy of a Hub agent is listed once, as the Hub agent, so edits go to the
 * Hub, and an agent taken out of use (removed on the Hub, folded, dropped)
 * is not listed. Once unlinked they are the project's agents again.
 */
export function isSettingsListedAgent(agent: SettingsAgent): boolean {
  if (agent.role === 'reviewer') return false;
  if (!agent.local) return true;
  return !(agent.hubMirror || agent.hubRemoved || agent.foldedInto || agent.droppedOnLink);
}
