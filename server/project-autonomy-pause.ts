/** Stores a change of a project's self-running option, and pauses it for the Hub itself. */
import { pausedAutonomy } from './project-autonomy.js';
import type { ProjectAutonomy } from '../shared/utils/projectAutonomy.js';
import type { BroadcastFn, Project } from './types.js';

/** Names the project, so a desktop app linked to this Hub hears of it too. */
export const autonomyUpdatedEvent = (projectId: string) => ({
  type: 'projects_updated',
  reason: 'project-autonomy-updated',
  projectId,
});

export function storeAutonomy(
  project: Project,
  next: ProjectAutonomy,
  saveProjects: () => void,
): void {
  const previous = project.autonomy;
  project.autonomy = next;
  try {
    saveProjects();
  } catch (err) {
    project.autonomy = previous;
    throw err;
  }
}

/** Pause automatic work because of something the Hub saw. Does nothing while the option is off. */
export function pauseAutomaticWork(
  project: Project,
  reason: string,
  deps: { saveProjects: () => void; broadcast: BroadcastFn },
): void {
  if (!project.autonomy?.enabled) return;
  storeAutonomy(project, pausedAutonomy(project.autonomy, reason), deps.saveProjects);
  console.log(`[autonomy] ${project.id}: paused by Agent Hub: ${reason}`);
  deps.broadcast(autonomyUpdatedEvent(project.id));
}
