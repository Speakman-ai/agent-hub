/**
 * SessionEnv construction. Sessions always run on the host adapter.
 */

import type { SessionEnv } from './session-env.js';
import { HostSessionEnv, type HostSessionEnvDeps } from './host-session-env.js';

export interface CreateSessionEnvOpts {
  sessionId: string;
  worktreePath: string;
  /** Dependency overrides (tests, custom allocators). */
  hostDeps?: Omit<HostSessionEnvDeps, 'sessionId' | 'worktreePath'>;
}

export function createSessionEnv(opts: CreateSessionEnvOpts): SessionEnv {
  return new HostSessionEnv({
    sessionId: opts.sessionId,
    worktreePath: opts.worktreePath,
    ...opts.hostDeps,
  });
}
