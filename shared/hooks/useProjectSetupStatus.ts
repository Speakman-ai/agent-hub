import type { SetupStatusItem, SetupStatusWire } from '../utils/setupStatus.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/**
 * As long as the server keeps an answer, so an open list is at most two of these
 * behind: a change on the default branch sends no event.
 */
export const SETUP_STATUS_REFRESH_MS = 15_000;

/** What a setup route answers with, as far as opening its session needs. */
export interface StartedSetupSession {
  id: string;
  agent_id: string;
}

/** The API calls of one client. Must keep its identity between renders. */
export interface SetupStatusSource {
  get: (projectId: string) => Promise<SetupStatusWire>;
  start: (
    projectId: string,
    path: string,
    unattended: boolean,
  ) => Promise<{ session: StartedSetupSession }>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function setupStatusSourceFrom(api: {
  getProjectSetupStatus: SetupStatusSource['get'];
  startProjectSetup: SetupStatusSource['start'];
}): SetupStatusSource {
  return {
    get: (projectId) => api.getProjectSetupStatus(projectId),
    start: (projectId, path, unattended) => api.startProjectSetup(projectId, path, unattended),
  };
}

/**
 * The Setup list, the same on web and mobile. Loads nothing for a project created
 * without the self-running option.
 */
export function useProjectSetupStatus(
  source: SetupStatusSource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onSessionStarted?: (session: StartedSetupSession) => void,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  return {
    items: data?.items ?? null,
    canStart: data?.canStart ?? false,
    failed,
    reload,
    problem,
    /** The buttons are off: someone below Admin, or a start is under way. */
    locked: busy || !data?.canStart,
    start: async (item: SetupStatusItem, unattended: boolean): Promise<void> => {
      if (!item.start) return;
      const { path } = item.start;
      let session: StartedSetupSession | undefined;
      const started = await save(async () => {
        ({ session } = await source.start(projectId!, path, unattended));
      });
      // Not after the person went to another project meanwhile.
      if (started && session) onSessionStarted?.(session);
    },
  };
}
