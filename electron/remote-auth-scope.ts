/**
 * Origin and saved-credential helpers shared by Electron main.
 *
 * `ScopedAuthRecord` is the JWT the retired remote mode kept in
 * auth-token.json, stamped with the origin that issued it. The Hub sign-in
 * service may mint a personal key with it once; nothing sends it anywhere else.
 */

export interface RemoteConnection {
  mode: string;
  remoteUrl: string;
  apiKey: string;
}

export interface ScopedAuthRecord {
  token: string;
  expiresAt?: string | null;
  /** Origin of the server that issued the token. */
  origin?: string;
}

export function urlOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isAuthRecordUnexpired(
  record: ScopedAuthRecord | null | undefined,
  now = Date.now(),
): record is ScopedAuthRecord {
  if (!record || typeof record.token !== 'string') return false;
  if (record.expiresAt) {
    const exp = new Date(record.expiresAt).getTime();
    if (Number.isFinite(exp) && exp <= now) return false;
  }
  return true;
}
