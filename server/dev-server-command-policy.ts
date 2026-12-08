/**
 * Who may change what a project's dev server runs. The dev server config runs
 * in a shell on the Hub and on the desktop machines of desktop-run sessions,
 * so every route that writes it (project PATCH, dev server wizard apply) and
 * every write of a secret value that would run code (secrets routes, wizard
 * secrets) uses this one policy, gated like the pre-push hook.
 *
 * The config is compared as a whole: a field counts as changing what runs
 * unless it is listed in INERT_DEV_SERVER_FIELDS. A new field is therefore
 * gated until someone decides it is inert.
 */
import type { Request } from 'express';
import { isAgentRequest, isLocalBundledServer, type AuthenticatedRequest } from './auth.js';
import { hasAtLeastRole } from './roles.js';
import { getSessionOwner } from './session-ownership.js';
import { isDeniedDevServerEnvName } from '../shared/utils/desktopRunnerProtocol.js';
import type { SessionRow } from './types.js';

/** Dev server fields that only describe how the Hub watches or routes to the server. */
export const INERT_DEV_SERVER_FIELDS: ReadonlySet<string> = new Set([
  'portMap',
  'healthPath',
  'readyTimeoutMs',
  'captureRoutes',
  'idleTTL',
  'previewOnPullRequests',
]);

/**
 * A canonical form of validated config. Strings compare exactly: both sides
 * come from the same validator, which already trims the fields it trims, and
 * env values run as given. Only an empty object or array equals a missing
 * one, since older saves lack the schema defaults (`env: {}`).
 */
function stable(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? 'null' : `[${value.map(stable).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (entries.length === 0) return 'null';
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The next dev server config would run something different from the saved
 * one: any field outside INERT_DEV_SERVER_FIELDS differs (commands, env,
 * secret names, cwd, packages, and anything added later). Removing the whole
 * config runs nothing, so it is not a change.
 */
export function devServerExecutionChanges(prev: unknown, next: unknown): boolean {
  if (next === null || next === undefined) return false;
  const a = (prev && typeof prev === 'object' ? prev : {}) as Record<string, unknown>;
  const b = (typeof next === 'object' ? next : {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (INERT_DEV_SERVER_FIELDS.has(key)) continue;
    if (stable(a[key]) !== stable(b[key])) return true;
  }
  return false;
}

/**
 * Secret names whose value would run code in the dev server (`NODE_OPTIONS`,
 * `BASH_ENV`, `LD_*`, ...; the deny list the desktop also drops). Gated
 * whether or not the name is in `secretKeys` yet, since adding it there
 * later would pick up a value planted now.
 */
export function codeRunningSecretNames(names: Iterable<string>): string[] {
  return [...names].filter((n) => isDeniedDevServerEnvName(n));
}

export interface DevServerCommandRefusal {
  status: 403;
  code: 'dev_server_command_requires_person' | 'dev_server_command_requires_admin';
  error: string;
}

/**
 * The wizard's own agent, in a wizard session a signed-in person started for
 * this project (marked by the wizard route) and has not completed. Its key is
 * the session's spawn key, which such sessions get even on Hubs with a global
 * key (`userScopedApiKey` in chat.ts). A session header is never enough: any
 * agent can send one. Any other agent key, a recovery key included, is not it.
 */
export function wizardSessionMayApply(
  req: Request,
  projectId: string,
  getSession: (id: string) => SessionRow | undefined,
): boolean {
  const r = req as AuthenticatedRequest;
  const sessionId = r.authSpawnSessionId;
  if (!sessionId || !r.authUserId) return false;
  if (getSessionOwner(sessionId) !== r.authUserId) return false;
  const row = getSession(sessionId);
  return !!row && !row.deleted_at && row.dev_server_wizard_project_id === projectId;
}

/** Null when the caller may change what the dev server runs, else why not. */
export function devServerCommandWriteRefusal(req: Request): DevServerCommandRefusal | null {
  const r = req as AuthenticatedRequest;
  if (r.authViaApiKey || r.authViaUserApiKey || isAgentRequest(req)) {
    return {
      status: 403,
      code: 'dev_server_command_requires_person',
      error:
        'Dev server commands, env and code-running secrets must be changed by an Admin in project settings.',
    };
  }
  if (!r.authLocalOrgBypass && !hasAtLeastRole(r.authRole, 'Admin')) {
    return {
      status: 403,
      code: 'dev_server_command_requires_admin',
      error:
        'Changing dev server commands, env or code-running secrets requires the Admin role or higher.',
    };
  }
  return null;
}

/**
 * The gate for setup wizards and the secrets routes. A local install skips
 * it: there the dev server runs only on the machine its agents already have
 * a shell on.
 */
export function executionWriteRefusal(req: Request): DevServerCommandRefusal | null {
  return isLocalBundledServer() ? null : devServerCommandWriteRefusal(req);
}
