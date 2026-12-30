import type { ProductionEmailResponse } from '../utils/productionEmail.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface ProductionEmailSource {
  get: (projectId: string) => Promise<ProductionEmailResponse>;
  answer: (projectId: string, announcementId: string, allow: boolean) => Promise<unknown>;
  resume: (projectId: string) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function productionEmailSourceFrom(api: {
  getProductionEmail: ProductionEmailSource['get'];
  answerAnnouncement: ProductionEmailSource['answer'];
  resumeAnnouncements: ProductionEmailSource['resume'];
}): ProductionEmailSource {
  return {
    get: (projectId) => api.getProductionEmail(projectId),
    answer: (projectId, id, allow) => api.answerAnnouncement(projectId, id, allow),
    resume: (projectId) => api.resumeAnnouncements(projectId),
  };
}

/**
 * The Email settings, the same on web and mobile. Loads nothing for a project created
 * without the self-running option.
 */
export function useProductionEmail(
  source: ProductionEmailSource,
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
    /** The buttons are off: someone who may not answer, or an answer is under way. */
    locked: busy || !data?.canManage,
    answer: (id: string, allow: boolean) => save(() => source.answer(projectId!, id, allow)),
    resume: () => save(() => source.resume(projectId!)),
  };
}
