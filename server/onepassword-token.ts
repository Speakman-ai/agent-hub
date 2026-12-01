/**
 * 1Password Service Account token helpers.
 *
 * A service account token is `ops_` followed by a base64url-encoded JSON
 * object (https://www.1password.dev/service-accounts/security). We only read
 * the non-secret `signInAddress` and `email` fields so the UI can show which
 * account is connected; the rest of the payload never leaves this module.
 */

export const ONEPASSWORD_TOKEN_PREFIX = 'ops_';

export interface OnePasswordTokenInfo {
  signInAddress: string | null;
  email: string | null;
}

export function isOnePasswordServiceAccountToken(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith(ONEPASSWORD_TOKEN_PREFIX) &&
    trimmed.length > ONEPASSWORD_TOKEN_PREFIX.length + 16 &&
    /^[A-Za-z0-9_\-=.]+$/.test(trimmed)
  );
}

/**
 * Best-effort read of the account fields. Returns nulls when the payload
 * isn't decodable; 1Password does not publish the format as a contract, so
 * an undecodable token is still accepted.
 */
export function describeOnePasswordToken(raw: string): OnePasswordTokenInfo {
  const empty = { signInAddress: null, email: null };
  const trimmed = raw.trim();
  if (!trimmed.startsWith(ONEPASSWORD_TOKEN_PREFIX)) return empty;
  try {
    const json = Buffer.from(trimmed.slice(ONEPASSWORD_TOKEN_PREFIX.length), 'base64url').toString(
      'utf8',
    );
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
    return { signInAddress: str(parsed.signInAddress), email: str(parsed.email) };
  } catch {
    return empty;
  }
}

/** `ops_` plus the first few payload characters, never the full token. */
export function maskOnePasswordToken(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return `${trimmed.slice(0, ONEPASSWORD_TOKEN_PREFIX.length + 4)}…`;
}
