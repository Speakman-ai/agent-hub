/**
 * Names of the `ahub_` keys the server mints for agents rather than people:
 *   - `spawn:<sessionId>`: a session's own key (`spawn-creds-mint.ts`)
 *   - `spawn-recovery (<shortId>)`: written into a session's credential file
 *     after `/api/auth/setup` (`spawn-creds-setup-recovery.ts`)
 *   - `autopilot:<...>`: autopilot workers
 *
 * They belong to a user but are held by an agent, so they never count as
 * that person. `api-keys-store.ts` hides the same set from key lists; keep
 * its SQL filter in step with this list.
 */
const AGENT_KEY_NAME_PREFIXES = ['spawn:', 'spawn-recovery ', 'autopilot:'] as const;

export function isAgentKeyName(name: unknown): boolean {
  return typeof name === 'string' && AGENT_KEY_NAME_PREFIXES.some((p) => name.startsWith(p));
}
