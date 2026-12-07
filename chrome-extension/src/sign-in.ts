/**
 * Signing the extension in to a Hub with the user's account.
 *
 * The password (and MFA code) go to the Hub's own login endpoints once; the
 * resulting session token mints a personal API key named for this browser,
 * which is all the extension keeps. The key authenticates the socket and can
 * be revoked from the Hub's API key settings like any other.
 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface StoredKey {
  hubUrl: string;
  apiKey: string;
  keyId: string | null;
}

export type SignInResult =
  | { ok: true; key: StoredKey }
  | { ok: false; mfaRequired: true; challengeId: string }
  | { ok: false; mfaRequired?: false; error: string };

/** Normalize what the person typed: scheme added, path kept, no trailing slash. */
export function normalizeHubUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Enter the address of your Agent Hub.');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const u = new URL(withScheme);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('The Hub address must start with https:// or http://.');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

async function errorOf(res: { status: number; json(): Promise<unknown> }, fallback: string) {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === 'string' && body.error) return body.error;
  } catch {}
  return `${fallback} (HTTP ${res.status}).`;
}

async function mintKey(
  fetchFn: FetchLike,
  hubUrl: string,
  token: string,
  keyName: string,
): Promise<SignInResult> {
  const res = await fetchFn(`${hubUrl}/api/auth/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: keyName.slice(0, 100) }),
  });
  if (!res.ok) return { ok: false, error: await errorOf(res, 'The Hub did not issue a key') };
  const body = (await res.json()) as { token?: unknown; id?: unknown };
  if (typeof body.token !== 'string' || !body.token.startsWith('ahub_')) {
    return { ok: false, error: 'The Hub answered without a key.' };
  }
  return {
    ok: true,
    key: { hubUrl, apiKey: body.token, keyId: typeof body.id === 'string' ? body.id : null },
  };
}

export async function signIn(
  fetchFn: FetchLike,
  input: { hubUrl: string; identifier: string; password: string; keyName: string },
): Promise<SignInResult> {
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const identifier = input.identifier.trim();
  const res = await fetchFn(`${hubUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      identifier.includes('@')
        ? { email: identifier, password: input.password }
        : { username: identifier, password: input.password },
    ),
  });
  if (!res.ok) return { ok: false, error: await errorOf(res, 'Sign-in failed') };
  const body = (await res.json()) as {
    token?: unknown;
    mfaRequired?: unknown;
    challengeId?: unknown;
  };
  if (body.mfaRequired === true && typeof body.challengeId === 'string') {
    return { ok: false, mfaRequired: true, challengeId: body.challengeId };
  }
  if (typeof body.token !== 'string')
    return { ok: false, error: 'The Hub answered without a session.' };
  return mintKey(fetchFn, hubUrl, body.token, input.keyName);
}

export async function completeMfa(
  fetchFn: FetchLike,
  input: { hubUrl: string; challengeId: string; code: string; keyName: string },
): Promise<SignInResult> {
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const res = await fetchFn(`${hubUrl}/api/auth/login/mfa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: input.challengeId, code: input.code.trim() }),
  });
  if (!res.ok) return { ok: false, error: await errorOf(res, 'The code was not accepted') };
  const body = (await res.json()) as { token?: unknown };
  if (typeof body.token !== 'string')
    return { ok: false, error: 'The Hub answered without a session.' };
  return mintKey(fetchFn, hubUrl, body.token, input.keyName);
}

/** Revoke the key on sign-out. Best effort: the key is forgotten either way. */
export async function revokeKey(fetchFn: FetchLike, key: StoredKey): Promise<void> {
  if (!key.keyId) return;
  try {
    await fetchFn(`${key.hubUrl}/api/auth/keys/${encodeURIComponent(key.keyId)}`, {
      method: 'DELETE',
      headers: { 'x-api-key': key.apiKey },
    });
  } catch {}
}
