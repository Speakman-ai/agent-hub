/**
 * Stop a Finalize run from outside its orchestrator: the Stop button's route, and
 * an unattended setup that ends while its change is in Finalize.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { autoGitChildEnv, resolveOrgOwnerGithubToken } from '../auto-git.js';
import type { DbHandle } from '../db.js';
import { isAgentHubHosted } from '../native-pr/host.js';
import type {
  BroadcastFn,
  FinalizeRunRow,
  Project,
  PullRequestRow,
  RouteDeps,
  Stmts,
} from '../types.js';
import { abortFinalizeRunInProcess } from './run-abort-registry.js';

/**
 * Cancel a run that has not ended. A cancelled run can never be pushed. Throws when
 * the row cannot be written.
 */
export function cancelFinalizeRun(
  deps: { stmts: Pick<Stmts, 'failFinalizeRun'>; broadcast: BroadcastFn },
  run: Pick<FinalizeRunRow, 'id' | 'session_id'>,
  /** Ends the agent turn of the run's session. Omit when no session works on the run. */
  haltSession?: (sessionId: string) => void,
): void {
  // Trip the orchestrator's in-process CancelSignal (if the run is owned by
  // this process) so the fix-dispatch loop and any in-flight reviewer turn
  // stop instead of dispatching another fix. The DB flip below is still the
  // authoritative UI signal even when no live handle is registered.
  abortFinalizeRunInProcess(run.id);

  // Halt the originating session's agent turn so the session falls idle.
  // Aborting the orchestrator stops it from waiting, but the dev-agent's fix
  // turn keeps running until its process is killed.
  const halted = haltSession && run.session_id ? run.session_id : null;
  if (halted) {
    try {
      haltSession!(halted);
    } catch (err) {
      console.warn(
        `[finalize] session turn halt failed for session=${halted}: ${(err as Error).message}`,
      );
    }
  }

  deps.stmts.failFinalizeRun.run('cancelled', 'cancelled', run.id);
  const about = { run_id: run.id, ...(run.session_id ? { session_id: run.session_id } : {}) };
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    ...about,
    phase: null,
    status: 'cancelled',
    failure_reason: 'cancelled',
  });
  deps.broadcast({ type: 'finalize_run_completed', ...about, status: 'cancelled' });
  // Tell the session UI the agent turn was interrupted so it stops streaming.
  if (halted) deps.broadcast({ type: 'interrupted', sessionId: halted });
}

const execFileAsync = promisify(execFile);
const execGh = async (args: string[], env: NodeJS.ProcessEnv): Promise<string> =>
  (await execFileAsync('gh', args, { env, timeout: 15_000 })).stdout;

/**
 * Close the pull request a session's push opened although the push was recorded as
 * failed. One whose head this session did not push is somebody else's and stays open.
 */
export async function closeUnshippedPr(
  deps: Partial<Pick<RouteDeps, 'nativePr' | 'config'>>,
  org: DbHandle,
  args: { project: Project; sessionId: string; branch: string },
  runGh = execGh,
): Promise<void> {
  const { project, sessionId, branch } = args;
  const pushed = org.db
    .prepare(
      'SELECT pushed_head_sha AS sha FROM finalize_runs WHERE session_id = ? AND pushed_head_sha IS NOT NULL',
    )
    .all(sessionId) as Array<{ sha: string }>;
  if (pushed.length === 0) return;
  // Recorded before the push, so the branch can hold another head than these.
  const isOurs = (headSha: string) => pushed.some(({ sha }) => sha === headSha);
  if (isAgentHubHosted(project)) {
    const pr = org.stmts.getOpenPullRequestByHeadBranch.get(project.id, branch) as
      | PullRequestRow
      | undefined;
    if (pr && isOurs(pr.head_sha)) {
      deps.nativePr?.close({ project, number: pr.number });
    }
    return;
  }
  if (!project.githubRepo || !deps.config) return;
  const env = autoGitChildEnv(await resolveOrgOwnerGithubToken(deps.config, project.githubRepo));
  const repo = ['--repo', project.githubRepo];
  const found = await runGh(
    ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,headRefOid', ...repo],
    env,
  );
  for (const pr of JSON.parse(found) as Array<{ number: number; headRefOid: string }>) {
    if (isOurs(pr.headRefOid)) await runGh(['pr', 'close', String(pr.number), ...repo], env);
  }
}
