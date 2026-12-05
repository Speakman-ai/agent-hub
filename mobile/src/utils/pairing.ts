/**
 * Pairing with a desktop app that has network access on. The desktop's
 * pairing token goes in the connection's API key field; it is sent on every
 * request and socket, even when a JWT is also present, because the desktop
 * checks it before any login.
 */
import {
  LOCAL_PAIRING_HEADER,
  looksLikePairingToken,
  withPairingQuery,
} from '@shared/utils/localNetwork';

let pairingToken: string | null = null;

/** Called whenever the connection config is loaded or saved. */
export function setPairingTokenFromApiKey(apiKey: string | null | undefined): void {
  pairingToken = looksLikePairingToken(apiKey) ? (apiKey as string).trim() : null;
}

export function pairingHeaders(): Record<string, string> {
  return pairingToken ? { [LOCAL_PAIRING_HEADER]: pairingToken } : {};
}

export function withPairing(wsUrl: string): string {
  return wsUrl ? withPairingQuery(wsUrl, pairingToken) : wsUrl;
}
