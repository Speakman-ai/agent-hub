/**
 * The engine a QA run goes on with after its engine failed.
 *
 * Chat already retried what was worth retrying in the same session and, when the
 * engine was out of quota or signed out, switched to the next one. What reaches
 * this is the rest: a CLI that died, or a reply it could not read. A fresh session
 * usually gets past that, so the same engine is used again. The next engine of the
 * failover chain takes over on the last retry, or at once when this one cannot work.
 */
import { resolveEffectiveModel } from './effective-model.js';
import { probeAllEngineAvailability } from './engine-availability.js';
import { classifyEngineFailure, failoverChainFor } from './engine-failover.js';
import { activeExhaustedEngines, parseExhaustedEngines } from './session-failover-memory.js';
import type { Agent, AppConfig, SessionRow } from './types.js';

export async function pickQaRetryEngine(args: {
  config: AppConfig;
  agent: Pick<Agent, 'id' | 'model'>;
  ownerUserId: string | null;
  /** The session that failed. */
  failed: Pick<SessionRow, 'engine' | 'model' | 'failover_exhausted_engines'>;
  error: string;
  lastRetry: boolean;
}): Promise<{ engine: string; model: string }> {
  const { config, agent, ownerUserId, failed } = args;
  const engine = failed.engine || 'claude-code';
  const modelFor = (e: string) =>
    resolveEffectiveModel(config, e, {
      agentModel: agent.model ?? null,
      ownerUserId,
      agentId: agent.id,
    });
  const same = () => ({ engine, model: failed.model || modelFor(engine) });
  const kind = classifyEngineFailure(args.error);
  const cannotWork = kind === 'usage-exhausted' || kind === 'engine-auth';
  if (!cannotWork && !args.lastRetry) return same();
  const exhausted = new Set<string>([
    engine,
    ...activeExhaustedEngines(
      parseExhaustedEngines(failed.failover_exhausted_engines ?? null),
      Date.now(),
    ),
  ]);
  const availability = await probeAllEngineAvailability(config, { userId: ownerUserId });
  const next = failoverChainFor(engine).find(
    (e) => !exhausted.has(e) && availability[e]?.available === true,
  );
  return next ? { engine: next, model: modelFor(next) } : same();
}
