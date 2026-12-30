/**
 * Who started an epic, as its page shows it on web and mobile. The server sends
 * `started_by` only on projects created with the self-running option.
 */
export interface EpicStartedBy {
  /** The agent that started it, or asked a person to allow the start. */
  agent: { id: string | null; name: string | null } | null;
  /** The person who started it or approved its plan. */
  person: { id: string; name: string | null } | null;
}

/** "Started by Dev (agent), approved by ana", or null when nothing is recorded. */
export function epicStartedByLabel(
  epic: { started_by?: EpicStartedBy | null } | null | undefined,
): string | null {
  const by = epic?.started_by;
  const person = by?.person ? by.person.name || 'a person' : null;
  if (!by?.agent) return person ? `Started by ${person}` : null;
  const agent = by.agent.name ? `${by.agent.name} (agent)` : 'an agent';
  return person ? `Started by ${agent}, approved by ${person}` : `Started by ${agent}`;
}
