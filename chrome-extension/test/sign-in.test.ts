import { completeMfa, normalizeHubUrl, revokeKey, signIn, type FetchLike } from '../src/sign-in.js';

function respond(map: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ url: string; init?: Parameters<FetchLike>[1] }> = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const r = map[url] ?? { status: 404, body: { error: 'not found' } };
    return { ok: r.status < 400, status: r.status, json: async () => r.body };
  };
  return { fetchFn, calls };
}

const KEY = `ahub_${'x'.repeat(40)}`;

describe('sign-in', () => {
  it('normalizes the Hub address', () => {
    expect(normalizeHubUrl('hub.test/')).toBe('https://hub.test');
    expect(normalizeHubUrl(' http://localhost:3051/hub/ ')).toBe('http://localhost:3051/hub');
    expect(() => normalizeHubUrl('')).toThrow();
  });

  it('logs in, then mints a personal key with the session token', async () => {
    const { fetchFn, calls } = respond({
      'https://hub.test/api/auth/login': { status: 200, body: { token: 'jwt-1' } },
      'https://hub.test/api/auth/keys': { status: 201, body: { id: 'k1', token: KEY } },
    });
    const r = await signIn(fetchFn, {
      hubUrl: 'hub.test',
      identifier: 'ana@example.com',
      password: 'pw',
      keyName: 'Chrome extension (macOS)',
    });
    expect(r).toEqual({ ok: true, key: { hubUrl: 'https://hub.test', apiKey: KEY, keyId: 'k1' } });
    expect(JSON.parse(calls[0].init!.body!)).toEqual({ email: 'ana@example.com', password: 'pw' });
    expect(calls[1].init!.headers!.authorization).toBe('Bearer jwt-1');
  });

  it('asks for the MFA code and finishes with it', async () => {
    const { fetchFn } = respond({
      'https://hub.test/api/auth/login': {
        status: 200,
        body: { mfaRequired: true, challengeId: 'c1' },
      },
      'https://hub.test/api/auth/login/mfa': { status: 200, body: { token: 'jwt-2' } },
      'https://hub.test/api/auth/keys': { status: 201, body: { id: 'k2', token: KEY } },
    });
    const first = await signIn(fetchFn, {
      hubUrl: 'https://hub.test',
      identifier: 'ana',
      password: 'pw',
      keyName: 'k',
    });
    expect(first).toEqual({ ok: false, mfaRequired: true, challengeId: 'c1' });
    const done = await completeMfa(fetchFn, {
      hubUrl: 'https://hub.test',
      challengeId: 'c1',
      code: '123456',
      keyName: 'k',
    });
    expect(done).toMatchObject({ ok: true, key: { keyId: 'k2' } });
  });

  it("passes on the Hub's error", async () => {
    const { fetchFn } = respond({
      'https://hub.test/api/auth/login': { status: 401, body: { error: 'Invalid credentials' } },
    });
    expect(
      await signIn(fetchFn, {
        hubUrl: 'https://hub.test',
        identifier: 'a',
        password: 'b',
        keyName: 'k',
      }),
    ).toEqual({ ok: false, error: 'Invalid credentials' });
  });

  it('revokes the key on sign-out', async () => {
    const { fetchFn, calls } = respond({
      'https://hub.test/api/auth/keys/k1': { status: 200, body: {} },
    });
    await revokeKey(fetchFn, { hubUrl: 'https://hub.test', apiKey: KEY, keyId: 'k1' });
    expect(calls[0]).toMatchObject({ init: { method: 'DELETE', headers: { 'x-api-key': KEY } } });
  });
});
