// Codex CLI auth introspection.
//
// The Codex CLI stores credentials + auth mode in `~/.codex/auth.json`:
//
//   {
//     "auth_mode": "chatgpt" | "apikey",
//     "OPENAI_API_KEY": "sk-..." | null,
//     "tokens": { "access_token": "...", ... } | null,
//     "last_refresh": "..."
//   }
//
// We need to know the mode at session spawn time because the ChatGPT backend
// rejects most `--model <id>` arguments with HTTP 400 ("The '<model>' model
// is not supported when using Codex with a ChatGPT account."), whereas the
// API-key backend accepts the full public model list. When the caller has a
// stale / unsupported model persisted on an old session, we drop the flag
// and let Codex fall back to its built-in default for the active auth mode.
//
// This file is read-only with respect to Codex — we never modify auth.json.
// Reads are wrapped in try/catch so a missing or malformed file doesn't
// crash the server; callers get `null` and can choose to pass --model
// through unchanged (preserves prior behavior).

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export type CodexAuthMode = 'chatgpt' | 'apikey' | 'unknown';

export interface CodexAuthInfo {
  mode: CodexAuthMode;
  /** Absolute path inspected. Useful for log lines when something is off. */
  path: string;
  /** True if auth.json existed and was parsed. */
  present: boolean;
}

/**
 * Models accepted under `auth_mode: chatgpt` on codex-cli 0.156.
 * Keep in sync with server/config.ts → engineValidModels['codex-cli']. Any
 * model outside this set will be stripped from `--model` to let Codex fall
 * back to its ChatGPT default. API-key mode is permissive and we don't
 * filter there.
 */
export const CODEX_CHATGPT_ALLOWED_MODELS: readonly string[] = [
  // Models safe to forward under ChatGPT OAuth without a capability check.
  // Empty: every Codex model is gated by the account's `models_cache.json`
  // (see codex-model-capability.ts), because workspace admins enable models
  // per workspace and newer ids need a newer CLI. Gated ids pass through
  // `shouldPassModelFlag`'s `extraAllowed` param only when advertised, so an
  // unavailable or stale persisted id drops --model and Codex uses its default.
  //
  // Every gpt-5.x id is retired for ChatGPT sign-in (gpt-5.5 on 2026-10-14,
  // gpt-5.4 / gpt-5.4-mini on 2026-08-31, gpt-5.2 earlier, the gpt-5.6 tiers
  // dropped from the picker on 2026-12-02). They still pass under API-key auth.
];

/**
 * Read ~/.codex/auth.json and report the active auth mode. Never throws —
 * missing/unreadable/malformed files collapse to `unknown`.
 *
 * **Profile awareness.** The reading is intentionally NOT profile-scoped.
 * `codex exec --profile <name>` selects a named entry from
 * `$CODEX_HOME/config.toml` that overrides model / provider / sandbox /
 * approval policy — none of which touch auth mode. The auth_mode (chatgpt
 * vs. apikey) is global to the codex install and lives in `auth.json`, set
 * once by the device-login flow or by exporting OPENAI_API_KEY. So a
 * non-default profile does NOT need to be threaded here; the active
 * `auth.json` is correct regardless of which profile is active. Revisit
 * only if a future codex release moves credentials into profile-scoped
 * files.
 */
export function detectCodexAuthMode(codexHome?: string): CodexAuthInfo {
  const root = codexHome ?? join(homedir(), '.codex');
  const path = join(root, 'auth.json');
  if (!existsSync(path)) {
    return { mode: 'unknown', path, present: false };
  }
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as { auth_mode?: unknown };
    if (parsed.auth_mode === 'chatgpt') return { mode: 'chatgpt', path, present: true };
    if (parsed.auth_mode === 'apikey') return { mode: 'apikey', path, present: true };
    return { mode: 'unknown', path, present: true };
  } catch {
    return { mode: 'unknown', path, present: false };
  }
}

/**
 * Picker choice meaning "let Codex pick": offered when the account's models
 * cache can't be read or lists none of our ids, so an authenticated Codex
 * stays selectable without advertising unverified model ids. Never forwarded
 * as `--model`.
 */
export const CODEX_AUTO_MODEL = 'codex-default';

/**
 * Decide whether `--model <id>` should be passed to `codex exec`. Under
 * ChatGPT OAuth, only the curated allowlist is safe; everything else gets
 * rejected with HTTP 400 by the ChatGPT backend. Under apikey/unknown, we
 * pass the model through so existing/legacy configurations keep working.
 */
export function shouldPassModelFlag(
  mode: CodexAuthMode,
  model: string | null | undefined,
  /**
   * Capability-derived model IDs the installed codex-cli advertises (e.g.
   * gpt-6.2-sol once the host CLI serves it). Allowed in addition to the
   * static baseline so a selected+advertised newer model isn't stripped.
   */
  extraAllowed?: readonly string[],
): boolean {
  if (!model || model === CODEX_AUTO_MODEL) return false;
  if (mode !== 'chatgpt') return true;
  if (CODEX_CHATGPT_ALLOWED_MODELS.includes(model)) return true;
  return !!extraAllowed && extraAllowed.includes(model);
}
