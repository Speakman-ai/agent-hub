/**
 * The `chrome` transport of one session, bound to its owner.
 *
 * - A session whose turns run on this server drives the owner's extension
 *   connected here (`chromeExtensionRegistry`).
 * - A desktop-run cloud session's turn runs on the owner's machine, whose
 *   local server relays each op to the session's Hub (set at boot from the
 *   local runner host); the Hub checks the owner again before driving.
 */
import {
  chromeExtensionRegistry,
  notConnectedResult,
  type ChromeExtensionRegistry,
} from './registry.js';
import type { ChromeDriveFn, ChromeTransport } from './chrome-react.js';

let machineRelay: ChromeDriveFn | null = null;

/** The local runner host's relay to the Hubs of desktop-run sessions; null outside the desktop app. */
export function setChromeMachineRelay(fn: ChromeDriveFn | null): void {
  machineRelay = fn;
}

export function chromeTransportFor(input: {
  sessionId: string;
  ownerUserId: string | null | undefined;
  /** Titles the session's tab group when an op opens one. */
  sessionName?: string | null;
  /** The session belongs to a cloud Hub and its turn runs on this machine. */
  cloudRun: boolean;
  registry?: Pick<ChromeExtensionRegistry, 'drive' | 'isConnected'>;
  relay?: ChromeDriveFn | null;
}): ChromeTransport {
  const relay = input.relay !== undefined ? input.relay : machineRelay;
  if (input.cloudRun) {
    return {
      connected: () => (relay ? null : false),
      drive: (sid, action, opts) =>
        relay
          ? relay(sid, action, opts)
          : Promise.resolve(notConnectedResult(String((action as { op?: unknown }).op ?? ''))),
    };
  }
  const registry = input.registry ?? chromeExtensionRegistry;
  const owner = input.ownerUserId ?? null;
  return {
    connected: () => registry.isConnected(owner),
    // The session id the extension answers for is always this session's.
    drive: (_sid, action, opts) =>
      registry.drive(owner, input.sessionId, action, {
        ...opts,
        ...(input.sessionName ? { sessionName: input.sessionName } : {}),
      }),
  };
}
