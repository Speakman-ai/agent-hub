import { useSyncExternalStore } from 'react';
import { getGatewayHubScope, onGatewayProjectHintChange } from '../utils/gatewayProject';

/**
 * Which server's Hub-level data the window shows (`getGatewayHubScope`), set
 * by App with the shown project. Anything holding Hub-level data keys it by
 * this so a switch to another Hub's project, or to a local one, reloads it.
 */
export function useGatewayHubScope(): string {
  return useSyncExternalStore(onGatewayProjectHintChange, getGatewayHubScope, getGatewayHubScope);
}
