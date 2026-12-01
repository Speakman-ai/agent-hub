/**
 * Workflow (no-code) projects never get a per-session worktree. They run on
 * the shared project workspace (`project.cwd`).
 */
import type { ProjectMode } from '../types.js';

/**
 * Resolve the host path the SessionEnvManager should root an env on.
 * Workflow sessions always use the project workspace; worktree sessions
 * wait for provisioning (`null`) until `worktree_path` is set.
 */
export function resolveSessionWorktreePath(args: {
  worktreePath: string | null | undefined;
  useWorktree: number;
  deletedAt?: string | null;
  projectCwd: string | null | undefined;
  projectMode: ProjectMode;
}): string | null {
  if (args.deletedAt) return null;
  // Workflow sessions always share project.cwd — never a leftover worktree_path
  // from a prior mode (that would split chat vs terminal/preview).
  if (args.projectMode === 'workflow') return args.projectCwd ?? null;
  if (args.worktreePath) return args.worktreePath;
  if (Number(args.useWorktree) === 1) return null;
  return args.projectCwd ?? null;
}
