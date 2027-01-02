/**
 * Cross-turn engine-exhaustion memory for in-session failover.
 *
 * `engine-failover.ts` decides *whether* to switch and *to which* engine, but
 * its `triedEngines` input only bounds a SINGLE message chain (the
 * `_engineFailoverTried` flag that travels on one auto-continuation/failover
 * dispatch). It has no memory across separate user turns.
 *
 * That gap produced the reported bug: a session that was moved onto Codex by an
 * earlier `claude-code → codex-cli` failover, and then maxes out Codex on a
 * *fresh* user turn, re-walks the Codex chain
 * (`codex-cli → claude-code → grok-cli → cursor-agent`) from scratch and fails
 * over to **claude-code first** — an engine that is itself already exhausted —
 * before it can ever reach grok. The user sees "Codex did not switch to grok".
 *
 * Persistence-agnostic seam that closes the gap. The
 * chat close-handler serializes the returned map into
 * `sessions.failover_exhausted_engines` (JSON
 * `{ "<engine>": { "at": <epochMs>, "until": <epochMs> } }`) and:
 *
 *   1. seeds the failover walk's tried-set with engines whose `until`
 *      has not passed, so the walk skips straight past a dead engine, and
 *   2. records an engine when a `usage-exhausted` / `engine-auth` failover
 *      moves off it, and
 *   3. clears an engine the moment a turn completes cleanly on it (it recovered).
 *
 * Only durable, per-account death (usage exhaustion, auth failure) is recorded.
 * A `transient-exhausted` failover is NOT — the engine's quota and credentials
 * are fine, the provider was merely flaky, so re-selecting it next turn is
 * correct.
 */

/**
 * How long an engine stays on the skip-list when the provider did not say when
 * access returns. A safety cap so a stale mark can never *permanently*
 * blacklist an engine whose quota window reset or whose credentials were fixed
 * but which never happened to run a clean turn. Sized to the longest common
 * rolling quota window we retry across (Anthropic's is ~5h). Recovery is
 * normally detected precisely by {@link clearExhaustedEngine} on the next clean
 * turn, so this only matters when that never happens.
 */
export const FAILOVER_EXHAUSTED_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export interface ExhaustedEngineMark {
  /** When the engine gave out. */
  at: number;
  /** When it is worth trying again. */
  until: number;
}

export type ExhaustedEngineMap = Record<string, ExhaustedEngineMark>;

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * When an engine that gave out at `nowMs` is worth trying again: the time the
 * provider named, or the cooldown when it named none or one already past.
 */
export function engineUsableAgainAt(nowMs: number, resetAtMs: number | null | undefined): number {
  return isTime(resetAtMs) && resetAtMs > nowMs
    ? resetAtMs
    : nowMs + FAILOVER_EXHAUSTED_COOLDOWN_MS;
}

/**
 * Parse the stored JSON blob. Never throws: malformed input collapses to `{}`,
 * so a corrupt column can never break a turn. A bare number is a mark without a
 * known end.
 */
export function parseExhaustedEngines(json: string | null | undefined): ExhaustedEngineMap {
  if (typeof json !== 'string' || !json.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: ExhaustedEngineMap = {};
  for (const [engine, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!engine) continue;
    if (isTime(value)) {
      out[engine] = { at: value, until: engineUsableAgainAt(value, null) };
      continue;
    }
    const mark = value as Partial<ExhaustedEngineMark> | null;
    if (mark && isTime(mark.at) && isTime(mark.until)) {
      out[engine] = { at: mark.at, until: mark.until };
    }
  }
  return out;
}

/**
 * Serialize a map back to a JSON string, or `null` when empty so the column
 * stays `NULL` rather than holding a useless `"{}"`.
 */
export function serializeExhaustedEngines(map: ExhaustedEngineMap): string | null {
  return Object.keys(map).length === 0 ? null : JSON.stringify(map);
}

/**
 * Engines still out as of `nowMs`. These are the ones the failover walk should
 * treat as already tried.
 */
export function activeExhaustedEngines(map: ExhaustedEngineMap, nowMs: number): string[] {
  return Object.entries(map)
    .filter(([, mark]) => nowMs < mark.until)
    .map(([engine]) => engine);
}

/**
 * Return a new map with `engine` marked exhausted at `nowMs`, until the time
 * the provider named. Also drops entries that are over so the blob does not
 * grow without bound.
 */
export function recordExhaustedEngine(
  map: ExhaustedEngineMap,
  engine: string,
  nowMs: number,
  resetAtMs?: number | null,
): ExhaustedEngineMap {
  const next: ExhaustedEngineMap = {};
  for (const [e, mark] of Object.entries(map)) {
    if (nowMs < mark.until) next[e] = mark;
  }
  next[engine] = { at: nowMs, until: engineUsableAgainAt(nowMs, resetAtMs) };
  return next;
}

/**
 * Return a new map with `engine` removed — call when a turn completes cleanly
 * on `engine`, proving its quota/credentials recovered.
 */
export function clearExhaustedEngine(map: ExhaustedEngineMap, engine: string): ExhaustedEngineMap {
  if (!(engine in map)) return map;
  const next = { ...map };
  delete next[engine];
  return next;
}
