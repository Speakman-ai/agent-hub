import { isWorkflowProject } from './project-mode-guards.js';
import type { Project } from './types.js';

export const PROJECT_FOLDER_REQUIRED = 'project_folder_required';

/**
 * Why a Local session cannot start in this project, or null when it can. A
 * desktop project whose data lives on a Hub needs a folder on this computer
 * first: the person links an existing checkout or clones the repo (project
 * settings, or the prompt the New session button shows).
 */
export function localSessionFolderRefusal(
  project: Project | null | undefined,
): { error: string; code: typeof PROJECT_FOLDER_REQUIRED } | null {
  if (!project?.remoteLink?.gateway) return null;
  if (isWorkflowProject(project)) return null;
  if (project.cwd?.trim()) return null;
  const name = project.name || project.id;
  return {
    code: PROJECT_FOLDER_REQUIRED,
    error: `${name} has no folder on this computer. Link an existing checkout or clone it before starting a Local session.`,
  };
}
