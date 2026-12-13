import { useCallback, useSyncExternalStore } from 'react';
import { isHostedTerminalEnabled, subscribeHostedTerminal } from '../utils/auth';

/**
 * Whether the server at `baseUrl` runs session terminals itself. Re-renders
 * when an `/auth/status` probe for it lands, so a probe that finishes after
 * the chat is on screen still hides the terminal.
 */
export function useHostedTerminal(baseUrl: string | null | undefined): boolean {
  const get = useCallback(() => isHostedTerminalEnabled(baseUrl), [baseUrl]);
  return useSyncExternalStore(subscribeHostedTerminal, get, get);
}
