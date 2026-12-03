/**
 * The Hub side of `workspace` reports: which branch a desktop-run session has
 * checked out on its machine, and the name of the folder it works in.
 *
 * These live in `runner_branch` / `runner_worktree_name`, not in
 * `worktree_path` / `worktree_branch`: those describe a worktree on the Hub,
 * and Finalize and the git surfaces key on them. The session header shows the
 * branch, and the Finalize hand-off pushes whatever branch is reported.
 *
 * A runner may only report on sessions that run on it, for its own user.
 */
import type { RunnerWorkspaceFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import type { SessionRow } from '../types.js';
import type { DesktopRunnerRegistry } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';

type RunnerSessionRow = Pick<
  SessionRow,
  | 'id'
  | 'runner_kind'
  | 'runner_machine_id'
  | 'runner_machine_name'
  | 'runner_branch'
  | 'runner_worktree_name'
  | 'deleted_at'
>;

export interface DesktopWorkspaceHubDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /** Store the reported branch and folder name, then push the updated row to clients. */
  setWorkspace(sessionId: string, branch: string | null, folderName: string): void;
  /** Add a system message to the session (e.g. the branch was cut without fetching). */
  postNote(sessionId: string, note: string): void;
  logger?: { warn: (m: string) => void };
}

/** Apply one report. Returns false when it was refused. Exposed for tests. */
export function applyWorkspaceReport(
  deps: Omit<DesktopWorkspaceHubDeps, 'registry'>,
  userId: string,
  machineId: string,
  frame: RunnerWorkspaceFrame,
): boolean {
  const session = deps.getSession(frame.sessionId);
  const target = session && !session.deleted_at ? desktopRunnerTarget(session) : null;
  if (
    !session ||
    !target ||
    target.machineId !== machineId ||
    deps.ownerOf(session.id) !== userId
  ) {
    return false;
  }
  if (session.runner_branch !== frame.branch || session.runner_worktree_name !== frame.folderName) {
    deps.setWorkspace(session.id, frame.branch, frame.folderName);
  }
  if (frame.note) deps.postNote(session.id, frame.note);
  return true;
}

export function createDesktopWorkspaceHub(deps: DesktopWorkspaceHubDeps) {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const onWorkspace = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerWorkspaceFrame;
  }) => {
    try {
      if (!applyWorkspaceReport(deps, userId, machineId, frame)) {
        logger.warn(`[desktop-runner] refused workspace report for ${frame.sessionId}`);
      }
    } catch (err) {
      logger.warn(`[desktop-runner] workspace report failed: ${(err as Error).message}`);
    }
  };
  deps.registry.on('workspace', onWorkspace);
  return {
    dispose() {
      deps.registry.off('workspace', onWorkspace);
    },
  };
}
