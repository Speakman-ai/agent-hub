import type { ProductionDomainResponse } from '../utils/productionDomain.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface ProductionDomainSource {
  get: (projectId: string) => Promise<ProductionDomainResponse>;
  set: (projectId: string, hostname: string) => Promise<unknown>;
  remove: (projectId: string, hostname: string) => Promise<unknown>;
  check: (projectId: string) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function productionDomainSourceFrom(api: {
  getProductionDomain: ProductionDomainSource['get'];
  setProductionDomain: ProductionDomainSource['set'];
  removeProductionDomain: ProductionDomainSource['remove'];
  checkProductionDomain: ProductionDomainSource['check'];
}): ProductionDomainSource {
  return {
    get: (projectId) => api.getProductionDomain(projectId),
    set: (projectId, hostname) => api.setProductionDomain(projectId, hostname),
    remove: (projectId, hostname) => api.removeProductionDomain(projectId, hostname),
    check: (projectId) => api.checkProductionDomain(projectId),
  };
}

/**
 * The Web address settings, the same on web and mobile. Loads nothing for a project
 * created without the self-running option.
 */
export function useProductionDomain(
  source: ProductionDomainSource,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  return {
    data,
    failed,
    reload,
    problem,
    /** The buttons are off: someone who may not change it, or a change is under way. */
    locked: busy || !data?.canChange,
    set: (hostname: string) => save(() => source.set(projectId!, hostname)),
    remove: (hostname: string) => save(() => source.remove(projectId!, hostname)),
    check: () => save(() => source.check(projectId!)),
  };
}
