import { useLoaded, type ListedProject } from './useProjectAutonomy.js';
import type { ProjectCostsWire } from '../utils/projectCosts.js';

/**
 * The costs of a project created with the self-running option. Asks for nothing
 * on any other. `load` must keep its identity between renders.
 */
export function useProjectCosts(
  load: (projectId: string) => Promise<ProjectCostsWire>,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { data: costs, failed, reload } = useLoaded(load, project, revision);
  return { costs, failed, reload };
}
