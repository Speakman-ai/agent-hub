/**
 * SessionEnv construction. Sessions always run on the host adapter.
 */

import type { SessionEnv } from './session-env.js';
import { HostSessionEnv, type HostSessionEnvDeps } from './host-session-env.js';
import { checkoutChildEnv } from '../child-env.js';
import config from '../config.js';
import { applySessionTmpDir } from '../session-tmp-dir.js';

export interface CreateSessionEnvOpts {
  sessionId: string;
  worktreePath: string;
  /**
   * Give the session's temp folder to what runs here. Not for dev servers: they
   * also run for project previews, which have no session.
   */
  privateTmp?: boolean;
  /** Dependency overrides (tests, custom allocators). */
  hostDeps?: Omit<HostSessionEnvDeps, 'sessionId' | 'worktreePath'>;
}

export function createSessionEnv(opts: CreateSessionEnvOpts): SessionEnv {
  const baseEnv = checkoutChildEnv(opts.worktreePath, opts.sessionId);
  if (opts.privateTmp) applySessionTmpDir(baseEnv, opts.sessionId, config.dataDir);
  return new HostSessionEnv({
    sessionId: opts.sessionId,
    worktreePath: opts.worktreePath,
    baseEnv,
    ...opts.hostDeps,
  });
}
