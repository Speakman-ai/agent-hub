import {
  LOCAL_PAIRING_HEADER,
  LOCAL_PAIRING_REQUIRED_CODE,
  looksLikePairingToken,
} from '@shared/utils/localNetwork';

/** Thrown by `getAuthStatus` when the desktop app wants this device's pairing token. */
export class PairingRequiredError extends Error {
  constructor() {
    super('Pairing required');
    this.name = 'PairingRequiredError';
  }
}

export function isPairingRequiredBody(status: number, body: unknown): boolean {
  return (
    status === 401 &&
    !!body &&
    typeof body === 'object' &&
    (body as { code?: unknown }).code === LOCAL_PAIRING_REQUIRED_CODE
  );
}

/** Pairing header for a connection whose API key field holds a pairing token. */
export function pairingHeaderForApiKey(apiKey: string | null | undefined): Record<string, string> {
  return looksLikePairingToken(apiKey) ? { [LOCAL_PAIRING_HEADER]: (apiKey as string).trim() } : {};
}

/** True when the API base is on another origin than this page (remote connection mode). */
export function isCrossOriginBase(baseUrl: string, pageOrigin: string): boolean {
  try {
    return new URL(baseUrl, pageOrigin).origin !== pageOrigin;
  } catch {
    return false;
  }
}

async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error || fallback;
  } catch {
    return fallback;
  }
}

/**
 * Pair this browser with a desktop app.
 *
 * Same origin (the page was served by the desktop): the pair call sets an
 * HttpOnly cookie, so every later request, iframe and socket is admitted.
 *
 * Cross origin (this client points its API base at the desktop): a cookie
 * from another site never comes back, so the token is checked with a header
 * and then kept as the connection's API key. Only the desktop app can point
 * the client at another server, and its main process adds that key (and the
 * pairing header next to a login) to every request to that origin, including
 * images, media, iframes and downloads, which page code cannot add headers to
 * (`remoteAuthHeaders` in electron/remote-auth-scope.ts). The client's own
 * fetches and sockets carry it too (`getAuthHeaders`, WebSocket URL builders).
 */
export async function pairWithDesktop(
  baseUrl: string,
  token: string,
  opts: {
    pageOrigin: string;
    /** The API key field as saved now; an old pairing token there is replaced. */
    currentApiKey?: string | null;
    saveApiKey: (token: string) => void;
  },
): Promise<void> {
  const trimmed = token.trim();
  if (isCrossOriginBase(baseUrl, opts.pageOrigin)) {
    const res = await fetch(`${baseUrl}/auth/status`, {
      headers: { [LOCAL_PAIRING_HEADER]: trimmed },
    });
    if (!res.ok) {
      const body =
        res.status === 401
          ? await res
              .clone()
              .json()
              .catch(() => null)
          : null;
      if (isPairingRequiredBody(res.status, body)) {
        throw new Error('That pairing token does not match.');
      }
      throw new Error(await errorMessage(res, `Pairing failed (${res.status})`));
    }
    opts.saveApiKey(trimmed);
    return;
  }
  const res = await fetch(`${baseUrl}/local-network/pair`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: trimmed }),
  });
  if (!res.ok) throw new Error(await errorMessage(res, `Pairing failed (${res.status})`));
  // The desktop app loads a remote desktop's UI from that desktop, so pairing
  // lands here, yet its main process still injects the saved API key. A token
  // saved before the owner rotated it must give way to the new one.
  if (looksLikePairingToken(opts.currentApiKey) && opts.currentApiKey?.trim() !== trimmed) {
    opts.saveApiKey(trimmed);
  }
}
