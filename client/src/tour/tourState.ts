import type { StoredTourState, TourContext, TourDefinition, TourOutcome, TourStep } from './types';

/** A stored row written for an older version of the tour does not count. */
function current(def: TourDefinition, state: StoredTourState | undefined) {
  return state && state.version >= def.version ? state : undefined;
}

/**
 * Parts of `def` to auto-start now, in tour order. Empty when the user
 * dismissed this version, already finished every part, or the remaining parts
 * need context that is not there yet (a project for the main tour's part `b`).
 */
export function partsToAutoStart(
  def: TourDefinition,
  state: StoredTourState | undefined,
  context: TourContext,
): string[] {
  const s = current(def, state);
  if (s?.status === 'dismissed') return [];
  const done = new Set(s?.completedParts ?? []);
  return def.parts
    .filter((p) => !done.has(p.id))
    .filter((p) => !p.requires || context[p.requires] === true)
    .map((p) => p.id);
}

/** The steps of `parts`, in the tour's step order. */
export function stepsForParts(def: TourDefinition, parts: string[]): TourStep[] {
  const wanted = new Set(parts);
  return def.steps.filter((s) => wanted.has(s.part));
}

/**
 * The state to store after a run of `ranParts` ended with `outcome`, or null
 * when nothing should be stored. Dismissing in any part dismisses the tour.
 */
export function nextTourState(
  def: TourDefinition,
  previous: StoredTourState | undefined,
  ranParts: string[],
  outcome: TourOutcome,
): StoredTourState | null {
  if (outcome === 'aborted') return null;
  const prevParts = current(def, previous)?.completedParts ?? [];
  const completedParts =
    outcome === 'completed' ? [...new Set([...prevParts, ...ranParts])].sort() : [...prevParts];
  return { tourId: def.id, status: outcome, version: def.version, completedParts };
}
