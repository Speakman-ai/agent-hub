/**
 * Picks the embedding backend for wiki and code semantic search.
 *
 * `embeddingProvider` (config.json, or env `AGENT_HUB_EMBEDDING_PROVIDER`):
 * - `auto` (default): Gemini when a key is configured (`geminiApiKey` or
 *   `GEMINI_API_KEY`), otherwise the bundled local model.
 * - `local`: always the local model, even with a Gemini key.
 * - `gemini`: Gemini only; without a key embeddings are off rather than
 *   silently switching to the local model.
 * - `off`: keyword (FTS) search only.
 *
 * Read on every call, so a Gemini key saved in Settings takes effect without a
 * restart.
 */
import config from './config.js';
import type { EmbeddingProviderSetting } from './types.js';

export type EmbeddingProvider = 'gemini' | 'local' | 'off';

export interface EmbeddingProviderInputs {
  embeddingProvider?: EmbeddingProviderSetting | string | null;
  geminiApiKey?: string | null;
}

export function resolveEmbeddingProvider(
  cfg: EmbeddingProviderInputs = config,
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider {
  const setting = String(cfg.embeddingProvider ?? 'auto')
    .trim()
    .toLowerCase();
  if (setting === 'off') return 'off';
  if (setting === 'local') return 'local';
  const hasKey = !!(cfg.geminiApiKey || env.GEMINI_API_KEY);
  if (setting === 'gemini') return hasKey ? 'gemini' : 'off';
  return hasKey ? 'gemini' : 'local';
}
