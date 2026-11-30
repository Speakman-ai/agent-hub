import { createContext, useContext } from 'react';

/**
 * The live map of session ids with a running turn (App's `activeTasks`), for
 * views like the epic pages that sit several layers below App and only need to
 * know whether something is running.
 */
const ActiveTaskSessionsContext = createContext<Record<string, unknown>>({});

export const ActiveTaskSessionsProvider = ActiveTaskSessionsContext.Provider;

export function useActiveTaskSessionIds(): Record<string, unknown> {
  return useContext(ActiveTaskSessionsContext);
}
