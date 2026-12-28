/**
 * Who lands next, among approved runs that would invalidate each other.
 *
 * Without this, runs that go green together all chase the base branch: one
 * lands, every other run whose files overlap re-validates in parallel, the
 * first of those lands and invalidates the rest again. N runs cost on the
 * order of N squared rounds of review and CI for the same landing order.
 *
 * Here a run that passed review and checks takes a place in line before its
 * base-drift check. It waits while a run ahead of it touches the same ground
 * (the overlap rule of base-drift.ts), and keeps its turn through whatever
 * re-validation it then needs, up to the push and merge. So it re-validates at
 * most once for the runs ahead of it, against the commit it lands on. Runs
 * with nothing in common never wait for each other.
 *
 * A turn is given up on any fix turn, failure, cancel or park without an
 * automatic push, so a run that needs work never holds up finished ones.
 *
 * This saves work; it is not what keeps landings safe. The base-drift check
 * and the landing lock (push-lock.ts) still judge every push, so a turn that
 * expires, or a line lost to a Hub restart, costs an extra round at worst.
 * That is also why it lives in memory: a run's orchestrator does too.
 */
import { overlappingGround } from './base-drift.js';
import type { CancelSignal } from './fix-dispatch.js';

/** A turn held longer than this passes on, so a wedged run cannot block a project. */
export const LANDING_TURN_MAX_MS = 60 * 60_000;

interface Place {
  runId: string;
  scope: string;
  paths: string[];
  /** Set once it is this run's turn. */
  expiry: ReturnType<typeof setTimeout> | null;
  grant: (() => void) | null;
}

/** Places in arrival order, per project and base branch. */
const lines = new Map<string, Place[]>();

function placesAhead(place: Place): Place[] {
  const line = lines.get(place.scope) ?? [];
  const ahead: Place[] = [];
  for (const other of line) {
    if (other === place) break;
    if (overlappingGround(other.paths, place.paths).length > 0) ahead.push(other);
  }
  return ahead;
}

function leave(place: Place): void {
  const line = lines.get(place.scope);
  const at = line?.indexOf(place) ?? -1;
  if (!line || at === -1) return;
  line.splice(at, 1);
  if (place.expiry) clearTimeout(place.expiry);
  if (line.length === 0) lines.delete(place.scope);
  for (const next of [...line]) advance(next);
}

function advance(place: Place): void {
  if (place.expiry || placesAhead(place).length > 0) return;
  place.expiry = setTimeout(() => {
    console.warn(
      `[finalize-landing] run=${place.runId} held its landing turn on ${place.scope} for over ` +
        `${LANDING_TURN_MAX_MS / 60_000} minutes; letting the next run go`,
    );
    leave(place);
  }, LANDING_TURN_MAX_MS);
  place.expiry.unref?.();
  place.grant?.();
  place.grant = null;
}

/**
 * Take a place in line for `scope` and wait for this run's turn. A run that
 * already has its turn gets it again at once. `waited` tells the caller that
 * time passed, so what it knew about HEAD may be old.
 *
 * Every `granted` must be paired with a {@link releaseLandingTurn}.
 */
export async function takeLandingTurn(args: {
  /** Project and base branch being landed on. */
  scope: string;
  runId: string;
  /** Files the branch changes. */
  paths: string[];
  signal?: CancelSignal;
  /** Called once if the run has to wait, with the number of runs it waits for. */
  onWait?: (runsAhead: number) => void;
}): Promise<{ kind: 'granted'; waited: boolean } | { kind: 'aborted' }> {
  const { scope, runId, paths, signal } = args;
  if (signal?.aborted) return { kind: 'aborted' };
  if (lines.get(scope)?.some((p) => p.runId === runId && p.expiry)) {
    return { kind: 'granted', waited: false };
  }
  const place: Place = { runId, scope, paths, expiry: null, grant: null };
  const line = lines.get(scope);
  if (line) line.push(place);
  else lines.set(scope, [place]);
  advance(place);
  if (place.expiry) return { kind: 'granted', waited: false };

  args.onWait?.(placesAhead(place).length);
  return new Promise((resolve) => {
    const unsubscribe = signal?.onAbort(() => {
      leave(place);
      resolve({ kind: 'aborted' });
    });
    place.grant = () => {
      unsubscribe?.();
      resolve({ kind: 'granted', waited: true });
    };
  });
}

/** Give up this run's turn. Safe to call for a run that has none. */
export function releaseLandingTurn(runId: string): void {
  for (const line of [...lines.values()]) {
    const place = line.find((p) => p.runId === runId);
    if (place) leave(place);
  }
}

export function __resetLandingTurnsForTests(): void {
  for (const line of lines.values()) {
    for (const place of line) if (place.expiry) clearTimeout(place.expiry);
  }
  lines.clear();
}
