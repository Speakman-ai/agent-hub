import { useLoaded, type ListedProject } from './useProjectAutonomy.js';
import type { ProjectRevenueWire } from '../utils/projectRevenue.js';

/**
 * What the app of a project created with the self-running option earned. Asks for nothing
 * on any other. `load` must keep its identity between renders.
 */
export function useProjectRevenue(
  load: (projectId: string) => Promise<ProjectRevenueWire>,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { data: revenue, failed, reload } = useLoaded(load, project, revision);
  return { revenue, failed, reload };
}
