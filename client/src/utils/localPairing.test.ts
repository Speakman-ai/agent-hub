import { describe, it, expect, vi, afterEach } from 'vitest';
import { isPairingRequiredBody, pairingHeaderForApiKey, pairWithDesktop } from './localPairing';
import { getAuthStatus } from './auth';
import { PairingRequiredError } from './localPairing';

afterEach(() => vi.unstubAllGlobals());

describe('localPairing', () => {
  it('recognizes the pairing-required 401 only', () => {
    expect(isPairingRequiredBody(401, { code: 'local_pairing_required' })).toBe(true);
    expect(isPairingRequiredBody(401, { code: 'invalid_session' })).toBe(false);
    expect(isPairingRequiredBody(403, { code: 'local_pairing_required' })).toBe(false);
  });

  it('getAuthStatus throws PairingRequiredError so the gate shows the pairing screen', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 'local_pairing_required', error: 'x' }), {
          status: 401,
        }),
      ),
    );
    await expect(getAuthStatus('/api', { timeoutMs: 0 })).rejects.toBeInstanceOf(
      PairingRequiredError,
    );
  });

  const PAGE = 'http://192.168.1.20:3051';
  const save = vi.fn();

  it('same origin: posts the trimmed token so the server sets the cookie', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'That pairing token does not match.' }), {
          status: 401,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await pairWithDesktop('/api', '  ahpair_x  ', { pageOrigin: PAGE, saveApiKey: save });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/local-network/pair');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ token: 'ahpair_x' });
    expect(save).not.toHaveBeenCalled();
    await expect(
      pairWithDesktop('/api', 'bad', { pageOrigin: PAGE, saveApiKey: save }),
    ).rejects.toThrow('does not match');
  });

  it('same origin: replaces a stale pairing token saved as the API key after rotation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    const saved: string[] = [];
    await pairWithDesktop('/api', 'ahpair_new', {
      pageOrigin: PAGE,
      currentApiKey: 'ahpair_old',
      saveApiKey: (k) => saved.push(k),
    });
    expect(saved).toEqual(['ahpair_new']);
    // The next status probe sends the new token, not the rotated one.
    expect(pairingHeaderForApiKey(saved[0])).toEqual({ 'x-agent-hub-pairing': 'ahpair_new' });

    // Nothing to replace: an ordinary API key or none at all stays as it is.
    const untouched: string[] = [];
    for (const currentApiKey of ['ahub_user', '', 'ahpair_new']) {
      await pairWithDesktop('/api', 'ahpair_new', {
        pageOrigin: PAGE,
        currentApiKey,
        saveApiKey: (k) => untouched.push(k),
      });
    }
    expect(untouched).toEqual([]);
  });

  it('cross origin: checks the token with a header and keeps it as the API key', async () => {
    const remoteBase = 'http://100.88.1.2:3051/api';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ authConfigured: false }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const saved: string[] = [];
    await pairWithDesktop(remoteBase, ' ahpair_y ', {
      pageOrigin: 'http://localhost:3050',
      saveApiKey: (k) => saved.push(k),
    });
    expect(fetchMock.mock.calls[0][0]).toBe(`${remoteBase}/auth/status`);
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'x-agent-hub-pairing': 'ahpair_y' });
    expect(saved).toEqual(['ahpair_y']);

    // The next status probe carries the saved token, so the gate no longer asks to pair.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await getAuthStatus(remoteBase, { timeoutMs: 0, headers: pairingHeaderForApiKey(saved[0]) });
    expect(fetchMock.mock.calls[1][1].headers).toMatchObject({ 'x-agent-hub-pairing': 'ahpair_y' });
  });

  it('cross origin: a wrong token is reported and nothing is saved', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ code: 'local_pairing_required' }), { status: 401 }),
        ),
    );
    const saveApiKey = vi.fn();
    await expect(
      pairWithDesktop('http://100.88.1.2:3051/api', 'ahpair_bad', {
        pageOrigin: 'http://localhost:3050',
        saveApiKey,
      }),
    ).rejects.toThrow('does not match');
    expect(saveApiKey).not.toHaveBeenCalled();
  });

  it('pairing header only for ahpair_ keys', () => {
    expect(pairingHeaderForApiKey('ahub_x')).toEqual({});
    expect(pairingHeaderForApiKey(' ahpair_z ')).toEqual({ 'x-agent-hub-pairing': 'ahpair_z' });
  });
});
