/**
 * CLI HOME on the local desktop app.
 *
 * A hosted Hub pins every agent spawn and every engine sign-in to a Hub-owned
 * HOME under the data dir (`per-user-home.ts`, `host-cli-home.ts`) so users
 * never share CLI logins. The local desktop app (`AGENT_HUB_MODE=local`) has
 * one user who owns the machine, and should behave like opening a folder in an
 * editor: agents see the user's own `~/.ssh`, `~/.gitconfig`, shell profile and
 * existing CLI logins, and a sign-in done in the app also works in the user's
 * terminal. In local mode the CLI HOME is therefore the real home directory.
 *
 * Because that HOME belongs to the user, the Hub never deletes anything in it:
 * per-engine sign-out is refused in local mode (the user signs out with the CLI
 * itself), and the delete helpers only accept paths inside the data dir
 * (`assertInsideDataDir` in `data-dir-guard.ts`).
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import os from 'os';
import type { NextFunction, Request, Response } from 'express';
import path from 'path';
import { isLocalBundledServer } from './local-mode.js';
import { ensurePerUserHome } from './per-user-home.js';
import { isClaudeLoginCacheValid } from './claude-auth-parse.js';
import { detectCodexAuthMode } from './codex-auth.js';
import { detectGrokAuthMode } from './grok-device-auth-parse.js';
import { homeHasMuseCredential } from './muse-cli.js';
import { cursorOAuthExpiredAt } from './cursor-oauth-expiry.js';

/** True when engine CLIs run under the user's real HOME (local desktop app). */
export function usesUserCliHome(): boolean {
  return isLocalBundledServer();
}

/** The user's real home directory. */
export function userHomeDir(): string {
  return os.homedir();
}

/**
 * HOME an engine CLI reads and writes for `userId`: the real home on the local
 * app, else the user's per-user tree under the data dir (created on demand).
 */
export function cliLoginHome(userId: string, dataDir: string): string {
  if (usesUserCliHome()) return userHomeDir();
  return ensurePerUserHome(userId, dataDir);
}

/** Codex home the CLI uses on the local app: `CODEX_HOME`, else `~/.codex`. */
export function userCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CODEX_HOME?.trim();
  return explicit || path.join(userHomeDir(), '.codex');
}

/**
 * True when Claude Code has a login the CLI will use. The token lives in
 * `.credentials.json` on Linux and Windows, and in the macOS Keychain on a Mac,
 * where the only file trace is the `oauthAccount` record in the global config.
 * `CLAUDE_CONFIG_DIR` moves both files.
 */
export function userClaudeSignedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  const credentialsPath = path.join(
    configDir || path.join(userHomeDir(), '.claude'),
    '.credentials.json',
  );
  try {
    if (isClaudeLoginCacheValid(readFileSync(credentialsPath, 'utf8'))) return true;
  } catch {
    /* no credentials file: check for a Keychain-backed login */
  }
  const globalConfigPath = configDir
    ? path.join(configDir, '.claude.json')
    : path.join(userHomeDir(), '.claude.json');
  try {
    const parsed = JSON.parse(readFileSync(globalConfigPath, 'utf8')) as {
      oauthAccount?: { accountUuid?: unknown; emailAddress?: unknown };
    };
    const account = parsed?.oauthAccount;
    return (
      !!account &&
      typeof account === 'object' &&
      [account.accountUuid, account.emailAddress].some(
        (v) => typeof v === 'string' && v.trim().length > 0,
      )
    );
  } catch {
    return false;
  }
}

/**
 * Best-effort "the user is signed in to this engine's CLI" from the real home.
 * Used for status and availability on the local app; spawns are not gated on
 * it, so the CLI's own error stays the final word.
 */
export function userCliSignedIn(engine: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const home = userHomeDir();
  try {
    switch (engine) {
      case 'claude-code':
        return userClaudeSignedIn(env);
      case 'cursor-agent': {
        if (cursorOAuthExpiredAt(home) !== null) return false;
        const cursorDir = path.join(home, '.cursor');
        return existsSync(cursorDir) && readdirSync(cursorDir).length > 0;
      }
      case 'codex-cli': {
        const info = detectCodexAuthMode(userCodexHome(env));
        return info.present && (info.mode === 'chatgpt' || info.mode === 'apikey');
      }
      case 'grok-cli': {
        const info = detectGrokAuthMode(path.join(home, '.grok'));
        return info.present && info.mode === 'oauth';
      }
      case 'muse-code':
        return homeHasMuseCredential(home);
      default:
        return true;
    }
  } catch {
    return false;
  }
}

/** Shown when a per-engine sign-out is refused on the local app. */
export const LOCAL_CLI_SIGN_OUT_MESSAGE =
  'Agent Hub uses the CLI login on this computer. Sign out with the CLI in a terminal.';

/**
 * Middleware for a My Auth engine path (`/api/auth/me/<engine>-auth/browser`),
 * mounted with `router.use(path, …)`. On the local app, the status read is
 * tagged `localCliLogin: true` so clients replace "Sign out" with a note, and
 * sign-out is refused: the CLI login is the user's own, so the Hub neither runs
 * `<cli> logout` nor deletes anything. Sub-paths (login, cancel) pass through.
 */
export function localCliLoginGuard(req: Request, res: Response, next: NextFunction): void {
  if (!usesUserCliHome() || (req.path !== '/' && req.path !== '')) return next();
  if (req.method === 'DELETE') {
    res.status(409).json({ ok: false, error: LOCAL_CLI_SIGN_OUT_MESSAGE, localCliLogin: true });
    return;
  }
  if (req.method === 'GET') {
    const json = res.json.bind(res);
    res.json = (body?: unknown) =>
      json(
        body && typeof body === 'object' && !Array.isArray(body)
          ? { ...(body as Record<string, unknown>), localCliLogin: true }
          : body,
      );
  }
  next();
}
