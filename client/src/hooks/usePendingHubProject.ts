import { useEffect, useRef } from 'react';
import { api } from '../utils/api';
import {
  hubGatewayState,
  subscribeHubGatewayStatus,
  subscribeRemoteHubsUpdated,
} from '../utils/hubGatewayStatus';
import {
  pendingHubProjectReady,
  readPendingHubProject,
  subscribePendingHubProject,
  type StartupProject,
} from '../utils/startupHubProject';

/**
 * Asks `open` to reopen the Hub project the desktop app fell back from at launch, once its
 * Hub is signed in (or back online) during this run. Choosing another project
 * forgets it (`writePendingHubProject(null)` in the project switch).
 */
export function usePendingHubProject(opts: {
  enabled: boolean;
  projects: readonly StartupProject[];
  open: (projectId: string) => void;
}) {
  const { enabled, projects } = opts;
  const openRef = useRef(opts.open);
  openRef.current = opts.open;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  useEffect(() => {
    if (!enabled) return;
    let ticket = 0;
    const check = async () => {
      const pendingProjectId = readPendingHubProject();
      if (!pendingProjectId) return;
      const mine = ++ticket;
      let hubs;
      try {
        const body = await api.listRemoteHubs();
        hubs = body.available === false ? null : body.hubs;
      } catch {
        return;
      }
      if (mine !== ticket || readPendingHubProject() !== pendingProjectId) return;
      const ready = pendingHubProjectReady({
        pendingProjectId,
        projects: projectsRef.current,
        hubs,
        gateway: (id) => hubGatewayState(id),
      });
      if (!ready) return;
      // Still pending: `open` takes it (`takePendingHubProject`) only when it
      // navigates, so a selection or Cancel meanwhile stops the reopen.
      openRef.current(pendingProjectId);
    };
    const offStatus = subscribeHubGatewayStatus(() => void check());
    const offHubs = subscribeRemoteHubsUpdated(() => void check());
    // The Hub may have recovered while startup was still deciding: check when
    // a project becomes pending, and once now.
    const offPending = subscribePendingHubProject(() => void check());
    void check();
    return () => {
      ticket += 1;
      offStatus();
      offHubs();
      offPending();
    };
  }, [enabled]);
}
