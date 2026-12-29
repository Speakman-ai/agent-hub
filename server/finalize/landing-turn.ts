/**
 * Who lands next, among approved runs that would invalidate each other.
 *
 * Without this, runs that go green together all chase the base branch: one
 * lands, every other run that collides with it re-validates in parallel, the
 * first of those lands and invalidates the rest again. N runs cost on the
 * order of N squared rounds of review and CI for the same landing order.
 *
 * Here a run that passed review and checks takes a place in line before its
 * base-drift check. It waits while a run ahead of it collides with it
 * (landing-collision.ts), and keeps its turn through whatever re-validation it
 * then needs, up to the push and merge. So it re-validates at most once for the
 * runs ahead of it, against the commit it lands on. Runs that merge cleanly
 * never wait for each other, whatever files they share.
 *
 * Whether two runs collide is asked again whenever a run leaves the line or
 * its commits change, and an answer only counts for the exact commits it was
 * given for.
 *
 * A turn is given up on any fix turn, failure, cancel or park without an
 * automatic push, so a run that needs work never holds up finished ones.
 *
 * This saves work; it is not what keeps landings safe. The base-drift check
 * and the landing lock (push-lock.ts) still judge every push, so a turn that
 * expires, or a line lost to a Hub restart, costs an extra round at worst.
 * That is also why it lives in memory: a run's orchestrator does too.
 */
import type { CancelSignal } from './fix-dispatch.js';
import type { LandingChange } from './landing-collision.js';

/** A turn held longer than this passes on, so a wedged run cannot block a project. */
export const LANDING_TURN_MAX_MS = 60 * 60_000;

/** Must `behind` wait for `ahead` to land? */
export type LandingsCollide = (ahead: LandingChange, behind: LandingChange) => Promise<boolean>;

/** Told how many runs a run waits for, and which, whenever the number changes. */
export type OnLandingWait = (runsAhead: number, aheadRunIds: string[]) => void;

interface Place {
  runId: string;
  scope: string;
  change: LandingChange;
  collides: LandingsCollide;
  /** Last answer per run ahead, and the commits it holds for. */
  answers: Map<Place, { commits: string; collides: boolean }>;
  /** A judging pass is running; `stale` asks it to go again. */
  judging: boolean;
  stale: boolean;
  /** Last count given to `onWait`. */
  runsAhead: number;
  onWait?: OnLandingWait;
  /** Set once it is this run's turn. */
  expiry: ReturnType<typeof setTimeout> | null;
  grant: () => void;
}

/** Places in arrival order, per project and base branch. */
const lines = new Map<string, Place[]>();

function inLine(place: Place): boolean {
  return lines.get(place.scope)?.includes(place) ?? false;
}

function commitsOf(ahead: Place, behind: Place): string {
  return [ahead, behind].flatMap(({ change }) => [change.baseSha, change.headSha]).join(' ');
}

async function mustWaitFor(ahead: Place, place: Place): Promise<boolean> {
  const commits = commitsOf(ahead, place);
  const known = place.answers.get(ahead);
  if (known?.commits === commits) return known.collides;
  let collides: boolean;
  try {
    collides = await place.collides(ahead.change, place.change);
  } catch (err) {
    console.warn(
      `[finalize-landing] run=${place.runId} could not be compared with run=${ahead.runId}, ` +
        `waiting for it: ${err instanceof Error ? err.message : String(err)}`,
    );
    collides = true;
  }
  place.answers.set(ahead, { commits, collides });
  return collides;
}

/** Give `place` its turn if no run ahead collides with it, or report how many do. */
async function judge(place: Place): Promise<void> {
  place.stale = true;
  if (place.judging) return;
  place.judging = true;
  try {
    while (place.stale && inLine(place) && !place.expiry) {
      place.stale = false;
      const line = lines.get(place.scope) ?? [];
      const before = line.slice(0, line.indexOf(place));
      const waits = await Promise.all(before.map((ahead) => mustWaitFor(ahead, place)));
      // The line moved on during the comparison: judge the line as it is now.
      if (place.stale || !inLine(place)) continue;
      const aheadRunIds = before.filter((_, i) => waits[i]).map((ahead) => ahead.runId);
      const runsAhead = aheadRunIds.length;
      if (runsAhead === 0) startTurn(place);
      else if (runsAhead !== place.runsAhead) {
        place.runsAhead = runsAhead;
        place.onWait?.(runsAhead, aheadRunIds);
      }
    }
  } finally {
    place.judging = false;
  }
}

function judgeBehind(scope: string, from: number): void {
  for (const place of (lines.get(scope) ?? []).slice(from)) {
    if (!place.expiry) void judge(place);
  }
}

function leave(place: Place): void {
  const line = lines.get(place.scope);
  const at = line?.indexOf(place) ?? -1;
  if (!line || at === -1) return;
  line.splice(at, 1);
  if (place.expiry) clearTimeout(place.expiry);
  if (line.length === 0) lines.delete(place.scope);
  for (const other of line) other.answers.delete(place);
  judgeBehind(place.scope, at);
}

function startTurn(place: Place): void {
  place.expiry = setTimeout(() => {
    console.warn(
      `[finalize-landing] run=${place.runId} held its landing turn on ${place.scope} for over ` +
        `${LANDING_TURN_MAX_MS / 60_000} minutes; letting the next run go`,
    );
    leave(place);
  }, LANDING_TURN_MAX_MS);
  place.expiry.unref?.();
  place.grant();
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
  change: LandingChange;
  collides: LandingsCollide;
  signal?: CancelSignal;
  onWait?: OnLandingWait;
}): Promise<{ kind: 'granted'; waited: boolean } | { kind: 'aborted' }> {
  const { scope, runId, change, collides, signal, onWait } = args;
  if (signal?.aborted) return { kind: 'aborted' };
  if (lines.get(scope)?.some((p) => p.runId === runId && p.expiry)) {
    updateLandingChange(runId, change);
    return { kind: 'granted', waited: false };
  }
  return new Promise((resolve) => {
    const place: Place = {
      ...{ runId, scope, change, collides, onWait },
      answers: new Map(),
      judging: false,
      stale: false,
      runsAhead: 0,
      expiry: null,
      grant: () => {
        unsubscribe?.();
        resolve({ kind: 'granted', waited: place.runsAhead > 0 });
      },
    };
    const unsubscribe = signal?.onAbort(() => {
      leave(place);
      resolve({ kind: 'aborted' });
    });
    const line = lines.get(scope);
    if (line) line.push(place);
    else lines.set(scope, [place]);
    void judge(place);
  });
}

/** Does this run have a place in line, waiting or with its turn? */
export function inLandingLine(runId: string): boolean {
  return [...lines.values()].some((line) => line.some((p) => p.runId === runId));
}

/**
 * A run in line now has other commits, after a rebase or a fix: judge the runs
 * behind it against those. Safe to call for a run that is not in line.
 */
export function updateLandingChange(runId: string, change: LandingChange): void {
  for (const [scope, line] of lines) {
    const at = line.findIndex((p) => p.runId === runId);
    if (at === -1) continue;
    line[at].change = change;
    judgeBehind(scope, at);
  }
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
