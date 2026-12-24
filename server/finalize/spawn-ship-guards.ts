import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { worktreeHasFinalizeCi } from './worktree-has-ci.js';
import { NO_GUARDRAILS_ENV } from '../no-guardrails.js';
import { gitHostRootDir } from '../git-host/repo-store.js';
import { hubGitBaseUrls } from '../git-host/hosted-remote.js';

/** Env flag the `git` shim reads to refuse every write (see `spawn-guards/git`). */
export const BLOCK_GIT_WRITES_ENV = 'AGENT_HUB_BLOCK_GIT_WRITES';

const GUARD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'spawn-guards');
/** Sourced by every shim, so it sits in every guard directory. The shims test for it too. */
const GUARD_MARKER_FILE = '_finalize-ship-gate.sh';

/**
 * Any Hub's guard directory, not only this checkout's: a server started from a
 * session worktree inherits the outer Hub's guard on PATH, and taking that for
 * the real git makes the shims call each other without end.
 */
function isGuardDir(dir: string): boolean {
  return dir === GUARD_DIR || existsSync(path.join(dir, GUARD_MARKER_FILE));
}

function resolveRealBinary(binaryName: string, pathEnv: string): string {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || isGuardDir(dir)) continue;
    const candidate = path.join(dir, binaryName);
    if (existsSync(candidate)) return candidate;
  }
  return binaryName;
}

/**
 * Install the PATH-shimmed `git` / `gh` wrappers for a spawned session
 * agent. The `git` shim enforces two things (see `spawn-guards/git`):
 *
 *   1. **One worktree per session**: blocks `git worktree add` inside a
 *      worktree-backed session. Branch creation and switching are allowed:
 *      the session follows the checked-out branch at each turn end
 *      (`server/session-branch-follow.ts`), but a second worktree's commits
 *      would never be seen. Operator override: `AGENT_HUB_ALLOW_BRANCH_OPS=1`.
 *   2. **Direct-ship gate**: applies to every session, including sessions
 *      without a worktree or CI config. Platform shipping uses its own env.
 *      Skipped only when `opts.noGuardrails` is set, i.e. the session is in
 *      No Guardrails mode on a project that allows it.
 *   3. **No-code-change block**: with `opts.blockGitWrites` (Orchestrate),
 *      refuses commit, add, reset, merge, rebase and every other git write.
 *      Like the No Guardrails flag, always written explicitly so an inherited
 *      value can neither lift nor wrongly impose it.
 */
export function applySessionGitGuards(
  env: NodeJS.ProcessEnv,
  worktreePath: string | null | undefined,
  opts: { noGuardrails?: boolean; blockGitWrites?: boolean } = {},
): void {
  const pathBefore = env.PATH ?? process.env.PATH ?? '';
  env.AGENT_HUB_REAL_GIT = resolveRealBinary('git', pathBefore);
  env.AGENT_HUB_REAL_GH = resolveRealBinary('gh', pathBefore);
  // Where this Hub serves git, so the gh shim can tell a Hub-hosted origin
  // from an unrelated host with the same /git/<id>.git path.
  env.AGENT_HUB_GIT_HOST_ROOT = gitHostRootDir();
  env.AGENT_HUB_GIT_BASE_URLS = hubGitBaseUrls().join(' ');
  // (1) Branch protection: active for every worktree-backed session.
  if (worktreePath) env.AGENT_HUB_PROTECT_SESSION_BRANCH = '1';
  if (worktreeHasFinalizeCi(worktreePath)) {
    env.AGENT_HUB_FINALIZE_CI_CONFIGURED = '1';
  }
  // Always written explicitly so an inherited value can never lift the gate.
  if (opts.noGuardrails) env[NO_GUARDRAILS_ENV] = '1';
  else delete env[NO_GUARDRAILS_ENV];
  if (opts.blockGitWrites) env[BLOCK_GIT_WRITES_ENV] = '1';
  else delete env[BLOCK_GIT_WRITES_ENV];
  env.PATH = `${GUARD_DIR}${path.delimiter}${pathBefore}`;
}
