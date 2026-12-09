import { useEffect, useRef, useState } from 'react';
import {
  acknowledgeStartupProject,
  readStartupProjectId,
  startupAgentId,
  subscribeStartupProjectReady,
} from '../utils/startupNavigation';

/** How often, and how many times, a pending project without agents asks for the projects again. */
export const STARTUP_PROJECT_RETRY_MS = 5_000;
export const STARTUP_PROJECT_MAX_RETRIES = 6;

type ProjectLike = { id: string; agents?: Array<{ id: string }> };

/**
 * Opens the desktop app on the project a remote-mode migration restored.
 *
 * The project stays pending (in main and here) until the loaded project list
 * has an agent for it; only then is it applied and acknowledged. A Hub
 * project can first arrive with no agents (its Hub was slow), and a late
 * migration's refresh can fail, so every new project list is checked again,
 * and while the project is pending the list is refreshed on a timer, a
 * bounded number of times, whether or not the last refresh succeeded.
 *
 * Returns a ref that is true once the project was applied, so startup
 * navigation does not replace it with its own choice.
 */
export function useStartupProject(opts: {
  projects: ProjectLike[];
  apply: (agentId: string, projectId: string) => void;
  refresh: () => void;
  electronAPI?: Window['electronAPI'];
}) {
  const { projects, apply, refresh } = opts;
  const electronAPI =
    'electronAPI' in opts
      ? opts.electronAPI
      : typeof window === 'undefined'
        ? undefined
        : window.electronAPI;
  const [pending, setPending] = useState<string | null>(() => readStartupProjectId(electronAPI));
  const appliedRef = useRef(false);
  // Bumped by each late report, so its retries start over.
  const [retryRound, setRetryRound] = useState(0);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    const unsubscribe = subscribeStartupProjectReady(electronAPI, (projectId) => {
      setPending(projectId);
      setRetryRound((n) => n + 1);
      refreshRef.current();
    });
    // Read again once subscribed: a migration that finished between the
    // first read (at render) and the subscription sent its notice to no one.
    const id = readStartupProjectId(electronAPI);
    if (id && !appliedRef.current) setPending((cur) => cur ?? id);
    return unsubscribe;
  }, [electronAPI]);

  useEffect(() => {
    if (!pending) return;
    const agentId = startupAgentId(projects, pending);
    if (agentId) {
      appliedRef.current = true;
      applyRef.current(agentId, pending);
      acknowledgeStartupProject(electronAPI, pending);
      setPending(null);
    }
  }, [pending, projects, electronAPI]);

  // While a project is pending, ask for the project list again on a timer,
  // whatever the last refresh did: a failed refresh changes nothing the
  // effect above watches, and the list may still be empty.
  useEffect(() => {
    if (!pending) return;
    let retries = 0;
    const timer = setInterval(() => {
      retries += 1;
      refreshRef.current();
      if (retries >= STARTUP_PROJECT_MAX_RETRIES) clearInterval(timer);
    }, STARTUP_PROJECT_RETRY_MS);
    return () => clearInterval(timer);
  }, [pending, retryRound]);

  return appliedRef;
}
