import { execGit } from './git-exec.js';
import type { Project } from './types.js';

/**
 * Whether the project counts as a GitHub project: it names a repository, or its
 * checkout has a GitHub remote. Git is asked rather than its config file read,
 * because included files and `url.<base>.insteadOf` also decide what a remote is.
 * Projects hosted on this Hub are not looked up; their answer does not matter.
 */
export async function projectHasGithubRemote(
  project: Partial<Pick<Project, 'githubRepo' | 'gitHost' | 'cwd'>>,
): Promise<boolean> {
  if (project.githubRepo) return true;
  if (project.gitHost === 'agenthub') return false;
  try {
    const { stdout } = await execGit(['remote', '-v'], { cwd: project.cwd, timeout: 5_000 });
    return stdout.includes('github.com');
  } catch {
    return false;
  }
}
