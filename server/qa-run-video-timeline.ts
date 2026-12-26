/**
 * Case and pause times of a QA run's video, from what the server saw while the
 * run was going. Pure.
 */
import type {
  QaRunVideoCase,
  QaRunVideoCaseRange,
  QaRunVideoRange,
} from '../shared/utils/qaRunVideo.js';

/** Epoch ms throughout. */
export interface QaRunVideoEvents {
  /** Browser tool actions, `[start, end]`; `end` is null while one is going. */
  actions: Array<[number, number | null]>;
  /** Verdicts the QA agent posted. */
  verdicts: Array<{ caseId: string; at: number; verdict?: QaRunVideoCaseRange['verdict'] }>;
}

export interface TimelinePart {
  startedAt: number;
  durationMs: number;
}

/** Kept after an action: the page may still be loading or animating. */
export const PAUSE_MARGIN_AFTER_MS = 1500;
/** Kept before the next one, so it does not start abruptly. */
export const PAUSE_MARGIN_BEFORE_MS = 500;
/** Skipping less than this only makes the picture jump. */
export const MIN_PAUSE_MS = 2000;

export function parseQaRunVideoEvents(raw: string): QaRunVideoEvents {
  try {
    const value = JSON.parse(raw) as Partial<QaRunVideoEvents> | null;
    return {
      actions: Array.isArray(value?.actions) ? value.actions : [],
      verdicts: Array.isArray(value?.verdicts) ? value.verdicts : [],
    };
  } catch {
    return { actions: [], verdicts: [] };
  }
}

/** Where a moment of the run is in the video. Between two parts is where they meet. */
function offsets(parts: readonly TimelinePart[]): { at: (time: number) => number; total: number } {
  let total = 0;
  const placed = parts.map((p) => {
    const offset = total;
    total += p.durationMs;
    return { ...p, offset };
  });
  return {
    total,
    at: (time) => {
      // The newest part that had begun: an ended one holds its last frame for
      // up to a second, over the start of the next.
      const part = placed.filter((p) => p.startedAt <= time).at(-1);
      return part ? part.offset + Math.min(time - part.startedAt, part.durationMs) : 0;
    },
  };
}

const round = (r: QaRunVideoRange): QaRunVideoRange => ({
  startMs: Math.round(r.startMs),
  endMs: Math.round(r.endMs),
});

export function buildQaRunVideoTimeline(
  parts: readonly TimelinePart[],
  events: QaRunVideoEvents,
): { cases: QaRunVideoCase[]; pauses: QaRunVideoRange[]; durationMs: number } {
  const { at, total } = offsets(parts);
  if (parts.length === 0) return { cases: [], pauses: [], durationMs: 0 };
  const last = parts.at(-1)!;
  const endOfVideo = last.startedAt + last.durationMs;
  const actions = events.actions
    .map(([start, end]) => ({ start, end: end ?? endOfVideo }))
    .sort((a, b) => a.start - b.start);

  const cases = new Map<string, QaRunVideoCaseRange[]>();
  let previousVerdict = Number.NEGATIVE_INFINITY;
  /** Verdicts posted together were judged from the same actions. */
  let start: number | null = null;
  for (const v of [...events.verdicts].sort((a, b) => a.at - b.at)) {
    start = actions.find((a) => a.start >= previousVerdict && a.start < v.at)?.start ?? start;
    previousVerdict = v.at;
    if (start === null) continue;
    const range = { startMs: at(start), endMs: at(v.at) };
    // Nothing of it was recorded.
    if (range.endMs <= range.startMs) continue;
    cases.set(v.caseId, [
      ...(cases.get(v.caseId) ?? []),
      { ...round(range), ...(v.verdict ? { verdict: v.verdict } : {}) },
    ]);
  }

  const pauses: QaRunVideoRange[] = [];
  const addPause = (from: number, to: number) => {
    const range = { startMs: at(from), endMs: at(to) };
    if (range.endMs - range.startMs >= MIN_PAUSE_MS) pauses.push(round(range));
  };
  let quietFrom = parts[0]!.startedAt;
  for (const a of actions) {
    addPause(quietFrom, a.start - PAUSE_MARGIN_BEFORE_MS);
    quietFrom = Math.max(quietFrom, a.end + PAUSE_MARGIN_AFTER_MS);
  }
  addPause(quietFrom, endOfVideo);
  return {
    cases: [...cases].map(([caseId, ranges]) => ({ caseId, ranges })),
    pauses,
    durationMs: Math.round(total),
  };
}
