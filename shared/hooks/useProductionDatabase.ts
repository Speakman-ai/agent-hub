import { useState } from 'react';
import {
  PRODUCTION_DATABASE_COPY,
  databaseFields,
  parseRestoreTime,
  restoreTimeText,
  restoreUnderWay,
  type ProductionDatabaseWire,
} from '../utils/productionDatabase.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** Restores and sizes move without an event. */
export const PRODUCTION_DATABASE_REFRESH_MS = 30_000;

/** The API calls of one client. Must keep its identity between renders. */
export interface ProductionDatabaseSource {
  get: (projectId: string) => Promise<ProductionDatabaseWire>;
  restore: (projectId: string, time: string) => Promise<unknown>;
  use: (projectId: string, databaseId: string) => Promise<unknown>;
  remove: (projectId: string, databaseId: string) => Promise<unknown>;
  changePassword: (projectId: string) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function productionDatabaseSourceFrom(api: {
  getProductionDatabase: ProductionDatabaseSource['get'];
  restoreProductionDatabase: ProductionDatabaseSource['restore'];
  switchProductionDatabase: ProductionDatabaseSource['use'];
  deleteProductionDatabase: ProductionDatabaseSource['remove'];
  changeProductionDatabasePassword: ProductionDatabaseSource['changePassword'];
}): ProductionDatabaseSource {
  return {
    get: (projectId) => api.getProductionDatabase(projectId),
    restore: (projectId, time) => api.restoreProductionDatabase(projectId, time),
    use: (projectId, id) => api.switchProductionDatabase(projectId, id),
    remove: (projectId, id) => api.deleteProductionDatabase(projectId, id),
    changePassword: (projectId) => api.changeProductionDatabasePassword(projectId),
  };
}

/**
 * The Database section, the same on web and mobile. Loads nothing for a project
 * created without the self-running option. `confirm` asks the person first.
 */
export function useProductionDatabase(
  source: ProductionDatabaseSource,
  project: ListedProject | null | undefined,
  confirm: (question: string) => Promise<boolean>,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, undefined);
  const { busy, problem, save } = useSave(reload, undefined);
  const [typed, setTyped] = useState<{ projectId: string; text: string } | null>(null);
  // Follows the newest backup until someone types.
  const time =
    typed && typed.projectId === projectId
      ? typed.text
      : data?.backup
        ? restoreTimeText(data.backup.to)
        : '';
  const locked = busy || !data?.canManage;
  const act = async (question: string, run: () => Promise<unknown>): Promise<boolean> =>
    (await confirm(question)) ? save(run) : false;
  const copy = PRODUCTION_DATABASE_COPY;
  const passwordSettled = data?.password?.state === 'settled';

  return {
    data,
    failed,
    reload,
    problem,
    locked,
    fields: data ? databaseFields(data) : [],
    time,
    setTime: (text: string) => projectId && setTyped({ projectId, text }),
    canRestore:
      !locked && !!data?.backup && !restoreUnderWay(data) && parseRestoreTime(time) !== null,
    canChangePassword: !locked && passwordSettled,
    restore: async (): Promise<void> => {
      const at = parseRestoreTime(time);
      if (at && (await act(copy.restoreConfirm, () => source.restore(projectId!, at)))) {
        setTyped(null);
      }
    },
    use: (id: string) => act(copy.useConfirm, () => source.use(projectId!, id)),
    remove: (id: string) => act(copy.removeConfirm, () => source.remove(projectId!, id)),
    changePassword: () => act(copy.changePasswordConfirm, () => source.changePassword(projectId!)),
  };
}
