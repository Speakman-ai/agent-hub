import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../utils/api';
import { isDesktopLocalUi } from '../utils/codeMode';
import {
  hubGatewaySeedToken,
  hubGatewayState,
  seedHubGatewayStatuses,
  subscribeHubGatewayStatus,
} from '../utils/hubGatewayStatus';

/**
 * Desktop app: says when the active project is linked to a Hub that cannot be
 * reached or has signed this computer out, and clears when it is back.
 */
export default function HubGatewayOfflineBanner({ projectId }: { projectId?: string | null }) {
  const state = useSyncExternalStore(subscribeHubGatewayStatus, () => hubGatewayState(projectId));

  useEffect(() => {
    if (!projectId || !isDesktopLocalUi()) return;
    let cancelled = false;
    const token = hubGatewaySeedToken();
    api
      .listHubGatewayProjects()
      .then((body) => {
        if (!cancelled) seedHubGatewayStatuses(body.projects ?? [], token);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (!state || (state.status !== 'offline' && state.status !== 'signed_out')) return null;
  const hub = state.hub ?? 'its Hub';
  const text =
    state.status === 'offline'
      ? `This project is offline: ${hub} is unreachable. Live updates resume when it answers.`
      : `Signed out of ${hub}. Sign in again in Settings, Remote Hubs to use this project.`;
  return (
    <div
      role="status"
      data-testid="hub-gateway-offline"
      data-status={state.status}
      className="flex-shrink-0 border-b border-amber-800/60 bg-amber-950/60 px-4 py-1.5 text-xs text-amber-200"
    >
      {text}
    </div>
  );
}
