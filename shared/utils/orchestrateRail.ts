import { canRunEpicFromSession } from './epicPlanning.js';

/**
 * Which Orchestrate chat's workers the rail (web) or sheet (mobile) shows for
 * the open session. An Orchestrate chat shows its own workers, even when it
 * is itself a worker that was switched to Orchestrate; any other worker shows
 * its parent's list. Null when there is no rail.
 */
export function orchestrateRailParentId(
  session:
    | {
        id?: string | null;
        session_mode?: string | null;
        spawned_from_session_id?: string | null;
        epic_planning?: number | null;
        linked_spec_item_id?: string | null;
        spike_card_id?: string | null;
        deleted_at?: string | null;
      }
    | null
    | undefined,
): string | null {
  if (!session?.id) return null;
  // Epic mode with planning off manages the epic from this chat. The rail
  // stays here; the session does not become Orchestrate.
  if (sessionHostsSpawnedWorkers(session)) return session.id;
  if (session.spawned_from_session_id) return session.spawned_from_session_id;
  // While planning, a person can still start single tickets from the epic.
  return canRunEpicFromSession(session) ? session.id : null;
}

/** This chat starts workers: Orchestrate, or Epic mode with planning off. */
export function sessionHostsSpawnedWorkers(
  session:
    | { id?: string | null; session_mode?: string | null; epic_planning?: number | null }
    | null
    | undefined,
): boolean {
  return (
    !!session?.id &&
    (session.session_mode === 'orchestrate' ||
      (session.session_mode === 'scoping' && session.epic_planning === 0))
  );
}
