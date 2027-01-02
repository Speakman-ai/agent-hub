// Per-engine availability + auth probes for one-shot prompt sites
// (project analyze, heartbeats, crons, memory reconciliation, etc.).
//
// Auth model: strictly per-account. Claude / Cursor / Codex / Grok availability
// is resolved ONLY from the acting user's own stored keys and per-user HOME
// OAuth caches — there is no host or org-owner fallback. A probe with no
// `userId` reports those engines as unavailable. Gemini is the one exception:
// it is host-configured (it backs wiki embeddings + the Gemini CLI), so its
// availability reads the host `geminiApiKey` / `GEMINI_API_KEY`.
//
// Read-only with respect to credentials; never writes
// auth files.

import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import type { AppConfig } from './types.js';
import { invalidateCursorAuthCache } from './cursor-auth-cache.js';
import { userHasEngineCreds } from './per-user-cli-spawn.js';
import { usesUserCliHome } from './local-cli-home.js';

export type SupportedEngine =
  | 'claude-code'
  | 'cursor-agent'
  | 'codex-cli'
  | 'gemini-cli'
  | 'grok-cli'
  | 'muse-code';

/**
 * Why an engine is unavailable. Used by the resolver to pick a clear
 * user-facing error message and by the config route for telemetry.
 *
 * - `no-binary`: the configured CLI binary path doesn't exist.
 * - `no-credentials`: binary exists but no auth source is configured for the
 *   acting user (no stored key, no per-user OAuth cache), or there is no
 *   acting user at all.
 * - `expired`: reserved; no engine reports this anymore now that auth is
 *   per-account (we collapse expiry into `no-credentials`).
 * - `unknown`: probe ran but couldn't determine availability.
 */
export type EngineUnavailableReason = 'no-binary' | 'no-credentials' | 'expired' | 'unknown';

export interface EngineAvailability {
  engine: SupportedEngine;
  available: boolean;
  /** Populated only when `available` is false. */
  reason?: EngineUnavailableReason;
  /** Populated only when `available` is false. Short, user-readable. */
  detail?: string;
}

export const ALL_SUPPORTED_ENGINES: readonly SupportedEngine[] = [
  'claude-code',
  'cursor-agent',
  'codex-cli',
  'gemini-cli',
  'grok-cli',
  'muse-code',
] as const;

/**
 * Engines reserved for host RAG/embeddings + transcription only — they call the
 * Gemini API key directly and must NEVER be offered as a selectable agent /
 * session / Design Studio engine, nor selected for a one-shot background spawn.
 *
 * `gemini-cli` is the lone member: the interactive Gemini CLI is unusable
 * (Google zeroed the Pro free tier to `limit: 0` on 2026-04-01, so every spawn
 * hard-429s), and a host that configures a Gemini key *for RAG* would otherwise
 * make the gemini-cli availability probe report `available: true` — leaking it
 * into every picker and background resolver. This set is the single source of
 * truth consumed by `engine-resolver` (background) and `buildAuthenticatedModelConfig`
 * (the `/api/config/models` picker feed). If a future engine should also be
 * RAG-only, add it here.
 */
export const RAG_ONLY_ENGINES: ReadonlySet<SupportedEngine> = new Set<SupportedEngine>([
  'gemini-cli',
]);

/**
 * Engines a user may pick for an interactive agent / session / Design Studio
 * run — `ALL_SUPPORTED_ENGINES` minus the RAG-only engines. Derived so it can
 * never drift from the two lists above.
 */
export const SELECTABLE_ENGINES: readonly SupportedEngine[] = ALL_SUPPORTED_ENGINES.filter(
  (engine) => !RAG_ONLY_ENGINES.has(engine),
);

interface ProbeOptions {
  /** Override env reads — primarily for tests. */
  env?: NodeJS.ProcessEnv;
  /**
   * Acting user whose per-account credentials decide Claude / Cursor / Codex /
   * Grok availability. There is no host fallback — when absent, those engines
   * are unavailable.
   */
  userId?: string | null;
}

export function resolveGrokAuthCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const home =
    (typeof env.HOME === 'string' && env.HOME.trim()) ||
    (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
    os.homedir();
  return path.join(home, '.grok', 'auth.json');
}

export function hasGrokCachedLogin(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return existsSync(resolveGrokAuthCachePath(env));
  } catch {
    return false;
  }
}

/**
 * Probe a single engine and return its availability. Never throws;
 * unexpected errors collapse to `{ available: false, reason: 'unknown' }`.
 */
export async function probeEngineAvailability(
  engine: SupportedEngine,
  cfg: AppConfig,
  opts: ProbeOptions = {},
): Promise<EngineAvailability> {
  return readEngineAvailability(engine, cfg, opts);
}

/** {@link probeEngineAvailability} for callers that cannot wait. */
export function readEngineAvailability(
  engine: SupportedEngine,
  cfg: AppConfig,
  opts: ProbeOptions = {},
): EngineAvailability {
  const env = opts.env ?? process.env;
  const userId = opts.userId ?? null;

  // Gemini — the one host-configured engine.
  if (engine === 'gemini-cli') {
    const bin = cfg.geminiBin;
    if (!bin || !existsSync(bin)) {
      return {
        engine,
        available: false,
        reason: 'no-binary',
        detail: `gemini binary not found at "${bin || '(unset)'}". Install Gemini CLI or update geminiBin in Settings.`,
      };
    }
    if (cfg.geminiApiKey || env.GEMINI_API_KEY) return { engine, available: true };
    return {
      engine,
      available: false,
      reason: 'no-credentials',
      detail: 'No Gemini credentials. Set GEMINI_API_KEY in environment or Settings.',
    };
  }

  // Grok Build CLI — strictly per-account (same as Claude / Cursor / Codex).
  if (engine === 'grok-cli') {
    const bin = cfg.grokBin;
    if (!bin || !existsSync(bin)) {
      return {
        engine,
        available: false,
        reason: 'no-binary',
        detail: `grok binary not found at "${bin || '(unset)'}". Install the Grok Build CLI or update grokBin in Settings.`,
      };
    }
    if (!userId && !usesUserCliHome()) {
      return {
        engine,
        available: false,
        reason: 'no-credentials',
        detail:
          'No acting user for this grok-cli run. AI credentials are strictly per-account; attribute the run to a user with their own Grok login.',
      };
    }
    if (userHasEngineCreds(engine, userId, cfg.dataDir)) {
      return { engine, available: true };
    }
    return {
      engine,
      available: false,
      reason: 'no-credentials',
      detail:
        'No grok-cli credentials on your account. Add your own Grok login under Account settings — there is no host or org-owner fallback.',
    };
  }

  if (engine === 'muse-code') {
    const bin = cfg.museBin;
    if (!bin || !existsSync(bin)) {
      return {
        engine,
        available: false,
        reason: 'no-binary',
        detail: `muse binary not found at "${bin || '(unset)'}". Install Muse Code or update museBin in Settings.`,
      };
    }
  }

  // Claude / Cursor / Codex — strictly per-account.
  if (engine === 'cursor-agent') {
    const bin = cfg.cursorBin;
    if (!bin || !existsSync(bin)) {
      return {
        engine,
        available: false,
        reason: 'no-binary',
        detail: `cursor-agent binary not found at "${bin || '(unset)'}". Install Cursor Agent or update cursorBin in Settings.`,
      };
    }
  }
  if (engine === 'codex-cli') {
    const bin = cfg.codexBin;
    if (!bin || !existsSync(bin)) {
      return {
        engine,
        available: false,
        reason: 'no-binary',
        detail: `codex binary not found at "${bin || '(unset)'}". Install Codex CLI or update codexBin in Settings.`,
      };
    }
  }

  if (!userId && !usesUserCliHome()) {
    return {
      engine,
      available: false,
      reason: 'no-credentials',
      detail: `No acting user for this ${engine} run. AI credentials are strictly per-account; attribute the run to a user with their own ${engine} login.`,
    };
  }

  if (userHasEngineCreds(engine, userId, cfg.dataDir)) {
    return { engine, available: true };
  }

  return {
    engine,
    available: false,
    reason: 'no-credentials',
    detail: `No ${engine} credentials on your account. Add your own ${engine} login under Account settings — there is no host or org-owner fallback.`,
  };
}

/**
 * Probe every supported engine in parallel. The result is keyed by engine
 * id; iteration order matches `ALL_SUPPORTED_ENGINES`.
 */
export async function probeAllEngineAvailability(
  cfg: AppConfig,
  opts: ProbeOptions = {},
): Promise<Record<SupportedEngine, EngineAvailability>> {
  const results = await Promise.all(
    ALL_SUPPORTED_ENGINES.map((engine) => probeEngineAvailability(engine, cfg, opts)),
  );
  const out: Partial<Record<SupportedEngine, EngineAvailability>> = {};
  for (const r of results) out[r.engine] = r;
  return out as Record<SupportedEngine, EngineAvailability>;
}

/**
 * Test/maintenance helper — invalidate the cursor auth cache so the next
 * probe re-runs `cursor-agent status`. Re-exported here so callers don't
 * need to import the cache module directly.
 */
export { invalidateCursorAuthCache };
