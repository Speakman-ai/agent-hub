/** Broadcast when an epic manager holds a card it cannot move without a person. */
export const EPIC_MANAGER_STALLED_EVENT = 'epic_manager_stalled';

/** Broadcast when an epic manager's engine gave out and no other could take over. */
export const EPIC_MANAGER_ENGINE_OUT_EVENT = 'epic_manager_engine_out';

/** Card label the manager (or a person) sets to hold a card out of the ready set. */
export const EPIC_MANAGER_HOLD_LABEL = 'hold';

export function hasHoldLabel(labels: string | null | undefined): boolean {
  if (!labels) return false;
  return labels
    .split(',')
    .map((l) => l.trim().toLowerCase())
    .includes(EPIC_MANAGER_HOLD_LABEL);
}
