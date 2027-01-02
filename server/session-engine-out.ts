/**
 * Whether a session has nothing to run on: its engine gave out (quota or
 * sign-in) and no other engine of its failover chain can take over. A turn
 * started now would end in the same error.
 */
import { readEngineAvailability, type SupportedEngine } from './engine-availability.js';
import { failoverChainFor } from './engine-failover.js';
import { activeExhaustedEngines, parseExhaustedEngines } from './session-failover-memory.js';
import type { AppConfig, SessionRow } from './types.js';

export function sessionEngineOut(
  session: Pick<SessionRow, 'engine' | 'failover_exhausted_engines'>,
  isAvailable: (engine: SupportedEngine) => boolean,
  nowMs: number,
): boolean {
  const engine = session.engine || 'claude-code';
  const out = new Set(
    activeExhaustedEngines(parseExhaustedEngines(session.failover_exhausted_engines), nowMs),
  );
  if (!out.has(engine)) return false;
  return !failoverChainFor(engine).some((e) => !out.has(e) && isAvailable(e));
}

/** {@link sessionEngineOut} with the engines the session's owner is signed in to. */
export function sessionEngineOutForOwner(
  config: AppConfig,
  session: Pick<SessionRow, 'engine' | 'failover_exhausted_engines' | 'owner_user_id'>,
  nowMs: number = Date.now(),
): boolean {
  return sessionEngineOut(
    session,
    (engine) =>
      readEngineAvailability(engine, config, { userId: session.owner_user_id ?? null }).available,
    nowMs,
  );
}
